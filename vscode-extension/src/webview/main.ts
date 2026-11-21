import type { FromWebview, ToWebview } from '../core/protocol.ts';
import type { ChatView, Item } from '../core/reducer.ts';

declare function acquireVsCodeApi(): { postMessage(m: FromWebview): void };
const vscode = acquireVsCodeApi();

const COLORS: Record<string, string> = { Analyst: 'var(--vscode-charts-blue)', Architect: 'var(--vscode-charts-purple)', Developer: 'var(--vscode-charts-green)', Tester: 'var(--vscode-charts-orange)', Reviewer: 'var(--vscode-charts-red)', System: 'var(--vscode-descriptionForeground)', You: 'var(--vscode-button-background)' };
const ROLE_NOTE: Record<string, string> = { Analyst: 'Makes sure the request is understood', Architect: 'Plans the solution', Developer: 'Writes the code', Tester: 'Writes the tests', Reviewer: 'Reads everything for problems' };

/** Makes an element. Text is always set with textContent, so nothing the server sends can become markup. */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function btn(label: string, onClick: () => void, primary = false): HTMLButtonElement {
  const b = el('button', primary ? 'primary' : '', label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}
const send = (m: FromWebview) => vscode.postMessage(m);

/* ---------- the fixed frame ---------- */
const app = document.getElementById('app')!;
const header = el('header');
const title = el('h1', '', 'New chat');
const statusBadge = el('span', 'badge', 'idle');
const history = el('select');
history.setAttribute('aria-label', 'Earlier chats');
history.addEventListener('change', () => {
  if (history.value) send({ type: 'openChat', id: history.value });
});
const newBtn = btn('New chat', () => send({ type: 'newChat' }));
header.append(title, statusBadge, history, newBtn);

const privacy = el('div', 'privacy');
const mkToggle = (which: 'names' | 'active', label: string) => {
  const l = el('label');
  const cb = el('input');
  cb.type = 'checkbox';
  cb.addEventListener('change', () => send({ type: 'setContext', which, value: cb.checked }));
  l.append(cb, document.createTextNode(` ${label}`));
  return { l, cb };
};
const tNames = mkToggle('names', 'Share file names with the AI');
const tActive = mkToggle('active', 'Share the open file with the AI');
privacy.append(el('span', '', 'Sent to your AgentHive server and on to Google Gemini:'), tNames.l, tActive.l);

const offline = el('div', 'offline', 'Can’t reach the server. Trying again…');
offline.hidden = true;
const log = el('div');
log.id = 'log';
log.setAttribute('role', 'log');
log.setAttribute('aria-live', 'polite');
const activity = el('div', 'activity');
activity.setAttribute('aria-live', 'polite');
const ask = el('div');
ask.id = 'ask';
const footer = el('footer');
const input = el('textarea');
input.rows = 2;
input.placeholder = 'Describe what you want to build. Enter to send, Shift+Enter for a new line.';
input.setAttribute('aria-label', 'Message to the AI Engineer');
const sendBtn = btn('Send', () => submit(), true);
const stopBtn = btn('Stop', () => send({ type: 'stop' }));
stopBtn.hidden = true;
footer.append(input, stopBtn, sendBtn);
app.append(header, privacy, offline, log, activity, ask, footer);

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
});
function submit() {
  const text = input.value.trim();
  if (!text || sendBtn.disabled) return;
  send({ type: 'send', text });
  input.value = '';
}

/* ---------- drawing ---------- */
let currentId: string | null = null;
let rendered = new Set<number>();
let latest: ChatView | null = null;

function who(agent: string, note?: string): HTMLElement {
  const w = el('div', 'who');
  const d = el('span', 'dot');
  d.style.setProperty('--c', COLORS[agent] ?? COLORS.System!);
  w.append(d, el('span', '', agent));
  if (note) w.append(el('span', 'muted', `· ${note}`));
  return w;
}
function tint<T extends HTMLElement>(node: T, agent: string): T {
  node.style.setProperty('--c', COLORS[agent] ?? COLORS.System!);
  return node;
}

