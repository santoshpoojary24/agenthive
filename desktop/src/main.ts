import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, powerSaveBlocker, safeStorage, screen, session, shell, Tray, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { linuxAutostartEntry } from './autostart';
import { sanitizeBounds, DEFAULT_SIZE, MIN_HEIGHT, MIN_WIDTH } from './bounds';
import { ConfigStore, type DesktopConfig, type Mode } from './config';
import { CHANNELS, isTrustedSender, parseUseCloud } from './ipc';
import { buildServerEnv, choosePort, resolveServerEntry } from './local';
import { lineSplitter, RotatingLog } from './logfile';
import { probeServer } from './probe';
import { loadOrCreateAppSecret, SecretUnreadable, setAsideAppSecret, type Cipher } from './secrets';
import { Supervisor, type ChildHandle } from './supervisor';
import { navigationPolicy, parseServerUrl, permissionAllowed, safeExternalUrl } from './urls';

type View = 'setup' | 'starting' | 'offline' | 'failed';

const userData = app.getPath('userData');
const logsDir = path.join(userData, 'logs');
const dataDir = path.join(userData, 'data');
const appLog = new RotatingLog(path.join(logsDir, 'desktop.log'));
const serverLog = new RotatingLog(path.join(logsDir, 'server.log'));
const store = new ConfigStore(path.join(userData, 'config.json'));
const pageFile = path.join(__dirname, 'renderer', 'app.html');
const iconDir = app.isPackaged ? path.join(process.resourcesPath, 'icons') : path.join(__dirname, '..', 'resources', 'icons');
const startHidden = process.argv.includes('--hidden');

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let sup: Supervisor | null = null;
let blocker: number | null = null;
let serverOrigin = ''; // the address the window is allowed to stay on
let view: View | 'app' = 'setup';
let viewNote = '';
let quitting = false;
let localPort = 0;
let protection: 'os' | 'file-permissions' | null = null;
let trayWorks = false;

const note = (s: string) => appLog.write(`[desktop] ${s}`);
process.on('uncaughtException', (e) => note(`uncaught: ${e.stack ?? e.message}`));
process.on('unhandledRejection', (e) => note(`unhandled rejection: ${String((e as Error)?.stack ?? e)}`));

/* ------------------------------------------------------------------ state shown on the setup page */

function stateForPage() {
  const c = store.load();
  return {
    view,
    note: viewNote,
    mode: c.mode,
    cloudUrl: c.cloudUrl,
    server: sup ? { state: sup.state, restarts: sup.restarts, lastExit: sup.lastExit } : null,
    port: localPort || c.localPort,
    version: app.getVersion(),
    platform: process.platform,
    keyProtection: protection,
    keepAwake: c.keepAwake,
    dataDir,
  };
}
function pushState() {
  win?.webContents.send('desktop:state-changed', stateForPage());
  refreshTray();
}
function showView(v: View, text = '') {
  view = v;
  viewNote = text;
  if (!win || win.isDestroyed()) return;
  void win.loadFile(pageFile, { hash: v });
  refreshTray();
}

/* ------------------------------------------------------------------ the window */

function createWindow(): BrowserWindow {
  const c = store.load();
  const saved = sanitizeBounds(c.bounds, screen.getAllDisplays().map((d) => d.workArea));
  const w = new BrowserWindow({
    ...(saved ?? DEFAULT_SIZE),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    title: 'AgentHive',
    backgroundColor: '#0b1218',
    icon: path.join(iconDir, 'window.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: !app.isPackaged,
      spellcheck: true,
    },
  });
  if (c.maximized) w.maximize();
  w.once('ready-to-show', () => {
    if (!startHidden || !store.load().mode) w.show();
  });
  let t: NodeJS.Timeout | null = null;
  const remember = () => {
    if (t) clearTimeout(t);
    t = setTimeout(() => {
      if (w.isDestroyed() || w.isMinimized() || w.isFullScreen()) return;
      store.update({ maximized: w.isMaximized(), ...(w.isMaximized() ? {} : { bounds: w.getBounds() }) });
    }, 600);
  };
  w.on('resize', remember);
  w.on('move', remember);
  w.on('maximize', remember);
  w.on('unmaximize', remember);
  w.on('close', (e) => {
    if (quitting) return;
    const cfg = store.load();
    if (cfg.closeToTray && trayWorks) {
      e.preventDefault();
      w.hide();
      if (!cfg.trayHintShown) {
        store.update({ trayHintShown: true });
        if (Notification.isSupported()) new Notification({ title: 'AgentHive is still running', body: cfg.mode === 'local' ? 'Your automations keep running. Use the tray icon to open or quit.' : 'It is in the tray. Use the tray icon to open or quit.' }).show();
      }
      return;
    }
    if (cfg.mode === 'local') {
      // No tray to keep it in: closing the window would stop the automations, so ask first.
      e.preventDefault();
      void requestQuit();
    }
  });
  w.on('closed', () => {
    win = null;
  });
  // A page can never replace the window with something that is not AgentHive.
  w.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3 || url.startsWith('file:')) return; // -3 is "cancelled", which a redirect causes
    note(`could not load ${url}: ${desc} (${code})`);
    if (store.load().mode === 'cloud') showView('offline', desc);
  });
  return w;
}

