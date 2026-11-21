// Runs before each page. The app's own setup page gets a small set of buttons; the AgentHive website gets only a flag saying it is
// inside the desktop app. Nothing else of Electron or Node is reachable from a page.
import { contextBridge, ipcRenderer } from 'electron';

const CH = { state: 'desktop:state', useCloud: 'desktop:use-cloud', useLocal: 'desktop:use-local', retry: 'desktop:retry', changeMode: 'desktop:change-mode', openLog: 'desktop:open-log', changed: 'desktop:state-changed' };

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('desktop', {
    platform: process.platform,
    getState: () => ipcRenderer.invoke(CH.state),
    useCloud: (url: string) => ipcRenderer.invoke(CH.useCloud, { url: String(url) }),
    useLocal: () => ipcRenderer.invoke(CH.useLocal),
    retry: () => ipcRenderer.invoke(CH.retry),
    changeMode: () => ipcRenderer.invoke(CH.changeMode),
    openLog: () => ipcRenderer.invoke(CH.openLog),
    onChange: (cb: (s: unknown) => void) => {
      const h = (_e: unknown, s: unknown) => cb(s);
      ipcRenderer.on(CH.changed, h);
      return () => ipcRenderer.removeListener(CH.changed, h);
    },
  });
} else {
  contextBridge.exposeInMainWorld('agenthiveDesktop', { isDesktop: true, platform: process.platform });
}