function renderItem(it: Item): HTMLElement | null {
  const d = it.data ?? {};
  switch (it.kind) {
    case 'user': {
      return el('div', 'user', it.text);
    }
    case 'thinking': {
      const det = tint(el('details', 'thinking msg'), it.agent);
      det.append(el('summary', '', `${it.agent} · reasoning notes written by the AI (not hidden chain-of-thought)`), el('div', '', it.text));
      return det;
    }
    case 'message': {
      const w = tint(el('div', 'msg'), it.agent);
      w.append(who(it.agent, ROLE_NOTE[it.agent]), el('div', 'bubble', it.text));
      return tint(w, it.agent);
    }
    case 'status':
      return el('div', 'note', it.text);
    case 'question': {
      const c = tint(el('div', 'card msg'), it.agent);
      c.append(who(it.agent), el('div', '', it.text));
      const qs = Array.isArray(d.questions) ? d.questions : [];
      const ul = el('ul');
      for (const q of qs) ul.append(el('li', '', String(q?.question ?? '')));
      if (qs.length) c.append(ul);
      return c;
    }
    case 'plan': {
      const p = (d.plan ?? {}) as Record<string, any>;
      const c = tint(el('div', 'card msg'), it.agent);
      c.append(who(it.agent, 'the plan'), el('h3', '', it.text));
      if (p.stack) c.append(el('div', 'muted', `Stack: ${p.stack}`));
      if (Array.isArray(p.steps) && p.steps.length) {
        const ol = el('ol');
        for (const s of p.steps) ol.append(el('li', '', String(s)));
        c.append(ol);
      }
      if (Array.isArray(p.files)) {
        c.append(el('div', 'muted', 'Files:'));
        const ul = el('ul');
        for (const f of p.files) {
          const li = el('li', '', String(f?.path ?? ''));
          li.append(el('span', 'kind', String(f?.kind ?? '')), el('span', 'muted', ` ${String(f?.purpose ?? '')}`));
          ul.append(li);
        }
        c.append(ul);
      }
      if (d.droppedFiles) c.append(el('div', 'muted', `${d.droppedFiles} unsafe or extra file(s) were left out.`));
      if (p.howToRun) c.append(runBlock(String(p.howToRun)));
      if (Array.isArray(p.risks) && p.risks.length) c.append(el('div', 'muted', `Risks: ${p.risks.join('; ')}`));
      return c;
    }
    case 'file': {
      const c = tint(el('div', 'card msg'), it.agent);
      const path = String(d.path ?? '');
      c.append(who(it.agent), el('div', '', it.text), el('div', 'muted', `${d.purpose ?? ''} · ${d.lines ?? '?'} lines, ${d.bytes ?? '?'} bytes${d.notes ? ` · ${d.notes}` : ''}`));
      const row = el('div', 'row');
      row.append(btn('Review changes', () => send({ type: 'review', path })), btn('Apply', () => send({ type: 'apply', paths: [path] })));
      c.append(row);
      return c;
    }
    case 'review': {
      const c = tint(el('div', 'card msg'), it.agent);
      const issues: any[] = Array.isArray(d.issues) ? d.issues : [];
      const head = who(it.agent, `review ${d.round ?? ''}`);
      head.append(el('span', d.verdict === 'pass' ? 'badge ok' : 'badge bad', d.verdict === 'pass' ? 'No blocking problems' : 'Changes needed'));
      c.append(head, el('div', '', it.text));
      if (issues.length) {
        const ul = el('ul');
        for (const i of issues) {
          const li = el('li');
          li.append(el('span', `sev-${String(i.severity)}`, `${String(i.severity)} `), document.createTextNode(`${i.path ? `${i.path}: ` : ''}${String(i.problem ?? '')}`));
          ul.append(li);
        }
        c.append(ul);
      }
      return c;
    }
    case 'done': {
      const c = tint(el('div', 'card msg'), 'Developer');
      c.append(who('Result'), el('div', 'bubble', it.text));
      const row = el('div', 'row');
      row.append(btn('Apply all files…', () => send({ type: 'apply', paths: 'all' }), true));
      c.append(row);
      if (d.howToRun) c.append(runBlock(String(d.howToRun)));
      c.append(el('div', 'muted', 'Nothing was run. Check the diff for each file before you apply it.'));
      return c;
    }
    case 'error': {
      const c = el('div', 'card error msg');
      c.append(who('System'), el('div', '', it.text));
      return c;
    }
    default:
      return null;
  }
}

/** The "how to run" text with a Copy button and an "Open terminal" button. The terminal opens with the command typed but not run. */
function runBlock(text: string): HTMLElement {
  const wrap = el('div');
  wrap.append(el('div', 'muted', 'How to run it:'), el('pre', '', text));
  const row = el('div', 'row');
  row.append(btn('Copy', () => send({ type: 'copy', text })));
  const first = text.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#') && l.length <= 1000);
  if (first) row.append(btn('Open terminal (does not run it)', () => send({ type: 'terminal', command: first })));
  wrap.append(row);
  return wrap;
}

