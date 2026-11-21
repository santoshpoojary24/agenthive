import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { Link } from 'react-router-dom';
import { Mic, MicOff, Phone, PhoneOff } from 'lucide-react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { errorText } from '../../lib/api';
import { clock, VoiceClient, type VoiceOverview, type VoiceSettings, type VoiceState, type VoiceTurn } from '../../lib/voice';
import type { Agent } from '../../lib/types';
import { Button, CopyButton, Field, Notice, Select, Skeleton, Switch, Textarea } from '../../ui/kit';
import { AppIcon } from '../../ui/badge';

/** The Talk button: the live conversation with this AI employee, using this browser's microphone and speaker. */
function TalkCard({ agent, ready }: { agent: Agent; ready: boolean }) {
  const { api } = useWs();
  const [state, setState] = useState<VoiceState>('idle');
  const [detail, setDetail] = useState('');
  const [turns, setTurns] = useState<VoiceTurn[]>([]);
  const [speaking, setSpeaking] = useState<'agent' | 'caller' | 'none'>('none');
  const [muted, setMuted] = useState(false);
  const [secs, setSecs] = useState(0);
  const [notes, setNotes] = useState<string[]>([]);
  const orb = useRef<HTMLDivElement>(null);
  const client = useRef<VoiceClient | null>(null);
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => () => client.current?.stop(), []);
  useEffect(() => {
    if (state !== 'live') return;
    const t = setInterval(() => setSecs((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [state]);
  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight, behavior: 'smooth' });
  }, [turns]);

  const start = async () => {
    setTurns([]);
    setNotes([]);
    setSecs(0);
    setDetail('');
    setMuted(false);
    setState('connecting');
    const c = new VoiceClient({
      onState: (s, d) => {
        setState(s);
        if (d) setDetail(d);
      },
      onTranscript: setTurns,
      onSpeaking: setSpeaking,
      onNote: (n) => setNotes((x) => [...x, n]),
      onLevel: (l) => {
        if (orb.current) orb.current.style.setProperty('--level', String(l));
      },
    });
    client.current = c;
    try {
      const t = await api.post<{ path: string }>(`/agents/${agent.id}/voice/ticket`);
      await c.start(t.path);
    } catch (e) {
      c.stop();
      setState('error');
      setDetail(errorText(e));
    }
  };
  const live = state === 'live';
  const busy = state === 'connecting';
  const label = state === 'connecting' ? 'Connecting…' : live ? (speaking === 'agent' ? `${agent.name} is speaking` : speaking === 'caller' ? 'Listening to you' : 'Go ahead, I’m listening') : state === 'ended' ? 'Call ended' : `Talk to ${agent.name}`;

  return (
    <section className="rounded-xl border border-line bg-panel p-5" aria-label={`Talk to ${agent.name}`}>
      <div className="flex flex-col items-center text-center">
        <div ref={orb} className={clsx('voice-orb', live && 'is-live', speaking === 'agent' && 'is-agent', busy && 'is-busy')} style={{ ['--orb' as string]: agent.avatarColor }}>
          <span className="ring r1" />
          <span className="ring r2" />
          <span className="core">
            <Phone size={26} aria-hidden />
          </span>
        </div>
        <p className="mt-4 text-[15px] font-medium" aria-live="polite">
          {label}
        </p>
        <p className="mt-0.5 h-5 text-[13px] text-muted">{live ? clock(secs) : state === 'error' ? '' : 'Uses your microphone. Costs a little AI budget while you talk.'}</p>
        {state === 'error' && (
          <Notice tone="danger" className="mt-3 w-full text-left" title="The call could not start">
            {detail}
          </Notice>
        )}
        {state === 'ended' && detail && <p className="mt-1 text-[13px] text-muted">{detail.charAt(0).toUpperCase() + detail.slice(1)}.</p>}
        <div className="mt-4 flex items-center gap-2">
          {!live && !busy && (
            <Button variant="primary" icon={<Phone size={16} />} onClick={start} disabled={!ready || agent.status === 'paused'}>
              {state === 'ended' || state === 'error' ? 'Call again' : 'Start a call'}
            </Button>
          )}
          {busy && (
            <Button variant="secondary" onClick={() => client.current?.stop()}>
              Cancel
            </Button>
          )}
          {live && (
            <>
              <Button
                icon={muted ? <MicOff size={16} /> : <Mic size={16} />}
                onClick={() => {
                  client.current?.setMuted(!muted);
                  setMuted(!muted);
                }}
                aria-pressed={muted}
              >
                {muted ? 'Unmute' : 'Mute'}
              </Button>
              <Button variant="danger" icon={<PhoneOff size={16} />} onClick={() => client.current?.stop()}>
                End call
              </Button>
            </>
          )}
        </div>
        {!ready && <p className="mt-3 text-[13px] text-muted">Add a Gemini API key in Settings → AI first.</p>}
      </div>
      {(turns.length > 0 || notes.length > 0) && (
        <div ref={log} className="mt-5 max-h-64 space-y-2 overflow-y-auto border-t border-line pt-4" aria-label="Live transcript">
          {turns.map((t, i) => (
            <div key={i} className={clsx('flex', t.role === 'caller' ? 'justify-end' : 'justify-start')}>
              <p className={clsx('max-w-[85%] rounded-2xl px-3.5 py-2 text-[14px] leading-snug transition-opacity', t.role === 'caller' ? 'bg-brand text-white' : 'bg-panel2', t.partial && 'opacity-70')}>{t.text}</p>
            </div>
          ))}
          {notes.map((n, i) => (
            <Notice key={i} tone="ok" title="Message taken for the team">
              {n}
            </Notice>
          ))}
        </div>
      )}
    </section>
  );
}