function showWindow() {
  if (!win || win.isDestroyed()) win = createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function openServerPage() {
  if (!serverOrigin) return;
  view = 'app';
  showWindow();
  void win!.loadURL(serverOrigin);
  refreshTray();
}

/* ------------------------------------------------------------------ hardening for every page the app ever opens */

function hardenContents() {
  app.on('web-contents-created', (_e, wc) => {
    wc.on('will-attach-webview', (e) => e.preventDefault());
    const guard = (e: Electron.Event, url: string) => {
      if (url.startsWith('file:') && url.split('#')[0]!.split('?')[0] === pathToFileURL(pageFile).href) return; // the app's own page
      const d = navigationPolicy(url, serverOrigin);
      if (d === 'allow') return;
      e.preventDefault();
      if (d === 'external') openExternally(url);
    };
    wc.on('will-navigate', guard);
    wc.on('will-redirect', guard);
    wc.setWindowOpenHandler(({ url }) => {
      const d = navigationPolicy(url, serverOrigin);
      if (d === 'allow' && new URL(url).origin === serverOrigin) setImmediate(() => void win?.loadURL(url));
      else if (d !== 'deny') openExternally(url);
      return { action: 'deny' };
    });
  });
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, cb, details) => cb(permissionAllowed(permission, details.requestingUrl, serverOrigin)));
  ses.setPermissionCheckHandler((_wc, permission, origin) => permissionAllowed(permission, origin, serverOrigin));
  ses.setDevicePermissionHandler(() => false);
}
function openExternally(url: string) {
  const safe = safeExternalUrl(url);
  if (safe) void shell.openExternal(safe);
  else note(`refused to open ${url.slice(0, 80)}`);
}

/* ------------------------------------------------------------------ cloud mode */

async function startCloud(origin: string) {
  await stopLocal();
  serverOrigin = origin;
  note(`cloud mode: ${origin}`);
  openServerPage();
}

/* ------------------------------------------------------------------ this-computer mode */

const cipher: Cipher = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (s) => safeStorage.encryptString(s),
  decrypt: (b) => safeStorage.decryptString(b),
};

async function startLocal() {
  const cfg = store.load();
  const entry = resolveServerEntry({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, devRoot: path.resolve(__dirname, '..', '..') });
  showWindow();
  if (!entry) {
    showView('failed', 'The AgentHive program files are missing from this installation. Install the app again.');
    return;
  }
  let secret: string;
  try {
    const s = loadOrCreateAppSecret(userData, cipher);
    secret = s.secret;
    protection = s.protection;
    if (s.created) note(`created the key for stored tokens (${s.protection})`);
  } catch (e) {
    if (!(e instanceof SecretUnreadable)) throw e;
    const r = await dialog.showMessageBox({
      type: 'warning',
      title: 'AgentHive cannot unlock its saved key',
      message: 'The key that protects your saved app connections could not be unlocked.',
      detail: 'This can happen after restoring this computer from a backup or changing its sign-in. Your data is untouched. If you start fresh, your accounts and customers stay, but the apps you connected (Instagram, Google and so on) must be connected again. The old key file is kept.',
      buttons: ['Quit', 'Start fresh'],
      defaultId: 0,
      cancelId: 0,
    });
    if (r.response === 0) return void app.quit();
    setAsideAppSecret(userData);
    return startLocal();
  }
  await stopLocal();
  localPort = await choosePort(cfg.localPort);
  if (localPort !== cfg.localPort) store.update({ localPort });
  const origin = `http://127.0.0.1:${localPort}`;
  const env = buildServerEnv(process.env, { port: localPort, dataDir, secret });
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const launch = (): ChildHandle => {
    const c = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, cwd: path.dirname(entry) });
    const split = lineSplitter((l) => serverLog.write(l));
    return {
      kill: (sig) => void c.kill(sig),
      onExit: (cb) => c.on('exit', (code, sig) => (split.flush(), cb(code, sig))),
      onOutput: (cb) => {
        const on = (d: Buffer) => (split.push(String(d)), cb(String(d)));
        c.stdout?.on('data', on);
        c.stderr?.on('data', on);
      },
    };
  };
  const s = new Supervisor({ launch, probe: async () => (await probeServer(origin, 2500)).ok, log: (l) => note(l) });
  let firstRun = true;
  s.on('state', (st: string) => {
    if (st === 'starting' && firstRun) showView('starting');
    if (st === 'running') {
      if (firstRun || view !== 'app') {
        serverOrigin = origin;
        openServerPage();
      } else win?.webContents.reload();
      firstRun = false;
    }
    pushState();
  });
  s.on('crash', (c: { restarts: number }) => {
    if (firstRun && c.restarts >= 3) showView('failed', 'AgentHive on this computer would not start. The log has the details.');
    else if (!firstRun && Notification.isSupported() && c.restarts <= 3) new Notification({ title: 'AgentHive restarted', body: 'The AgentHive program on this computer stopped unexpectedly and was started again.' }).show();
  });
  sup = s;
  serverOrigin = origin;
  if (cfg.keepAwake) blocker = powerSaveBlocker.start('prevent-app-suspension');
  note(`local mode: ${origin}, data in ${dataDir}`);
  s.start();
}

