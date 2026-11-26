import { EventEmitter } from 'node:events';
import { type Db, nowIso } from '../db/index.ts';
import { newId } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import type { NotificationService } from './notifications.ts';

/**
 * USD per 1M tokens. These are estimates used for budgeting (Google's public list prices, Nov 2026); check your Google billing.
 * Some prices are scheduled to change, so a row can carry the date from which a higher price applies.
 */
interface Price {
  input: number;
  output: number;
}
const RULES: { match: RegExp; price: Price; from?: { date: string; price: Price } }[] = [
  { match: /embedding/, price: { input: 0.15, output: 0 } },
  { match: /live|native-audio/, price: { input: 3, output: 12 } }, // audio is priced well above text
  { match: /argon/, price: { input: 2, output: 10 }, from: { date: '2026-12-01', price: { input: 4, output: 20 } } },
  { match: /3\.(8|6|7)-flash(?!-lite)/, price: { input: 0.75, output: 3.75 }, from: { date: '2027-01-01', price: { input: 1.5, output: 7.5 } } },
  { match: /3\.5-flash-lite/, price: { input: 0.3, output: 2.5 } },
  { match: /3\.1-flash-lite/, price: { input: 0.25, output: 1.5 } },
  { match: /flash-lite/, price: { input: 0.1, output: 0.4 } },
  { match: /flash/, price: { input: 0.3, output: 2.5 } },
  { match: /pro/, price: { input: 1.25, output: 10 } },
];
export function priceFor(model: string, now: Date = new Date()): Price {
  const m = model.toLowerCase();
  for (const r of RULES) {
    if (!r.match.test(m)) continue;
    return r.from && now.toISOString() >= r.from.date ? r.from.price : r.price;
  }
  return { input: 0.75, output: 3.75 }; // an unknown (probably newer) model: assume a mid-priced one rather than free
}

export function costOf(model: string, tokensIn: number, tokensOut: number): number {
  const p = priceFor(model);
  return (tokensIn / 1_000_000) * p.input + (tokensOut / 1_000_000) * p.output;
}

export class BudgetError extends AppError {
  constructor(message: string, public readonly scope: 'workspace' | 'agent' | 'paused' | 'credits') {
    super(402, scope === 'paused' ? 'workspace_paused' : scope === 'credits' ? 'credits_exhausted' : 'budget_exceeded', message);
  }
}

export interface CreditEvent {
  workspaceId: string;
  kind: 'deduction' | 'topup' | 'adjustment';
  balanceUsd: number;
  deltaUsd: number;
  description: string;
  provider?: string | null;
  model?: string | null;
  purpose?: string | null;
  at: string;
}

const monthStart = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
};
const dayStart = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
};

export class UsageService {
  private readonly creditEvents = new EventEmitter();

  constructor(private readonly db: Db, private readonly notifications: NotificationService) {
    this.creditEvents.setMaxListeners(200);
  }

  onCreditChange(workspaceId: string, fn: (ev: CreditEvent) => void): () => void {
    const channel = `credits:${workspaceId}`;
    this.creditEvents.on(channel, fn);
    return () => this.creditEvents.off(channel, fn);
  }

  emitCreditChange(ev: CreditEvent): void {
    this.creditEvents.emit(`credits:${ev.workspaceId}`, ev);
  }

  hasWorkspaceGeminiKey(workspaceId: string): boolean {
    const ws = this.db.get<{ gemini_key_enc: string | null }>('SELECT gemini_key_enc FROM workspaces WHERE id = ?', workspaceId);
    if (ws?.gemini_key_enc) return true;
    const ext = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM workspace_ai_keys WHERE workspace_id = ? AND provider_id = 'google' AND enabled = 1`,
      workspaceId,
    );
    return (ext?.n ?? 0) > 0;
  }

  creditState(workspaceId: string) {
    const ws = this.db.get<{ credit_balance_usd: number; gemini_key_enc: string | null }>(
      'SELECT credit_balance_usd, gemini_key_enc FROM workspaces WHERE id = ?',
      workspaceId,
    );
    const balanceUsd = Math.max(0, Math.round((Number(ws?.credit_balance_usd ?? 0) || 0) * 1_000_000) / 1_000_000);
    const creditsExhausted = balanceUsd <= 0;
    const ownGeminiKey = Boolean(ws?.gemini_key_enc) || this.hasWorkspaceGeminiKey(workspaceId);
    return {
      balanceUsd,
      creditsExhausted,
      nonGeminiLocked: creditsExhausted,
      ownGeminiKey,
    };
  }

  record(u: {
    workspaceId: string;
    agentId?: string | null;
    taskId?: string | null;
    runId?: string | null;
    purpose: string;
    model: string;
    provider?: string;
    costUsd?: number;
    tokensIn: number;
    tokensOut: number;
  }): number {
    const provider = u.provider ?? 'google';
    const reportedCost = typeof u.costUsd === 'number' && Number.isFinite(u.costUsd) && u.costUsd >= 0 ? u.costUsd : undefined;
    const costKnown = provider === 'google' || reportedCost !== undefined;
    const cost = reportedCost ?? (provider === 'google' ? costOf(u.model, u.tokensIn, u.tokensOut) : 0);
    this.db.run(
      `INSERT INTO usage_ledger (id, workspace_id, agent_id, task_id, run_id, purpose, model, tokens_in, tokens_out, cost_usd, created_at, provider, cost_known)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      newId('use'),
      u.workspaceId,
      u.agentId ?? null,
      u.taskId ?? null,
      u.runId ?? null,
      u.purpose,
      u.model,
      u.tokensIn,
      u.tokensOut,
      cost,
      nowIso(),
      provider,
      costKnown ? 1 : 0,
    );