function LineRow({ line, agent, onToggle, busy }: { line: VoiceOverview['lines'][number]; agent: Agent; onToggle: (on: boolean) => void; busy: boolean }) {
  const { api, can } = useWs();
  const [setup, setSetup] = useState<{ url: string; automatic: boolean; addressProblem: string | null } | null>(null);
  const load = useAction(() => api.get<{ url: string; automatic: boolean; addressProblem: string | null }>(`/voice/lines/${line.id}/setup`), { onSuccess: (r) => setSetup(r) });
  const mine = line.agentId === agent.id;
  const sip = line.format === 'sip';
  let origin = '';
  try {
    origin = setup ? new URL(setup.url).origin : '';
  } catch {
    /* shown without the download line */
  }
  return (
    <li className="py-3">
      <div className="flex items-center gap-3">
        <AppIcon provider={line.provider === 'twilio' ? 'twilio' : sip ? 'voiceline' : 'whatsapp'} color={line.provider === 'twilio' ? '#F22F46' : sip ? '#0E8A6B' : '#25D366'} size={34} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14.5px] font-medium">{line.name}</p>
          <p className="truncate text-[12.5px] text-muted">
            {sip ? 'Free SIP gateway' : line.channel === 'whatsapp' ? 'WhatsApp calls' : 'Phone calls'}
            {line.agentId && !mine ? ` · answered by ${line.agentName}` : ''}
          </p>
        </div>
        <Switch checked={mine} onChange={onToggle} label={`${agent.name} answers ${line.name}`} disabled={!can('admin') || busy} />
      </div>
      {can('admin') && mine && (
        <div className="ml-[46px] mt-2">
          {setup ? (
            <div className="rounded-lg border border-line bg-panel2 p-3 text-[13px]">
              {setup.automatic && <p className="mb-1.5 text-ok">AgentHive already set this address in Twilio for you.</p>}
              <p className="text-muted">{sip ? 'Line address for your SIP gateway (keep it secret):' : 'Voice webhook address (method POST):'}</p>
              <div className="mt-1 flex items-center gap-2">
                <code className="min-w-0 flex-1 break-all rounded bg-panel px-2 py-1 text-[12px]">{setup.url}</code>
                <CopyButton text={setup.url} />
              </div>
              {sip && (
                <div className="mt-3">
                  <p className="text-muted">Run the gateway where your phone system can reach it (Node 22 or newer). It needs no account with any phone company:</p>
                  <div className="mt-1 flex items-start gap-2">
                    <pre className="min-w-0 flex-1 overflow-x-auto rounded bg-panel px-2 py-1.5 text-[12px]">{`curl -O ${origin}/downloads/agenthive-gateway.mjs\nLINE_URL='${setup.url}' \\\nSIP_ALLOW='your.phone.system.ip' \\\nnode agenthive-gateway.mjs`}</pre>
                    <CopyButton text={`curl -O ${origin}/downloads/agenthive-gateway.mjs\nLINE_URL='${setup.url}' SIP_ALLOW='your.phone.system.ip' node agenthive-gateway.mjs`} />
                  </div>
                  <p className="mt-1.5 text-muted">Then call sip:anything@your-server:5090 from any SIP phone app. Setup guide: docs/VOICE_SELF_HOSTED.md.</p>
                </div>
              )}
              {setup.addressProblem && <p className="mt-2 text-signal">{setup.addressProblem}</p>}
            </div>
          ) : (
            <button type="button" className="text-[13px] font-medium text-brand hover:underline" onClick={() => load.mutate()}>
              Show the webhook address
            </button>
          )}
        </div>
      )}
    </li>
  );
}