async function stopLocal() {
  if (blocker !== null) {
    powerSaveBlocker.stop(blocker);
    blocker = null;
  }
  const s = sup;
  sup = null;
  if (s) await s.stop();
}

async function begin(mode: Mode | null) {
  const c = store.load();
  if (mode === 'cloud' && c.cloudUrl) return startCloud(c.cloudUrl);
  if (mode === 'local') return startLocal();
  showWindow();
  showView('setup');
}

/* ------------------------------------------------------------------ quitting */

async function requestQuit() {
  if (store.load().mode === 'local') {
    const r = await dialog.showMessageBox({
      type: 'question',
      title: 'Quit AgentHive?',
      message: 'Quitting stops your AI employees and automations on this computer.',
      detail: 'They run only while AgentHive is open. Closing the window keeps them running in the tray.',
      buttons: ['Quit and stop them', 'Keep running'],
      defaultId: 1,
      cancelId: 1,
    });
    if (r.response !== 0) return;
  }
  app.quit();
}
app.on('before-quit', (e) => {
  if (quitting) return;
  quitting = true;
  if (sup) {
    e.preventDefault();
    const timeout = new Promise<void>((r) => setTimeout(r, 12_000));
    void Promise.race([stopLocal(), timeout]).finally(() => app.quit());
  }
});

/* ------------------------------------------------------------------ tray and menu */

function setLaunchAtLogin(on: boolean) {
  store.update({ launchAtLogin: on });
  try {
    if (process.platform === 'linux') {
      const f = path.join(os.homedir(), '.config', 'autostart', 'agenthive.desktop');
      if (on) {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, linuxAutostartEntry(process.env.APPIMAGE || process.execPath, ['--hidden']));
      } else fs.rmSync(f, { force: true });
    } else app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] });
  } catch (e) {
    note(`could not change start at login: ${(e as Error).message}`);
  }
}