function renderQuestions(v: ChatView) {
  ask.replaceChildren();
  if (v.status !== 'awaiting_answer' || !v.questions.length) return;
  const card = el('div', 'card');
  card.append(el('h3', '', 'The team needs a few answers'), el('div', 'muted', 'Answer what you can. Anything you leave empty is decided for you.'));
  const inputs: { id: string; input: HTMLInputElement }[] = [];
  for (const q of v.questions) {
    const box = el('div', 'q');
    const lab = el('label', '', q.question);
    const field = el('input');
    field.type = 'text';
    field.maxLength = 1000;
    field.id = `q-${q.id}`;
    lab.htmlFor = field.id;
    box.append(lab);
    if (q.why) box.append(el('div', 'muted', q.why));
    if (q.options?.length) {
      const o = el('div', 'opts');
      for (const opt of q.options) o.append(btn(opt, () => (field.value = opt)));
      box.append(o);
    }
    box.append(field);
    inputs.push({ id: q.id, input: field });
    card.append(box);
  }
  const go = btn('Send answers', () => send({ type: 'answer', answers: inputs.map((x) => ({ id: x.id, answer: x.input.value.trim() })) }), true);
  card.append(go);
  ask.append(card);
}

const LABEL: Record<string, string> = { idle: 'ready', running: 'working', awaiting_answer: 'needs your answers', done: 'finished', failed: 'stopped', cancelled: 'stopped by you' };

function render(v: ChatView, sessions: { id: string; title: string; status: string }[], ctx: { names: boolean; active: boolean }) {
  latest = v;
  if (currentId !== v.sessionId) {
    currentId = v.sessionId;
    rendered = new Set();
    log.replaceChildren();
  }
  title.textContent = v.title;
  statusBadge.textContent = LABEL[v.status] ?? v.status;
  statusBadge.className = `badge${v.status === 'done' ? ' ok' : v.status === 'failed' ? ' bad' : ''}`;
  offline.hidden = v.connection === 'ok';
  tNames.cb.checked = ctx.names;
  tActive.cb.checked = ctx.active;

  history.replaceChildren(new Option('Earlier chats…', ''));
  for (const s of sessions) history.append(new Option(`${s.title.slice(0, 40)} (${(LABEL[s.status] ?? s.status)})`, s.id));
  history.value = '';

  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  if (!v.items.length && !log.querySelector('.empty')) {
    const e = el('div', 'empty');
    e.append(el('p', '', 'Describe what you want to build. A team of AI roles will work on it, and you will see each one’s notes as they go.'));
    const roles = el('p', 'muted', 'Analyst · Architect · Developer · Tester · Reviewer');
    e.append(roles, el('p', 'muted', 'If it is missing something it needs to know, it asks you first. It proposes files; nothing is written to your project until you review and apply them, and nothing is run.'));
    log.append(e);
  }
  if (v.items.length) log.querySelector('.empty')?.remove();
  for (const it of v.items) {
    if (rendered.has(it.id)) continue;
    rendered.add(it.id);
    const node = renderItem(it);
    if (node) log.append(node);
  }
  if (nearBottom) log.scrollTop = log.scrollHeight;

  activity.replaceChildren();
  if (v.activity && v.status === 'running') {
    const sp = el('span', 'spin');
    sp.setAttribute('aria-hidden', 'true');
    activity.append(sp, el('span', '', `${v.activity.agent}: ${v.activity.text}`));
  } else if (v.status === 'running') {
    activity.append(el('span', 'spin'), el('span', '', 'Working…'));
  }
  renderQuestions(v);
  if (v.status === 'failed') {
    if (!ask.querySelector('.retry')) {
      const row = el('div', 'row retry');
      row.append(btn('Retry from where it stopped', () => send({ type: 'retry' }), true));
      ask.replaceChildren(row);
    }
  }
  const live = v.status === 'running';
  stopBtn.hidden = !(live || v.status === 'awaiting_answer');
  sendBtn.disabled = live || v.status === 'awaiting_answer';
  input.placeholder = v.sessionId ? (live ? 'The team is working…' : v.status === 'awaiting_answer' ? 'Answer the questions above first.' : 'Ask for a change or a new piece…') : 'Describe what you want to build. Enter to send, Shift+Enter for a new line.';
}

let toastTimer: number | undefined;
function toast(level: 'info' | 'error', text: string) {
  document.querySelector('.toast')?.remove();
  const t = el('div', `toast ${level}`, text);
  t.setAttribute('role', level === 'error' ? 'alert' : 'status');
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.remove(), 6000);
}

window.addEventListener('message', (e: MessageEvent) => {
  const m = e.data as ToWebview;
  if (!m || typeof m !== 'object') return;
  if (m.type === 'view' && m.view && Array.isArray(m.view.items)) render(m.view, Array.isArray(m.sessions) ? m.sessions : [], m.context ?? { names: false, active: false });
  else if (m.type === 'toast' && typeof m.text === 'string') toast(m.level === 'error' ? 'error' : 'info', m.text);
});

render({ sessionId: null, title: 'New chat', status: 'idle', stage: '', lastId: 0, items: [], activity: null, questions: [], files: {}, error: null, connection: 'ok' }, [], { names: false, active: false });
void latest;
send({ type: 'ready' });