export function VoiceTab({ agent }: { agent: Agent }) {
  const { api, can, to } = useWs();
  const ov = useWQuery<VoiceOverview>('/voice/overview');
  const st = useWQuery<{ settings: VoiceSettings }>(`/agents/${agent.id}/voice`);
  const [f, setF] = useState<VoiceSettings | null>(null);
  useEffect(() => {
    if (st.data) setF(st.data.settings);
  }, [st.data]);
  const save = useAction((v: Partial<VoiceSettings>) => api.put(`/agents/${agent.id}/voice`, v), { invalidate: ['/voice', `/agents/${agent.id}`], success: 'Saved.' });
  const assign = useAction((v: { lineId: string; on: boolean }) => api.put(`/voice/lines/${v.lineId}`, { agentId: v.on ? agent.id : null }), { invalidate: ['/voice'], success: (_r, v) => (v.on ? `${agent.name} now answers this line.` : 'This line no longer has an answering employee.') });

  if (ov.isLoading || st.isLoading || !f) {
    return (
      <div className="grid gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]" aria-busy>
        <Skeleton className="h-72" />
        <Skeleton className="h-72" />
      </div>
    );
  }
  const o = ov.data!;
  const saved = st.data!.settings;
  const dirty = JSON.stringify(f) !== JSON.stringify(saved);
  const ro = !can('admin');
  const set = <K extends keyof VoiceSettings>(k: K, v: VoiceSettings[K]) => setF((x) => (x ? { ...x, [k]: v } : x));

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      <div className="space-y-4">
        <TalkCard agent={agent} ready={o.aiReady} />
        <Notice tone="info" title="What can the voice do?">
          {agent.name} speaks in real time, looks things up in your Knowledge, takes messages for the team and hangs up when the conversation is done. Anything that changes an app or sends something still waits for your approval in text work.
        </Notice>
      </div>

      <div className="space-y-6">
        <section className="rounded-xl border border-line bg-panel p-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-[15px] font-semibold">Answer calls</h2>
              <p className="mt-0.5 text-[13px] text-muted">When on, {agent.name} picks up calls on the lines below. The Talk button on this page always works for testing.</p>
            </div>
            <Switch checked={f.enabled} onChange={(v) => set('enabled', v)} label="Answer calls" disabled={ro} />
          </div>
          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            <Field label="Voice">
              <Select value={f.voice} onChange={(e) => set('voice', e.target.value)} disabled={ro}>
                {o.voices.map((v) => (
                  <option key={v.name} value={v.name}>
                    {v.name} · {v.style}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Language" hint="Automatic follows the caller.">
              <Select value={f.languageCode ?? ''} onChange={(e) => set('languageCode', e.target.value || null)} disabled={ro}>
                <option value="">Automatic</option>
                {o.languages.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Longest call" className="sm:col-span-1">
              <Select value={String(f.maxMinutes)} onChange={(e) => set('maxMinutes', Number(e.target.value))} disabled={ro}>
                {[2, 5, 10, 15, 30, 60].map((m) => (
                  <option key={m} value={m}>
                    {m} minutes
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Field label="Opening line" hint={`What ${agent.name} says first. Leave empty for a friendly default that says it is an AI assistant.`} className="mt-4">
            <Textarea rows={2} value={f.greeting} maxLength={500} onChange={(e) => set('greeting', e.target.value)} disabled={ro} placeholder={`Hello, thanks for calling. This is ${agent.name}, the AI assistant. How can I help?`} />
          </Field>
          {!ro && (
            <div className="mt-4 flex items-center gap-3">
              <Button variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate({ enabled: f.enabled, voice: f.voice, languageCode: f.languageCode, greeting: f.greeting, maxMinutes: f.maxMinutes })}>
                Save voice settings
              </Button>
              {dirty && <span className="text-[13px] text-muted">Unsaved changes</span>}
            </div>
          )}
        </section>

        <section className="rounded-xl border border-line bg-panel p-5">
          <h2 className="text-[15px] font-semibold">Lines {agent.name} answers</h2>
          {o.lines.length === 0 ? (
            <div className="mt-2 text-[13.5px] text-muted">
              <p>No phone line is connected yet. Connect Twilio for a normal phone number, or a WhatsApp voice line, in Apps.</p>
              <Link to={to('apps')} className="mt-2 inline-block font-medium text-brand hover:underline">
                Connect a line →
              </Link>
            </div>
          ) : (
            <ul className="mt-1 divide-y divide-line">
              {o.lines.map((l) => (
                <LineRow key={l.id} line={l} agent={agent} busy={assign.isPending} onToggle={(on) => assign.mutate({ lineId: l.id, on })} />
              ))}
            </ul>
          )}
          {!f.enabled && o.lines.some((l) => l.agentId === agent.id) && (
            <Notice tone="signal" className="mt-3" title="Answer calls is off">
              {agent.name} is chosen for a line but will not pick up until you turn on “Answer calls” above and save.
            </Notice>
          )}
          {o.addressProblem && o.lines.length > 0 && (
            <Notice tone="signal" className="mt-3" title="Phone providers cannot reach AgentHive yet">
              {o.addressProblem.replace('Meta cannot reach it.', 'Your phone provider cannot reach it.').replace('Meta only sends messages to https addresses.', 'Phone providers only call https addresses.')}
            </Notice>
          )}
          <Notice tone="info" className="mt-3" title="What about Instagram calls?">
            Instagram has no calling API for businesses, so no AI can answer an Instagram voice call. {agent.name} can still answer your Instagram messages in the Inbox.
          </Notice>
        </section>
      </div>
    </div>
  );
}
