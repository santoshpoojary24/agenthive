import type { Config } from '../config.ts';
import { type Db, nowIso, toJson } from '../db/index.ts';
import type { Logger } from '../lib/logger.ts';
import type { ConnectionService } from '../services/connections.ts';
import type { NotificationService } from '../services/notifications.ts';
import type { WsSettings } from '../services/ws-settings.ts';
import type { FinishedCall } from './service.ts';

export interface RecapResult {
  email?: string;
  whatsapp?: string;
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * After every call the owner can get a short written summary on WhatsApp and/or by email, so they do not have to open
 * the app to know what happened. The numbers and the address are the owner's own, set in Settings → Features.
 */
export class CallRecap {
  constructor(
    private readonly db: Db,
    private readonly settings: WsSettings,
    private readonly connections: ConnectionService,
    private readonly notifications: NotificationService,
    private readonly config: Config,
    private readonly log: Logger,
  ) {}

  /** The text of the recap, written for a phone screen. */
  compose(call: FinishedCall): { subject: string; text: string } {
    const agent = call.agentId ? this.db.get<{ name: string }>('SELECT name FROM agents WHERE id = ?', call.agentId)?.name : undefined;
    const who = (call.direction === 'inbound' ? call.from : call.to) || 'an unknown number';
    const person = call.personId ? this.db.get<{ name: string | null }>('SELECT name FROM people WHERE id = ?', call.personId)?.name : undefined;
    const label = person && person !== who ? `${person} (${who})` : who;
    const head = call.status === 'missed' ? (call.direction === 'inbound' ? `Missed call from ${label}` : `${label} did not answer`) : call.direction === 'inbound' ? `Call from ${label}` : `Call to ${label}`;
    const lines = [`${head}${agent ? ` · ${agent}` : ''}${call.durationSec ? ` · ${mmss(call.durationSec)}` : ''}`];
    if (call.summary) lines.push('', call.summary);
    else if (call.status === 'completed') lines.push('', 'No summary was written for this call.');
    else if (call.endReason) lines.push('', call.endReason);
    const messages = call.notes.filter((n) => n?.kind === 'message');
    if (messages.length) {
      lines.push('', messages.length === 1 ? 'Message taken:' : 'Messages taken:');
      for (const m of messages) lines.push(`- ${m.urgency === 'urgent' ? 'URGENT · ' : ''}${m.callerName}: ${clip(String(m.message), 300)} (call back ${m.callbackNumber})`);
    }
    const h = this.db.get<{ handoff_json: string | null; transferred_to: string | null }>('SELECT handoff_json, transferred_to FROM voice_calls WHERE id = ?', call.id);
    if (h?.transferred_to) lines.push('', `Passed to ${h.transferred_to}.`);
    if (this.config.appUrl) lines.push('', `Open: ${this.config.appUrl.replace(/\/+$/, '')}/w/${call.workspaceId}/calls?open=${call.id}`);
    return { subject: clip(head, 90), text: lines.join('\n') };
  }

  /** Sends the recap once per call. Never throws: a recap problem must not hurt anything else. */
  async send(call: FinishedCall): Promise<RecapResult | null> {
    if (call.channel === 'web' || call.status === 'failed') return null;
    const cfg = this.settings.section(call.workspaceId, 'recap');
    if (!cfg.email && !cfg.whatsapp) return null;
    const done = this.db.get<{ recap_json: string | null }>('SELECT recap_json FROM voice_calls WHERE id = ?', call.id);
    if (!done || done.recap_json) return null;
    // Claim it first, so two finishes can never send twice.
    const claimed = this.db.run(`UPDATE voice_calls SET recap_json = '{}' WHERE id = ? AND recap_json IS NULL`, call.id);
    if (!claimed.changes) return null;

    const { subject, text } = this.compose(call);
    const result: RecapResult = {};
    const ws = call.workspaceId;
    const first = (provider: string) => this.db.get<{ id: string }>(`SELECT id FROM connections WHERE workspace_id = ? AND provider = ? AND status = 'connected' ORDER BY created_at LIMIT 1`, ws, provider)?.id;

    if (cfg.email) {
      const gmail = first('gmail');
      if (!gmail) result.email = 'Connect Gmail in Apps to send summaries by email.';
      else {
        try {
          await this.connections.runAction(gmail, 'send_email', { to: cfg.email, subject: `AgentHive: ${subject}`, body: text });
          result.email = 'sent';
        } catch (e) {
          result.email = `failed: ${(e as Error).message}`.slice(0, 200);
        }
      }
    }
    if (cfg.whatsapp) {
      const wa = first('whatsapp');
      if (!wa) result.whatsapp = 'Connect WhatsApp in Apps to send summaries there.';
      else {
        try {
          await this.connections.runAction(wa, 'send_message', { recipient_id: cfg.whatsapp, text: clip(text, 3500) });
          result.whatsapp = 'sent';
        } catch (e) {
          result.whatsapp = `failed: ${(e as Error).message}`.slice(0, 200);
        }
      }
    }
    this.db.run('UPDATE voice_calls SET recap_json = ? WHERE id = ?', toJson({ ...result, at: nowIso() }), call.id);
    const problems = Object.entries(result).filter(([, v]) => v && v !== 'sent');
    if (problems.length) {
      const where = problems.map(([k]) => (k === 'whatsapp' ? 'WhatsApp' : 'email')).join(' and ');
      const why = problems.map(([k, v]) => `${k === 'whatsapp' ? 'WhatsApp' : 'Email'}: ${v}`).join('\n');
      const hint = result.whatsapp && result.whatsapp !== 'sent' && /failed/.test(result.whatsapp) ? '\nWhatsApp only delivers to a number that messaged your business number in the last 24 hours. Send it a quick “hi” from that phone and it will work.' : '';
      this.notifications.create({ workspaceId: ws, kind: 'voice', title: `Call summary was not sent by ${where}`, body: `${why}${hint}`, link: `/calls?open=${call.id}`, dedupe: true });
      this.log.warn('call recap not fully sent', { callId: call.id, result });
    }
    return result;
  }
}
