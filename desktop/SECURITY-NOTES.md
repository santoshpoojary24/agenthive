# Desktop app: security notes

## What the app enforces

* **The website gets no power over your computer.** The window runs with `contextIsolation`, no Node integration, a sandbox, no `<webview>`, and developer tools only in development builds. The AgentHive website sees one flag (`agenthiveDesktop.isDesktop`) and nothing else. The app's own setup page has a few buttons; a message from any other page is ignored (the sender's address is checked against the app's own file).
* **The window cannot be led away.** It stays on your AgentHive server and on a short list of app sign-in sites (Google, GitHub, Slack, Instagram, Facebook, Notion, X, Microsoft). Every other link opens in your normal browser. `file:`, `javascript:`, `data:` and similar addresses are refused, and new windows are never created. Link-opening hands only web and mail links to the system.
* **Permissions.** Only your own AgentHive server can use the microphone, notifications and clipboard-write. Location, camera, USB/HID and everything else are refused.
* **Server address rules.** `https://` only (plain `http://` only for this computer); no user name or password in the address; the address is checked to answer like AgentHive before it is saved.
* **The local server is private to this computer.** It listens on `127.0.0.1` only, is started with a short list of environment variables (a stray API key in your shell never reaches it), and stores its data in this app's folder with owner-only permissions.
* **Keys.** `APP_SECRET` (the key for stored tokens) is generated once, kept in the operating system's key store, and never regenerated silently: if it cannot be unlocked the app asks, and keeps the old file.
* **Logs** hide anything that looks like a key, token or password and are rotated (1 MB, 3 files).

## What it does not protect against

* **Other programs and users on the same computer.** In This-computer mode the server answers on `127.0.0.1`. The first account created becomes the owner of the installation, so on a **shared computer** (terminal server, shared login) another user could reach the port and create it first. Create your account straight after the first start, and do not use This-computer mode on shared machines.
* **Your own user account.** The server runs under Electron's own Node (`ELECTRON_RUN_AS_NODE`), so the "run as node" switch of the app is left on. Any program already running as you could use the app's executable as Node; it could equally run `node` or anything else as you.
* **Unsigned installers.** Until you sign them, the installers cannot prove who built them. Download them only from your own build.
* **No automatic updates.** Security fixes need a new install.
* **Sign-in pages inside the window.** Sign-in pages for the allowed sites run in the app window. Password managers in your browser do not work there, and Google refuses sign-in inside apps (use "Open AgentHive in my browser").
* **Not independently reviewed.** The rules above are tested, but this has not had a security audit.