function statusLine(c: DesktopConfig): string {
  if (c.mode === 'cloud') return `Connected to ${c.cloudUrl ? new URL(c.cloudUrl).host : 'the cloud'}`;
  if (c.mode === 'local') {
    if (!sup) return 'Stopped';
    return { starting: 'Starting on this computer…', running: 'Running on this computer', backoff: 'Restarting…', stopping: 'Stopping…', stopped: 'Stopped' }[sup.state];
  }
  return 'Not set up yet';
}
function refreshTray() {
  if (!tray) return;
  const c = store.load();
  const items: MenuItemConstructorOptions[] = [
    { label: statusLine(c), enabled: false },
    { type: 'separator' },
    { label: 'Open AgentHive', click: showWindow },
    { label: 'Open AgentHive in my browser', enabled: !!serverOrigin, click: () => openExternally(serverOrigin) },
  ];
  if (c.mode === 'local') {
    items.push({ type: 'separator' }, { label: 'Start at login', type: 'checkbox', checked: c.launchAtLogin, click: (m) => setLaunchAtLogin(m.checked) });
    items.push({
      label: 'Keep this computer awake',
      type: 'checkbox',
      checked: c.keepAwake,
      click: (m) => {
        store.update({ keepAwake: m.checked });
        if (m.checked && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
        if (!m.checked && blocker !== null) {
          powerSaveBlocker.stop(blocker);
          blocker = null;
        }
      },
    });
  }
  items.push({ label: 'Closing the window keeps AgentHive running', type: 'checkbox', checked: c.closeToTray, click: (m) => store.update({ closeToTray: m.checked }) });
  items.push({ type: 'separator' }, { label: c.mode === 'local' ? 'Use a cloud server instead…' : 'Run on this computer instead…', click: () => { showWindow(); showView('setup'); } });
  items.push({ label: 'Open the log folder', click: () => void shell.openPath(logsDir) });
  if (c.mode === 'local') items.push({ label: 'Open the data folder', click: () => void shell.openPath(dataDir) });
  items.push({ type: 'separator' }, { label: 'Quit AgentHive', click: () => void requestQuit() });
  tray.setContextMenu(Menu.buildFromTemplate(items));
  tray.setToolTip(`AgentHive — ${statusLine(c)}`);
}
function createTray() {
  try {
    const img = nativeImage.createFromPath(path.join(iconDir, process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'));
    if (process.platform === 'darwin') img.setTemplateImage(true);
    tray = new Tray(img);
    tray.on('click', showWindow);
    trayWorks = true;
    refreshTray();
  } catch (e) {
    trayWorks = false;
    note(`no tray on this system: ${(e as Error).message}`);
  }
}
function buildMenu() {
  const edit: MenuItemConstructorOptions = { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] };
  const viewMenu: MenuItemConstructorOptions = { label: 'View', submenu: [{ role: 'reload' }, { role: 'forceReload' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }, ...(app.isPackaged ? [] : [{ type: 'separator' as const }, { role: 'toggleDevTools' as const }])] };
  const file: MenuItemConstructorOptions = { label: 'File', submenu: [{ label: 'Open AgentHive in my browser', click: () => serverOrigin && openExternally(serverOrigin) }, { type: 'separator' }, { label: 'Quit AgentHive', accelerator: process.platform === 'darwin' ? 'Cmd+Q' : 'Ctrl+Q', click: () => void requestQuit() }] };
  const help: MenuItemConstructorOptions = { label: 'Help', submenu: [{ label: 'Open the log folder', click: () => void shell.openPath(logsDir) }] };
  Menu.setApplicationMenu(Menu.buildFromTemplate(process.platform === 'darwin' ? [{ role: 'appMenu' }, file, edit, viewMenu, { role: 'windowMenu' }, help] : [file, edit, viewMenu, help]));
}

/* ------------------------------------------------------------------ messages from the setup page */

function trusted(e: IpcMainInvokeEvent): boolean {
  const ok = isTrustedSender(e.senderFrame?.url, pageFile);
  if (!ok) note(`ignored a message from ${String(e.senderFrame?.url).slice(0, 80)}`);
  return ok;
}
function wireIpc() {
  ipcMain.handle(CHANNELS.state, (e) => (trusted(e) ? stateForPage() : null));
  ipcMain.handle(CHANNELS.useCloud, async (e, payload: unknown) => {
    if (!trusted(e)) return { ok: false, reason: 'Not allowed.' };
    const p = parseUseCloud(payload);
    if (!p) return { ok: false, reason: 'Type the address of your AgentHive server.' };
    const u = parseServerUrl(p.url);
    if (!u.ok) return u;
    const probe = await probeServer(u.origin);
    if (!probe.ok) return probe;
    store.update({ mode: 'cloud', cloudUrl: u.origin });
    void startCloud(u.origin);
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.useLocal, async (e) => {
    if (!trusted(e)) return { ok: false };
    store.update({ mode: 'local' });
    void startLocal();
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.retry, async (e) => {
    if (!trusted(e)) return;
    const m = store.load().mode;
    if (m === 'local') await startLocal();
    else if (m === 'cloud') await begin('cloud');
    else showView('setup');
  });
  ipcMain.handle(CHANNELS.changeMode, (e) => {
    if (trusted(e)) showView('setup');
  });
  ipcMain.handle(CHANNELS.openLog, (e) => {
    if (trusted(e)) void shell.openPath(logsDir);
  });
}

/* ------------------------------------------------------------------ start */

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  if (process.platform === 'win32') app.setAppUserModelId('com.agenthive.desktop');
  void app.whenReady().then(async () => {
    // Most Linux desktops have no tray unless an extension adds one, so a hidden window could not be found again. Closing the window
    // asks instead of hiding it there; the person can turn the tray behaviour on from the tray menu.
    if (process.platform === 'linux' && !fs.existsSync(path.join(userData, 'config.json'))) store.update({ closeToTray: false });
    hardenContents();
    wireIpc();
    buildMenu();
    createTray();
    const cfg = store.load();
    if (!startHidden || !cfg.mode) showWindow();
    else win = createWindow();
    await begin(cfg.mode);
  });
  app.on('activate', () => showWindow()); // macOS: clicking the dock icon
  app.on('window-all-closed', () => {
    /* the app stays alive in the tray; quitting is explicit */
  });
}
