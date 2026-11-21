// The app's own pages: choose how to run AgentHive, "starting…", "can't reach the server", "keeps stopping".
// All text is put in with textContent, never as HTML.
(function () {
  const root = document.getElementById('root');
  const d = window.desktop;
  const el = (tag, props, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return n;
  };
  let state = null;
  let busy = false;

  function setup() {
    const err = el('p', { class: 'error', id: 'cloud-error', role: 'alert' });
    const input = el('input', { id: 'cloud-url', type: 'text', placeholder: 'agents.yourcompany.com', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'cloud-error', value: state.cloudUrl || '' });
    const connect = el('button', { class: 'primary', type: 'submit' }, 'Connect');
    const form = el('form', { onsubmit: async (e) => {
      e.preventDefault();
      if (busy) return;
      busy = true; connect.disabled = true; connect.textContent = 'Checking…'; err.textContent = '';
      const r = await d.useCloud(input.value);
      busy = false; connect.disabled = false; connect.textContent = 'Connect';
      if (!r.ok) err.textContent = r.reason || 'Could not connect.';
    } }, el('label', { for: 'cloud-url' }, 'Address of your AgentHive server'), input, err, el('div', { class: 'row' }, connect));
    const local = el('button', { class: 'primary', type: 'button', onclick: async () => { local.disabled = true; await d.useLocal(); } }, 'Start on this computer');
    return el('div', { class: 'wrap' },
      el('h1', {}, state.mode ? 'How should AgentHive run?' : 'Welcome to AgentHive'),
      el('p', {}, 'Choose where your AI employees and automations run. You can change this later from the tray icon.'),
      el('div', { class: 'cards' },
        el('section', { class: 'card' }, el('span', { class: 'tag' }, 'Best for always-on work'), el('h2', {}, 'Use AgentHive in the cloud'),
          el('p', { class: 'small' }, 'Connect to the server where AgentHive is installed. Your automations keep running there even when this computer is off or this app is closed.'), form),
        el('section', { class: 'card' }, el('span', { class: 'tag' }, 'Private, on this computer'), el('h2', {}, 'Run AgentHive on this computer'),
          el('p', { class: 'small' }, 'Everything is stored on this computer and nothing is sent to a server of ours. Your automations run only while this computer is on and AgentHive is open. Closing the window keeps it running in the tray; quitting, shutting down or (unless kept awake) sleeping stops it.'),
          el('div', { class: 'row' }, local))));
  }
  function starting() {
    const s = state.server;
    const text = s && s.state === 'backoff' ? 'AgentHive stopped and is starting again…' : 'Starting AgentHive on this computer…';
    return el('div', { class: 'wrap center' }, el('div', { class: 'spin', role: 'status', 'aria-label': 'Loading' }), el('h1', {}, text), el('p', {}, 'The first start can take up to a minute.'),
      el('div', { class: 'row', style: 'justify-content:center' }, el('button', { type: 'button', onclick: () => d.openLog() }, 'Show the log')));
  }
  function offline() {
    return el('div', { class: 'wrap center' }, el('h1', {}, 'Cannot reach your server'),
      el('p', {}, state.cloudUrl ? 'The app could not open ' + state.cloudUrl + '.' : 'The app could not open your server.'),
      state.note ? el('p', { class: 'small' }, state.note) : null,
      el('p', { class: 'small' }, 'Check your internet connection. If the address changed, choose “Change server”. Your automations are not affected: they run on the server.'),
      el('div', { class: 'row', style: 'justify-content:center' }, el('button', { class: 'primary', type: 'button', onclick: () => d.retry() }, 'Try again'), el('button', { type: 'button', onclick: () => d.changeMode() }, 'Change server')));
  }
  function failed() {
    const l = state.server && state.server.lastExit;
    return el('div', { class: 'wrap center' }, el('h1', {}, 'AgentHive could not start'), el('p', {}, state.note || 'The program on this computer keeps stopping.'),
      l ? el('p', { class: 'small' }, 'Last exit: code ' + (l.code == null ? 'none' : l.code) + (l.signal ? ', signal ' + l.signal : '') + '.') : null,
      el('div', { class: 'row', style: 'justify-content:center' }, el('button', { class: 'primary', type: 'button', onclick: () => d.retry() }, 'Try again'), el('button', { type: 'button', onclick: () => d.openLog() }, 'Show the log'), el('button', { type: 'button', onclick: () => d.changeMode() }, 'Use the cloud instead')));
  }
  function render() {
    if (!state) return;
    const v = state.view;
    const node = v === 'starting' ? starting() : v === 'offline' ? offline() : v === 'failed' ? failed() : setup();
    // keep what is typed in the address box while the state refreshes in the background
    const typed = document.getElementById('cloud-url');
    const keep = typed && document.activeElement === typed ? typed.value : null;
    root.replaceChildren(node);
    const again = document.getElementById('cloud-url');
    if (again && keep !== null) { again.value = keep; again.focus(); }
    document.title = 'AgentHive';
  }
  if (!d) { root.textContent = 'This page only works inside the AgentHive app.'; return; }
  d.onChange((s) => { state = s; render(); });
  d.getState().then((s) => { state = s; render(); });
  window.addEventListener('hashchange', () => d.getState().then((s) => { state = s; render(); }));
})();