    const rawChargeUsd = reportedCost ?? (u.tokensIn + u.tokensOut > 0 ? costOf(u.model, u.tokensIn, u.tokensOut) : 0);
    if (rawChargeUsd > 0) {
      let emitted: CreditEvent | null = null;
      let exhaustedNow = false;
      this.db.tx(() => {
        const ws = this.db.get<{ credit_balance_usd: number }>('SELECT credit_balance_usd FROM workspaces WHERE id = ?', u.workspaceId);
        const current = Math.max(0, Number(ws?.credit_balance_usd ?? 0) || 0);
        if (current <= 0) return;
        const charge = Math.min(current, Math.max(0.000001, Math.round(rawChargeUsd * 1_000_000) / 1_000_000));
        const nextBalance = Math.max(0, Math.round((current - charge) * 1_000_000) / 1_000_000);
        const ts = nowIso();
        const desc = `${u.purpose.replace(/[._]+/g, ' ')} (${provider}/${u.model})`.slice(0, 180);
        this.db.run('UPDATE workspaces SET credit_balance_usd = ?, updated_at = ? WHERE id = ?', nextBalance, ts, u.workspaceId);
        this.db.run(
          `INSERT INTO credit_transactions (id, workspace_id, order_id, kind, amount_usd, balance_after_usd, description, provider, model, purpose, actor_user_id, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          newId('ctx'),
          u.workspaceId,
          null,
          'deduction',
          -charge,
          nextBalance,
          desc,
          provider,
          u.model,
          u.purpose,
          null,
          ts,
        );
        exhaustedNow = nextBalance <= 0;
        emitted = {
          workspaceId: u.workspaceId,
          kind: 'deduction',
          balanceUsd: nextBalance,
          deltaUsd: -charge,
          description: desc,
          provider,
          model: u.model,
          purpose: u.purpose,
          at: ts,
        };
      });
      if (exhaustedNow) {
        this.notifications.create({
          workspaceId: u.workspaceId,
          kind: 'budget',
          title: 'AI credits ran out',
          body: 'Your credits dropped to 0. All other AI keys are locked — only your workspace Gemini key works until you add Razorpay credits.',
          link: '/settings/budget',
          dedupe: true,
        });
      }
      if (emitted) this.emitCreditChange(emitted);
    }

    this.warnIfNeeded(u.workspaceId);
    return cost;
  }

  monthSpend(workspaceId: string): number {
    return this.db.get<{ s: number | null }>('SELECT SUM(cost_usd) AS s FROM usage_ledger WHERE workspace_id = ? AND created_at >= ?', workspaceId, monthStart())?.s ?? 0;
  }

  agentMonthSpend(agentId: string): number {
    return this.db.get<{ s: number | null }>('SELECT SUM(cost_usd) AS s FROM usage_ledger WHERE agent_id = ? AND created_at >= ?', agentId, monthStart())?.s ?? 0;
  }

  /** Throws when AI work must not start: workspace paused (kill switch), monthly budget hit 100%, or credits exhausted. */
  assertCanSpend(workspaceId: string, agentId?: string | null, opts?: { provider?: string | null }): void {
    const ws = this.db.get<{ paused: number; monthly_budget_usd: number; credit_balance_usd: number }>(
      'SELECT paused, monthly_budget_usd, credit_balance_usd FROM workspaces WHERE id = ?',
      workspaceId,
    );
    if (!ws) throw new AppError(404, 'not_found', 'Workspace not found.');
    if (ws.paused) throw new BudgetError('This workspace is paused. Resume it in Settings to let your team work again.', 'paused');
    const spent = this.monthSpend(workspaceId);
    if (ws.monthly_budget_usd > 0 && spent >= ws.monthly_budget_usd) {
      throw new BudgetError(
        'The monthly AI budget is used up. Raise it in Settings → Budget to continue.',
        'workspace',
      );
    }
    if (agentId) {
      const a = this.db.get<{ monthly_budget_usd: number | null; name: string }>('SELECT monthly_budget_usd, name FROM agents WHERE id = ?', agentId);
      if (a?.monthly_budget_usd && this.agentMonthSpend(agentId) >= a.monthly_budget_usd) {
        throw new BudgetError(`${a.name} has reached their monthly budget. Raise it on their profile to continue.`, 'agent');
      }
    }
    const balance = Math.max(0, Number(ws.credit_balance_usd ?? 0) || 0);
    if (balance <= 0) {
      const hasOwnGemini = this.hasWorkspaceGeminiKey(workspaceId);
      const requested = opts?.provider?.trim() || null;
      if (!hasOwnGemini) {
        throw new BudgetError(
          'Your credits reached 0. Top up via Razorpay in the top bar or add your own Gemini API key in Settings → AI to keep working.',
          'credits',
        );
      }
      if (requested && requested !== 'google') {
        throw new BudgetError(
          `Your credits reached 0, so "${requested}" and all other non-Gemini keys are locked. Top up via Razorpay to unlock, or use your workspace Gemini key.`,
          'credits',
        );
      }
    }
  }

  private warnIfNeeded(workspaceId: string) {
    const ws = this.db.get<{ monthly_budget_usd: number }>('SELECT monthly_budget_usd FROM workspaces WHERE id = ?', workspaceId);
    if (!ws || ws.monthly_budget_usd <= 0) return;
    const pct = this.monthSpend(workspaceId) / ws.monthly_budget_usd;
    const month = new Date().toISOString().slice(0, 7);
    if (pct >= 1) {
      this.notifications.create({
        workspaceId,
        kind: 'budget',
        title: `Monthly AI budget reached (${month})`,
        body: 'Your team has stopped starting new AI work. Raise the budget in Settings to continue.',
        link: '/settings/budget',
        dedupe: true,
      });
    } else if (pct >= 0.8) {
      this.notifications.create({
        workspaceId,
        kind: 'budget',
        title: `80% of the monthly AI budget used (${month})`,
        body: 'Consider raising the budget so nothing stops mid-month.',
        link: '/settings/budget',
        dedupe: true,
      });
    }
  }

  summary(workspaceId: string) {
    const ws = this.db.get<{ monthly_budget_usd: number }>('SELECT monthly_budget_usd FROM workspaces WHERE id = ?', workspaceId);
    const spent = this.monthSpend(workspaceId);
    const byAgentRows = this.db.all<{ agent_id: string | null; name: string | null; cost: number; tin: number; tout: number }>(
      `SELECT u.agent_id, a.name, SUM(u.cost_usd) AS cost, SUM(u.tokens_in) AS tin, SUM(u.tokens_out) AS tout
       FROM usage_ledger u LEFT JOIN agents a ON a.id = u.agent_id
       WHERE u.workspace_id = ? AND u.created_at >= ? GROUP BY u.agent_id, a.name ORDER BY cost DESC`,
      workspaceId,
      monthStart(),
    );
    const byDay = this.db.all<{ day: string; cost: number }>(
      `SELECT substr(created_at, 1, 10) AS day, SUM(cost_usd) AS cost FROM usage_ledger
       WHERE workspace_id = ? AND created_at >= ? GROUP BY day ORDER BY day`,
      workspaceId,
      monthStart(),
    );
    const unpriced = this.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM usage_ledger WHERE workspace_id = ? AND created_at >= ? AND cost_known = 0',
      workspaceId,
      monthStart(),
    )?.n ?? 0;
    const byAgent = byAgentRows.map((r) => ({ agentId: r.agent_id, name: r.name, costUsd: r.cost, tokensIn: r.tin, tokensOut: r.tout }));
    const credits = this.creditState(workspaceId);
    return {
      month: monthStart().slice(0, 7),
      budgetUsd: ws?.monthly_budget_usd ?? 0,
      spentUsd: spent,
      unpricedCalls: unpriced,
      byAgent,
      byDay: byDay.map((d) => ({ day: d.day, costUsd: d.cost })),
      creditBalanceUsd: credits.balanceUsd,
      creditsExhausted: credits.creditsExhausted,
      nonGeminiLocked: credits.nonGeminiLocked,
    };
  }

  byProvider(workspaceId: string) {
    const today = dayStart();
    return this.db.all<{
      provider: string;
      calls: number;
      tokens_in: number;
      tokens_out: number;
      cost_usd: number;
      unpriced_calls: number;
      today_calls: number;
      today_tokens: number;
      today_cost_usd: number;
    }>(
      `SELECT provider,
              COUNT(*) AS calls,
              SUM(tokens_in) AS tokens_in,
              SUM(tokens_out) AS tokens_out,
              SUM(cost_usd) AS cost_usd,
              SUM(CASE WHEN cost_known = 0 THEN 1 ELSE 0 END) AS unpriced_calls,
              SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today_calls,
              SUM(CASE WHEN created_at >= ? THEN tokens_in + tokens_out ELSE 0 END) AS today_tokens,
              SUM(CASE WHEN created_at >= ? THEN cost_usd ELSE 0 END) AS today_cost_usd
       FROM usage_ledger WHERE workspace_id = ? AND created_at >= ? GROUP BY provider`,
      today,
      today,
      today,
      workspaceId,
      monthStart(),
    ).map((row) => ({
      provider: row.provider,
      calls: row.calls,
      tokensIn: row.tokens_in,
      tokensOut: row.tokens_out,
      costUsd: row.cost_usd,
      unpricedCalls: row.unpriced_calls,
      todayCalls: row.today_calls,
      todayTokens: row.today_tokens,
      todayCostUsd: row.today_cost_usd,
    }));
  }
}
