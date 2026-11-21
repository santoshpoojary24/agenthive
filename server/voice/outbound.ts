import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { AppError, badRequest, conflict, errMessage } from '../lib/errors.ts';
import { api } from '../lib/http.ts';
import type { Logger } from '../lib/logger.ts';
import { RateLimiter } from '../lib/rate-limit.ts';
import type { Actor, AuditService } from '../services/audit.ts';
import { addressProblem, type ConnectionService } from '../services/connections.ts';
import { inQuietHours } from '../services/followups.ts';
import { normalizePhone } from '../services/people.ts';
import type { WsSettings } from '../services/ws-settings.ts';
import { isE164 } from './phone.ts';
import type { VoiceService } from './service.ts';

const basic = (sid: string, token: string) => `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;
/** A number that already got this many calls from AgentHive in the last day is left alone (automations only). */
const MAX_PER_NUMBER_PER_DAY = 2;

export interface PlaceCallInput {
  workspaceId: string;
  /** manual: a signed-in admin pressed the button. automation: a workflow step. */
  source: 'manual' | 'automation';
  to: string;
  lineId?: string | null;
  agentId?: string | null;
  purpose?: string;
  userId?: string | null;
  /** Automations must confirm the people they call agreed to be phoned. */
  consent?: boolean;
  actor?: Actor;
  now?: Date;
}

/**
 * Places phone calls and hands live calls to a person. Every call starts here so the same safety rules apply
 * whoever asked for it: valid number, a line that can be reached by the phone provider, never someone who asked
 * to be left alone, and (for automations) only with consent, outside quiet hours and not over and over.
 */
export class OutboundCalls {
  private readonly limiter = new RateLimiter(3_600_000, 20);

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly connections: ConnectionService,
    private readonly voice: VoiceService,
    private readonly settings: WsSettings,
    private readonly audit: AuditService,
    private readonly log: Logger,
  ) {}

  /** The phone line to call from: the one asked for, otherwise the workspace's first Twilio line. */
  private line(ws: string, lineId?: string | null) {
    if (lineId) return this.connections.row(ws, lineId);
    const rows = this.db.all<{ id: string }>(`SELECT id FROM connections WHERE workspace_id = ? AND provider = 'twilio' AND status = 'connected' ORDER BY created_at LIMIT 1`, ws);
    if (!rows[0]) throw badRequest('Connect a Twilio phone line in Apps first, so there is a number to call from.');
    return this.connections.row(ws, rows[0].id);
  }

  async place(i: PlaceCallInput): Promise<{ callId: string }> {
    const ws = i.workspaceId;
    const row = this.line(ws, i.lineId);
    if (row.provider !== 'twilio') throw badRequest('Only Twilio phone lines can place calls. The WhatsApp / other voice line receives calls only.');
    const meta = this.connections.meta(row);
    const agentId = i.agentId || (meta.voiceAgentId as string | undefined);
    if (!agentId) throw badRequest('Choose which AI employee should make the call.');
    const to = String(i.to ?? '').replace(/[\s()-]/g, '');
    if (!isE164(to)) throw badRequest('Write the number with the country code, like +919876543210.');
    if (to === meta.phoneNumber) throw badRequest('A line cannot call itself.');
    const problem = addressProblem(this.config.appUrl);
    if (problem) throw badRequest(`${problem.replace('Meta cannot reach it.', 'Twilio cannot reach it.')} Twilio needs a public https address to connect the call back to AgentHive.`);

    // Never someone who asked to be left alone, whoever is asking.
    const digits = normalizePhone(to);
    const person = digits ? this.db.get<{ id: string; do_not_contact: number }>('SELECT id, do_not_contact FROM people WHERE workspace_id = ? AND phone = ?', ws, digits) : undefined;
    if (person?.do_not_contact) throw conflict('This customer asked not to be contacted, so no call was placed.');

    if (i.source === 'automation') {
      if (i.consent !== true) throw badRequest('Calls from automations are only made to people who agreed to be phoned. Tick the box on the “Call a customer” step to confirm that, or remove the step.');
      const tz = this.db.get<{ timezone: string }>('SELECT timezone FROM workspaces WHERE id = ?', ws)?.timezone || 'UTC';
      const q = this.settings.section(ws, 'calls');
      if (inQuietHours(i.now ?? new Date(), tz, q.quietStart, q.quietEnd)) {
        throw conflict(`It is quiet time (${q.quietStart}–${q.quietEnd}), so no call was placed. You can change quiet hours in Settings → Features.`);
      }
      const since = new Date((i.now ?? new Date()).getTime() - 86_400_000).toISOString();
      const recent = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM voice_calls WHERE workspace_id = ? AND direction = 'outbound' AND to_number = ? AND started_at >= ?`, ws, to, since)?.n ?? 0;
      if (recent >= MAX_PER_NUMBER_PER_DAY) throw conflict(`${to} was already called ${recent} times today, so no call was placed.`);
    }

    if (!this.limiter.take(ws)) throw new AppError(429, 'rate_limited', 'You have placed many calls in the last hour. Please wait a little before calling again.');
    const call = this.voice.prepare({ workspaceId: ws, agentId, channel: 'phone', direction: 'outbound', connectionId: row.id, from: String(meta.phoneNumber ?? ''), to, userId: i.userId ?? null, purpose: i.purpose });
    const base = this.config.appUrl!.replace(/\/+$/, '');
    try {
      const out = await this.connections.withContext(row.id, async (ctx) => {
        const { accountSid, phoneNumber } = ctx.credentials.extra ?? {};
        return api<{ sid: string }>(ctx.fetch, `${ctx.endpoints.twilioApi}/2010-04-01/Accounts/${accountSid}/Calls.json`, {
          method: 'POST',
          headers: { authorization: basic(accountSid!, ctx.credentials.accessToken) },
          form: { To: to, From: phoneNumber, Url: `${base}/voice/out/${call.id}`, Method: 'POST', StatusCallback: `${base}/voice/status/${row.id}`, StatusCallbackMethod: 'POST' },
          retries: 0,
        });
      });
      this.voice.setExternalId(call.id, out.sid);
    } catch (e) {
      this.voice.markFailed(call.id, errMessage(e));
      throw e instanceof AppError ? e : new AppError(502, 'call_failed', `Twilio could not place the call: ${errMessage(e)}`);
    }
    this.audit.log({
      workspaceId: ws,
      actor: i.actor ?? (i.userId ? { type: 'user', id: i.userId } : { type: 'system', name: 'Automation' }),
      action: 'voice.outbound_call',
      target: { type: 'call', id: call.id },
      detail: { agentId, to, source: i.source },
    });
    return { callId: call.id };
  }

  /**
   * Moves a live call to a person. Twilio is told to fetch new instructions from us, which rings the team's numbers.
   * The caller leaves the AI's line at that moment.
   */
  async transfer(callId: string): Promise<void> {
    const call = this.db.get<{ id: string; workspace_id: string; connection_id: string | null; external_id: string | null; channel: string }>(
      'SELECT id, workspace_id, connection_id, external_id, channel FROM voice_calls WHERE id = ?',
      callId,
    );
    if (!call?.connection_id || !call.external_id || call.channel !== 'phone') throw badRequest('This call cannot be transferred.');
    const base = this.config.appUrl?.replace(/\/+$/, '');
    if (!base) throw badRequest('Set APP_URL to a public https address first. Twilio needs it to move the call.');
    await this.connections.withContext(call.connection_id, async (ctx) => {
      const { accountSid } = ctx.credentials.extra ?? {};
      return api(ctx.fetch, `${ctx.endpoints.twilioApi}/2010-04-01/Accounts/${accountSid}/Calls/${encodeURIComponent(call.external_id!)}.json`, {
        method: 'POST',
        headers: { authorization: basic(accountSid!, ctx.credentials.accessToken) },
        form: { Url: `${base}/voice/handoff/${call.connection_id}/${call.id}`, Method: 'POST' },
        retries: 0,
      });
    });
    this.log.info('call handed to a person', { callId });
  }
}
