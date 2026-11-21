import type { Db } from '../db/index.ts';
import { badRequest, notFound } from '../lib/errors.ts';
import type { Actor } from './audit.ts';
import type { ApprovalService } from './approvals.ts';
import type { InboxService } from './inbox.ts';
import type { PackResult, PackService } from './packs.ts';
import type { UsageService } from './usage.ts';
import type { Role, WorkspaceService } from './workspaces.ts';
import type { WsSettings } from './ws-settings.ts';

export interface ClientRow {
  id: string;
  name: string;
  businessType: string | null;
  role: Role;
  paused: boolean;
  brand: { name: string; color: string };
  team: number;
  /** Chats with a message nobody has read yet. */
  waiting: number;
  /** Requests waiting for a person's OK. */
  approvals: number;
  spentUsd: number;
  budgetUsd: number;
  /** Plain-language things that need fixing, most important first. */
  problems: string[];
  lastActivityAt: string | null;
}

export interface NewClient {
  name: string;
  businessType?: string;
  description?: string;
  website?: string;
  timezone?: string;
  pack?: string | null;
  brand?: { name?: string; color?: string };
  /** Reuse the AI key of one of the person's own other workspaces, so a client does not need one of their own. */
  copyAiKeyFrom?: string | null;
}

const RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };

/**
 * Agency mode: one place for someone who runs AgentHive for several businesses. Every number here is read only from
 * workspaces the signed-in person is a member of, so it can never show another agency's clients.
 */
export class AgencyService {
  constructor(
    private readonly db: Db,
    private readonly workspaces: WorkspaceService,
    private readonly inbox: InboxService,
    private readonly approvals: ApprovalService,
    private readonly usage: UsageService,
    private readonly packs: PackService,
    private readonly settings: WsSettings,
  ) {}

  overview(userId: string): { clients: ClientRow[]; totals: { waiting: number; approvals: number; problems: number; spentUsd: number } } {
    const clients = this.workspaces.listForUser(userId).map((w): ClientRow => {
      const id = w.id;
      const spentUsd = this.usage.monthSpend(id);
      const problems: string[] = [];
      if (w.paused) problems.push('Paused: your AI team is not answering.');
      if (!w.aiKeySource) problems.push('No AI key yet, so the team cannot reply.');
      const broken = this.db.all<{ provider: string; label: string | null; status: string }>(`SELECT provider, label, status FROM connections WHERE workspace_id = ? AND status != 'connected'`, id);
      for (const c of broken) problems.push(`${c.label || c.provider} needs to be reconnected.`);
      if (w.monthlyBudgetUsd > 0) {
        const pct = spentUsd / w.monthlyBudgetUsd;
        if (pct >= 1) problems.push('Monthly AI budget used up.');
        else if (pct >= 0.8) problems.push(`${Math.round(pct * 100)}% of the monthly AI budget is used.`);
      }
      const last = this.db.get<{ t: string | null }>('SELECT MAX(last_message_at) AS t FROM conversations WHERE workspace_id = ?', id)?.t ?? null;
      const team = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM agents WHERE workspace_id = ? AND is_manager = 0', id)?.n ?? 0;
      return {
        id,
        name: w.name,
        businessType: w.businessType,
        role: w.role as Role,
        paused: w.paused,
        brand: w.brand,
        team,
        waiting: this.inbox.unreadCount(id),
        approvals: this.approvals.pendingCount(id),
        spentUsd,
        budgetUsd: w.monthlyBudgetUsd,
        problems,
        lastActivityAt: last,
      };
    });
    // The ones that need someone first.
    const weight = (c: ClientRow) => c.approvals * 3 + c.waiting * 2 + c.problems.length * 4;
    clients.sort((a, b) => weight(b) - weight(a) || a.name.localeCompare(b.name));
    return {
      clients,
      totals: {
        waiting: clients.reduce((n, c) => n + c.waiting, 0),
        approvals: clients.reduce((n, c) => n + c.approvals, 0),
        problems: clients.reduce((n, c) => n + c.problems.length, 0),
        spentUsd: clients.reduce((n, c) => n + c.spentUsd, 0),
      },
    };
  }

  /** A new client workspace, set up in one go: the workspace, its look, an AI key, and the starter pack. */
  async createClient(userId: string, input: NewClient, actor: Actor) {
    const name = input.name.trim();
    if (!name) throw badRequest('Give the client a name.');
    if (input.copyAiKeyFrom) {
      // Only a key from a workspace the person owns or administers can be reused.
      const role = this.db.get<{ role: Role }>('SELECT role FROM members WHERE workspace_id = ? AND user_id = ?', input.copyAiKeyFrom, userId)?.role;
      if (!role || RANK[role] < RANK.admin) throw badRequest('You can only copy the AI key from a workspace you manage.');
    }
    const businessType = input.businessType?.trim() || undefined;
    const packKey = input.pack === undefined ? this.packs.forBusinessType(businessType) : input.pack;
    if (packKey && !this.packs.exists(packKey)) throw notFound('Starter pack');
    const workspace = this.workspaces.create(userId, { name, businessType, description: input.description?.trim() || undefined, website: input.website?.trim() || undefined, timezone: input.timezone }, actor);
    const wid = workspace.id;
    if (input.brand && (input.brand.name || input.brand.color)) this.settings.patch(wid, { brand: { name: input.brand.name ?? '', color: input.brand.color ?? '' } });
    const keyCopied = input.copyAiKeyFrom ? this.workspaces.copyAiKey(input.copyAiKeyFrom, wid, actor) : false;
    let pack: PackResult | null = null;
    if (packKey) pack = await this.packs.apply(wid, packKey, actor, userId);
    return { workspace: this.workspaces.get(wid, 'owner'), keyCopied, pack };
  }
}
