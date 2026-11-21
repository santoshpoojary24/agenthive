# AgentHive for desktop

A desktop app (Windows, macOS, Linux) for AgentHive. It is a thin shell around the AgentHive website, with two ways to run:

| | **Cloud** (recommended for always-on work) | **This computer** |
| --- | --- | --- |
| Where AgentHive runs | On a server you or your company set up | Inside the app, on this computer |
| Your data lives | On that server | In this app's folder on this computer |
| Automations when you **close the window** | Keep running | Keep running (the app stays in the tray) |
| Automations when you **quit the app**, shut down, or the computer **sleeps** | **Keep running** | **Stop** |
| Needs | The server's address | Nothing else |

So the answer to "even if the app is closed the work should not turn off" is: **in Cloud mode, always. In This-computer mode, only while the computer is on and awake and AgentHive is in the tray.** There is no way around that for something that runs on one computer. The app keeps the computer awake by default in this mode (you can turn that off in the tray menu) and can start at login.

## Why not Firebase or Supabase?

They were suggested for keeping work running when the app is closed. They do not fit this project:

* AgentHive already has its own server, database (SQLite), job queue and scheduler. Everything that has to keep running (schedules, triggers, webhooks from Instagram/WhatsApp/Telegram, the AI Engineer builds) is part of that server. Firebase or Supabase would be a second database to keep in step with it, and neither can run this server's code.
* The reliable way to get "never turns off" is to run the existing server somewhere that is always on (Cloud mode: any small VPS or container host) and let the desktop app be a window onto it. That needs no new service, no extra account, and no data copied to a third party.
* If you later want a hosted database, the data layer would have to be rewritten first. That is a separate project.

## Using it

1. Install the app (see "Building" below; there are no pre-built installers in this repository).
2. First run asks you to choose:
   * **Cloud**: type the address of your AgentHive server (for example `agents.yourcompany.com`). The app checks that it really is an AgentHive server before saving it. Only `https://` is accepted (plain `http://` only for this computer).
   * **This computer**: press the button. The first start can take up to a minute.
3. The tray icon shows the state and has: Open AgentHive, Open in my browser, Start at login, Keep this computer awake, "Closing the window keeps AgentHive running", switch mode, open the log folder, open the data folder, Quit.

### Closing, quitting, restarting

* Closing the window hides it to the tray (on Linux it asks first, because many Linux desktops have no tray; turn the tray behaviour on from the tray menu if yours has one).
* **Quit** in This-computer mode asks you first, because it stops your automations.
* If the AgentHive program on this computer crashes, the app starts it again by itself (waiting 1 s, 2 s, 5 s, 10 s, 30 s, 60 s if it keeps crashing straight away), and restarts it if it stays up but stops answering.

### Connecting apps that sign in on another website

Instagram, Slack, GitHub and similar sign-in pages open inside the app window and come back. **Google blocks sign-in inside apps like this one**, so "Sign in with Google" and "Connect YouTube / Gmail / Calendar" may show a "this browser or app may not be secure" page. If that happens, use **Open AgentHive in my browser** from the tray, sign in there, and connect the app in your normal browser. In This-computer mode the address is `http://127.0.0.1:38417`. The connection is stored by AgentHive, so it then works in the app too. (This has not been tried against Google's real sign-in.)

## Where things are stored

| | Windows | macOS | Linux |
| --- | --- | --- | --- |
| App folder | `%APPDATA%\AgentHive` | `~/Library/Application Support/AgentHive` | `~/.config/AgentHive` |

Inside it: `config.json` (your choice and window position), `data/` (the database, This-computer mode), `app-secret.enc` (the key that locks stored tokens), `logs/` (rotated, keys and tokens hidden).

**Backups and moving computers.** The key in `app-secret.enc` is protected by your operating system's key store (Keychain, Credential Manager, or the desktop keyring) and can only be unlocked on this computer by your user. If you restore `data/` onto another computer, AgentHive offers to "Start fresh": your accounts and customers stay, but the apps you connected (Instagram, Google and so on) must be connected again. The old key file is kept, never deleted. On a Linux machine with no key store, the key is a plain file readable only by you; the app says so in its log.

## Building

You need Node 22.13 or newer. Installers must be built **on the operating system they are for**.

```bash
# 1. In the project folder: build the server and the website
npm install && npm run build

# 2. In this folder
cd desktop
npm install
npm test                # 35 tests
npm run stage           # copies the server and the packages it needs into resources/server
npm run dist            # builds the installer for the OS you are on, into release/
```

`npm run pack` builds only an unpacked folder (quick check). `npm start` runs the app from the project folder for development (after `npm run build` here).

A real-window check on a virtual screen: `npm run smoke` (Linux, needs `xvfb`). Set `SMOKE_PACKAGED=release/linux-unpacked/agenthive-desktop` to test the packaged app.

`.github/workflows/desktop.yml` builds for Windows, macOS and Linux on GitHub and attaches the installers to the run.

## What has and has not been tested

* Tested: the logic (addresses, navigation and permission rules, settings, key storage, crash recovery with a fake clock, log rotation) with 35 tests; the **real server** kept alive by the supervisor, killed, restarted, with its data intact; and the **real Electron app on Linux** (both from the project folder and as a packed app) on a virtual screen: first-run choice, refusing an unsafe address, starting the server under Electron's own Node, the security rules inside the real window, repairing a killed server, closing, quitting, and starting again with the same data.
* **Not** tested: Windows and macOS (the code has no OS-specific paths beyond start-at-login and the tray icon, but nobody has run it there), the installers themselves (NSIS, dmg, deb, AppImage: only the unpacked Linux app was built), a visible tray icon (the virtual screen has none), start at login, and Google/Instagram sign-in inside the window.
* Installers are **not signed**. Windows SmartScreen and macOS Gatekeeper will warn the first time; signing needs your own certificates. There is **no automatic update**: install the new version over the old one (your data is kept).

See `SECURITY-NOTES.md` for what the app protects and what it does not.
