# AgentHive

AI employees for a small business. Each agent has a job, connects to your real apps (Instagram, WhatsApp, Telegram, Gmail, Google Sheets/Calendar/Drive, Slack, GitHub, Notion, Shopify, Razorpay), works from your own knowledge base, and answers customers by itself. It stops and asks a person when it should. Automations run like n8n: build steps on a canvas, and they start by themselves when a message, schedule, webhook or app event arrives.

**The headline flow, working end to end:** a customer DMs your Instagram account → AgentHive receives it (Meta's signed webhook, or its own check every few seconds, no webhook needed) → the message lands in the Inbox → the *Instagram auto-reply* automation fires → the agent reads your knowledge base and the conversation, writes a reply → it is sent through the Instagram API → the thread shows the reply, or hands over to you when the agent is unsure.

**Not sure what to automate? Ask the Assistant.** Open **Assistant** (or use the box on Home) and describe what you want in plain words. It looks at your connected apps and AI employees, builds the automation, checks it, and hands you a draft to review. Nothing runs until you press *Turn on*. See [the guide](docs/CONNECT.md#the-assistant).

**Everything it can do day to day**, in plain words and with where to find each one: learning from corrections, a knowledge-gap report, a practice arena, one profile per customer, sales follow-ups, booking, outbound calls from automations, warm handoff to a person, approving from your phone, call summaries to WhatsApp or email, copilot mode, priority routing, industry starter packs and an agency view for running several businesses. See [`docs/FEATURES.md`](docs/FEATURES.md).

**Build software with the AI Engineer.** Describe an app in the **AI Engineer** chat (or inside VS Code with the AgentHive extension) and a team of five roles (Analyst, Architect, Developer, Tester, Reviewer) works on it in the open. If it does not know enough it asks you questions first. It writes the files and shows its decisions as it goes; it never runs the code. See [`docs/FEATURES.md`](docs/FEATURES.md#building-and-automating) and [`docs/ENGINEER_API.md`](docs/ENGINEER_API.md).

**Desktop app.** `desktop/` packages AgentHive as a desktop program. Connected to your hosted server, automations keep running when the app is closed or the computer is off; in *This computer* mode a private copy runs in the tray. It has its own server and database, no Firebase or Supabase; see [`desktop/README.md`](desktop/README.md) for why and for what has and has not been tested.

**Free voice.** `voice-gateway/` is a small SIP gateway you run yourself so any SIP phone app, FreeSWITCH or Asterisk can call an AI employee with no phone company involved. See [`docs/VOICE_SELF_HOSTED.md`](docs/VOICE_SELF_HOSTED.md) for what is and is not free.

**Security:** two-step sign-in, per-device sign-out, strict browser protections, signed webhooks, an automatic server safety check and a hardened Docker setup, with an honest list of what is *not* covered, in [`docs/SECURITY.md`](docs/SECURITY.md). Read its first section before you put real customers on it.

**Connecting apps:** every app has step-by-step instructions in its Connect window and a *Test the connection* checklist afterwards. The full guide, including the Instagram private-account question and what to do when Meta blocks a new developer account, is in [`docs/CONNECT.md`](docs/CONNECT.md).

## Quick start

Requires Node 22.13 or newer.

```bash
npm ci
npm run dev          # API + data on http://localhost:3000
# for the complete app (including Google sign-in callbacks), use:
npm run build && npm start
```

Open http://localhost:3000, create an account (the first account becomes the server administrator), and follow the welcome screen. Use the same `localhost` hostname throughout Google sign-in; mixing `localhost` and `127.0.0.1` prevents the OAuth state cookie from being sent. In development a secret key is generated into `data/.app-secret`. Add your Gemini key in **Settings → AI** (or `GEMINI_API_KEY`). Both key formats work: the newer `AQ.…` keys and the older `AIza…` keys.

To try workspace AI credits, add Razorpay **test-mode** keys (`rzp_test_…`) as `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` in `.env`. Workspace admins can top up from **Credits** in the dashboard bar: pick a quick amount or type one, see what it covers, pay in Razorpay's secure window, and get a receipt. A payment is only credited after the server has checked it with Razorpay, and one that could not be confirmed yet can be retried with **Check again** without paying twice. paid AI-provider usage is deducted in INR using `AI_CREDIT_INR_PER_USD` (default ₹90 per US dollar). Usage debits use provider-reported cost when available and otherwise estimate from model token pricing. Gemini remains available at zero balance when a Gemini API key is configured. Live Razorpay keys are intentionally rejected for this test-only checkout.

## Deploy

### Docker (recommended)

```bash
cp .env.example .env          # set APP_SECRET, APP_URL, GEMINI_API_KEY
docker compose up -d --build
```

The container listens on `127.0.0.1:3000`; put an HTTPS reverse proxy in front of it. Caddy is the shortest route:

```
agents.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Keep `TRUST_PROXY=true` and set `APP_URL` to the public https address. Instagram, Google and Slack all require https callbacks, and `APP_URL` is what AgentHive tells them to use.

### Without Docker

```bash
npm ci && npm run build
NODE_ENV=production APP_SECRET="$(openssl rand -base64 48)" APP_URL=https://agents.example.com TRUST_PROXY=true node dist/server/index.js
```

Run it under systemd or similar so it restarts. `GET /healthz` is liveness, `GET /readyz` checks the database. On SIGTERM the server stops accepting work, lets running steps finish, and closes the database cleanly.

### Things to know about running it

- **Database storage.** By default, data lives in a single SQLite file (`DATA_DIR`, default `./data`, `/data` in Docker). For a hosted Render deployment, set `SUPABASE_DB_URL`, `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to use Supabase Postgres and private Supabase Storage instead. See [`docs/SUPABASE.md`](docs/SUPABASE.md) for setup and importing existing SQLite data. The desktop app and local development continue to use SQLite unless configured otherwise.
- **Render's free plan sleeps after 15 quiet minutes.** On Render the app keeps itself awake by requesting its own `/healthz` page every 10 minutes (`KEEP_AWAKE=0` switches it off). It cannot wake a service that is already asleep, so also point a free uptime checker at `/healthz` every 5 minutes. The 750 free hours per month are shared by all free services in your workspace. Details and how to read the `slow request` log lines: [`docs/SPEED.md`](docs/SPEED.md).
- **One instance.** Run one AgentHive server instance: its job queue and scheduler run inside the server process. A single small server comfortably handles a small business; it is not built for horizontal scaling.
- **Back up** `agenthive.db` *and* `APP_SECRET`. Stored app logins are encrypted with `APP_SECRET` and are unreadable without it.
  ```bash
  npm run backup                       # development
  docker compose exec agenthive node dist/server/backup.js   # production: consistent snapshot into /data/backups
  ```
  Those commands apply to SQLite deployments. For Supabase, use its database backup/export facilities and keep `APP_SECRET` backed up too.
- **Close sign-up** with `ALLOW_SIGNUP=false` once your team has accounts. Invite people from **Settings → People**.
- **Forgot your password?** On the sign-in page choose **Forgot password?**, enter your email, then type the 6-digit code that arrives (it works for 10 minutes and once) with a new password. Every device is signed out, and two-step sign-in, if you use it, is still required. This needs the Brevo email setup in [`docs/BREVO_AUTH_OTP.md`](docs/BREVO_AUTH_OTP.md).
- **Someone locked out and email is not set up, or lost their authenticator?** From the server: `npm run account -- reset-2fa them@example.com` (lost phone and recovery codes) or `npm run account -- reset-password them@example.com` (prints a temporary password). In Docker: `docker compose exec agenthive node dist/server/account.js reset-2fa them@example.com`.
- **After setup, open Settings → Server → Server safety check.** It lists anything unsafe about this installation, in plain words, with the fix.
- Upgrades: pull, rebuild, restart. Database migrations run automatically on start.

## Connect Instagram so the AI replies to customers

You need an Instagram **professional** account (Business or Creator, free to switch to) and a free Meta developer app. Instagram only allows replies within 24 hours of the customer's last message; AgentHive tells you when a conversation is outside that window instead of failing silently.

> **Private or personal account?** Instagram's official API only works with professional accounts, and professional accounts are public. A personal account, private or not, cannot be connected, and AgentHive deliberately does not ask for your Instagram password (that breaks Instagram's rules and gets accounts banned). Switch the business account to professional, or make a second professional account for the business and keep your personal profile private. Details and alternatives are in [`docs/CONNECT.md`](docs/CONNECT.md#can-i-connect-a-private-instagram-account).

### A. Paste a token (the easy way: no webhook, no public address)

1. In the [Meta developer dashboard](https://developers.facebook.com/apps/), create an app (type *Business*), add the **Instagram** product, and choose *API setup with Instagram login*.
2. Under *Generate access tokens*, add your Instagram account and click **Generate token**. The token starts with `IGAA`.
3. In AgentHive open **Apps → Instagram → Connect** and paste the token. AgentHive finds your account by itself.
4. Press **Test the connection** (every line should have a tick), then **Turn on automatic replies**.
5. Send your account a DM from another Instagram profile to test.

That is the whole setup. AgentHive checks for new messages every few seconds (faster while a conversation is active), so it works from a laptop with no tunnel and no app secret. If Meta blocks your developer registration ("You can't make this change at the moment"), that is a temporary flag on the Facebook account: stop retrying, use your usual device and network, and try again after a day or two. See the guide for the full list of things to try.

> While your Meta app is in *development* mode, Instagram only delivers messages from accounts that have a role on the app (admins, developers, testers). Switch the app to *Live* (which needs Meta's app review for the messaging permissions) to serve the public.

### B. Optional: instant delivery with a webhook

Needs a public https address (`APP_URL`). In the Meta dashboard under *Configure webhooks*: callback URL `https://your-domain/webhooks/instagram`, the verify token from **Settings → Server**, and subscribe to `messages`, `messaging_postbacks`, `comments`. Paste the **Instagram app secret** into the connect form's *More options* so AgentHive can verify that calls are really from Meta (unsigned calls are ignored). When webhooks work, polling steps aside by itself.

### C. Optional: one-click Connect

Set `META_APP_ID` and `META_APP_SECRET` in the server environment, then register `https://your-domain/api/oauth/callback/meta` under *Business login settings → OAuth redirect URIs*. The **Connect** button on the Apps page opens Instagram's own login and authorise screen. This is optional; pasting an access token works without one-click setup. Serving accounts outside your Meta app's roles requires Meta's app review.

## Build with AI, from any page

The **Build with AI** button (bottom-right of every page, or press **Ctrl+J**) opens a small chat with the Assistant. Describe what you want ("reply to my Instagram messages from our price list and hand angry customers to me") and it builds a checked **draft** automation in seconds. The same conversation continues on the full **Assistant** page. Nothing it builds runs until you turn it on.

## Voice: AI employees that answer calls

Open **Team → an AI employee → Voice**. Turn on **Answer calls**, choose a voice, language, opening line and longest call length, then press **Start a call** to talk to them from your browser (this needs only your Gemini key and a microphone). Every call is listed in **Calls** with a live transcript, a summary and any message the caller left; calls that could not be answered (for example when the budget is used up) appear there as *Missed*.

| Where the call comes from | What you connect | Status |
|---|---|---|
| This website (Talk button) | nothing | works with just a Gemini key |
| A normal phone call | **Apps → Phone calls (Twilio)**: Account SID, Auth Token, number. AgentHive points the number's webhook to itself. | needs a public https `APP_URL` |
| A WhatsApp call | **Apps → WhatsApp / other voice line** (Telnyx TeXML). You paste the address AgentHive shows into a Telnyx TeXML application. | needs a public https `APP_URL`; **not verified against a live WhatsApp call** |
| A SIP phone app, FreeSWITCH or Asterisk | **Apps → WhatsApp / other voice line** with format `sip`, then run the free gateway (`voice-gateway/`; the Voice tab shows the commands) | no calling account needed; **tested only against a simulated SIP phone**, see [`docs/VOICE_SELF_HOSTED.md`](docs/VOICE_SELF_HOSTED.md) |
| An Instagram call | | **not possible**: Instagram has no calling API for businesses or apps |

Chat, the Assistant and the manager use three thinking levels (Settings → AI): *Smartest* = `gemini-4-argon` (paid Google plans only), *Balanced* = `gemini-3.8-flash`, *Fastest* = `gemini-3.5-flash-lite`; set `GEMINI_MODEL_SMART/BALANCED/ECONOMY` when Google renames them. If a model is out of quota, overloaded or not available to your key, AgentHive tries `GEMINI_FALLBACK_MODELS` next and **Settings → AI → Test my key** shows which ones your key can use.

The voice runs on the Gemini Live API (`GEMINI_LIVE_MODEL`, default `gemini-3.8-live`; `GEMINI_LIVE_URL` if Google changes the address). Phone calls cost Twilio's per-minute rate plus Gemini usage on your key, and count against the workspace AI budget; a call stops when the budget is used up. Calls through your own SIP gateway have no calling-company charge, but a real phone number or minutes to ordinary phones are never free. Step by step guides: [`docs/CONNECT.md`](docs/CONNECT.md#voice-calls).

## If WhatsApp or Instagram messages do not appear in the Inbox

The **Inbox** shows a status chip for every connected channel (*receiving*, *ready* or *needs attention*) and explains what is wrong in words. **Apps → the app → Test the connection** lists every step of the delivery path:

- **WhatsApp**: add the **WhatsApp Business Account ID** and the **Meta app secret** when you connect (under *More options*). With the account ID, AgentHive subscribes your number so Meta sends messages here; without it messages usually never arrive. The webhook needs a public https `APP_URL`, the callback `https://your-domain/webhooks/whatsapp` and the verify token from **Settings → Server**, subscribed to `messages`. Photos, voice notes, documents and locations show up as readable lines.
- **Instagram**: pasting a token is enough (AgentHive polls). With a webhook, subscribe to `messages` and add the app secret.
- **Telegram** worked all along because it needs no webhook on a laptop; WhatsApp and Instagram webhooks require a public https address, and the chips say so when they cannot be reached.

## Other apps

Every app can be connected by pasting a token or key (steps for each are in the Connect window and in [`docs/CONNECT.md`](docs/CONNECT.md)), and several have a one-click **Connect with Google / Slack / GitHub / Notion** button once the platform keys are set (Settings → Server shows the exact redirect URL for each).

| App | One-click | Paste | Lets agents |
|---|---|---|---|
| Instagram | yes (Meta app) | access token | read and reply to DMs and comments, publish, read insights |
| WhatsApp Business | | phone number ID + token (+ business account ID) | reply to messages, send templates |
| Telegram | | bot token from @BotFather (the quickest app to try: no review, works on a laptop) | chat with customers, send photos |
| Phone calls (Twilio) | | account SID + auth token + number | answer and place voice calls |
| WhatsApp / other voice line | | a name; paste the webhook address into Telnyx, or choose `sip` and run the free gateway | answer WhatsApp calls, or calls from SIP phones |
| Gmail / Google Sheets / Calendar / Drive | yes | | read and send mail, read and append rows, manage events, find files |
| Slack | yes | bot token | post and read messages |
| GitHub | yes | personal token | issues, pull requests, comments |
| Notion | yes | integration token | search, read and write pages and databases |
| Shopify | | store domain + admin token | look up orders and products |
| Razorpay | | key id + secret | create and check payment links |

**What an agent may use.** An agent can only use apps it has been given access to (agent page → *Apps and freedom*). Each app can be *read only*, or allow specific actions. For each agent you choose whether it acts freely or asks a person first; anything that sends, spends or changes something can be set to wait in **Approvals**. Replying to a customer on the channel they wrote in does not need a separate grant.

## How the pieces fit

```
Meta / Telegram ─signed webhook or polling─▶ inbox ─▶ app-event trigger ─┐
Schedule · /hooks/<token> · manual · another automation ──────────────────┤
                                                                           ▼
                                           automation engine (graph, runs, steps, waits, retries)
                                                                           ▼
          agent step (Gemini tool-calling, knowledge search, app actions under access rules)
                                                                           ▼
                           reply · escalate to a human · approval · app action · audit log
```

- `server/` Express API, SQLite (WAL, FTS5) or Supabase Postgres with Supabase Storage, job queue and scheduler in the same process. `server/connectors/` one file per app (token check, polling, connection checklist). `server/services/automations/` the engine and templates. `server/services/assistant/` the Assistant (prompt, tools, validation).
- `web/` React single-page app, built into `dist/web` and served by the same process.
- `shared/` types used on both sides. `test/` unit and integration tests. `e2e/` real-browser run.

### Security in brief

Sign-in has a password policy, lockouts and optional two-step sign-in (authenticator app plus single-use recovery codes), and every signed-in device can be seen and signed out. Sessions are hashed, cookies are `HttpOnly`, `SameSite` and (on https) `Secure`; cross-site requests are refused and the content security policy forbids inline scripts. Credentials are encrypted at rest (AES-256-GCM). Meta, Telegram and Twilio messages are signature-checked per account; outbound web requests cannot reach private networks. Every workspace is separate, roles are viewer < member < admin < owner, and sensitive actions go to an audit log. Customer text is treated as data, never as instructions, and work that began with a stranger's words cannot send email or post anywhere without a person's OK. The Docker setup is non-root and read-only. A separate reviewer attacked the code; what it found is fixed and tested. **No software is unhackable**: [`docs/SECURITY.md`](docs/SECURITY.md) lists what is covered, what is not, and what you must do yourself.

## Testing

```bash
npm run typecheck
npm test              # 637 unit and integration tests against a real server, scripted AI and faked Instagram, WhatsApp, Google, Twilio, Gemini Live and a simulated SIP phone
npm run build && npm run test:e2e   # drives the built site in Chromium; screenshots go to e2e/shots/
npm --prefix vscode-extension test   # the VS Code extension (31 tests, against a simulated editor and the real server)
npm --prefix desktop test            # the desktop app's rules and server supervisor (35 tests); `npm --prefix desktop run smoke` starts the real Electron app
```

The e2e run (78 steps) signs up, reads the Instagram connect guide, connects Instagram, runs *Test the connection*, delivers a *signed* Meta webhook, and checks the AI reply shows up in the Inbox; then covers a human takeover, approvals, building and running an automation, a webhook-triggered run, the Assistant (ask from Home → draft built and checked → practice run → open on the canvas → turn on; explain a failed run), the floating Build with AI chat, a voice call in the browser with a fake microphone, a Twilio phone line, a free SIP line and its gateway commands, missed calls, WhatsApp messages appearing in the Inbox, saving an `AQ.…` Gemini key, settings validation, inviting a teammate, the new features (corrections, knowledge gaps, practice, customer profiles, follow-ups, booking, outbound calls, handoff, call summaries, copilot, priority, starter packs, agency view, approve from a phone), the security screens (turning on two-step sign-in with a real authenticator code, signing in with a code and with a recovery code, signing out devices, the server safety check), the AI Engineer chat (questions, plan, files), connecting VS Code with a pairing code, the idea gallery, booking on your own website, the "Your company" bar and the currency button, the model pickers (every model listed, search, refresh, a provider that cannot be read) and Settings search, dark mode and phone-width layouts.

## Honest limits

- The Assistant is only as good as the AI model behind it. The tests use a scripted stand-in for Gemini to prove the plumbing: that what it builds is validated, saved as a draft, shown, run and fixable. They cannot prove how well Gemini phrases or chooses steps for every request. Review each draft before turning it on; that is what the draft step is for.
- Instagram's polling path uses Meta's Conversations API. The tests prove the requests, cursors, de-duplication and rate-limit back-off against a fake Meta; they cannot prove your account's permissions, so use *Test the connection* and then send one real DM.
- The automated tests use faked Instagram, Google and Gemini servers. They prove AgentHive sends and receives the right requests, signatures and tokens, but they cannot prove that *your* Meta app, Google project or Gemini key is configured correctly. Do one real DM after setup.
- A **Test run** follows your steps for real but does not send messages or change anything in your apps; it shows what would have happened. Use **Run now** or switch the automation on for the real thing.
- Knowledge uploads accept .txt, .md, .csv, .json and .html files, pasted text and web-page import. PDF and Word files are not supported yet; paste the text or export to Markdown.
- The Dockerfile could not be built where this was developed (no Docker daemon). Its runtime stage was reproduced by hand: production-only `npm ci`, the built `dist/`, `NODE_ENV=production`, the same health-check command, and sign-up over HTTP all worked. Run `docker compose up -d --build` once and check `docker compose ps` shows *healthy*.
- **Voice** is tested against simulations of Gemini Live, Twilio and Telnyx (real WebSocket protocol, audio conversion, tickets, signatures, tool calls, budgets) and in a real browser with a fake microphone. I could not place a real phone call or a real WhatsApp call, so treat your first one as a test and use **Test the connection**. WhatsApp calls go through Telnyx's WhatsApp Business Calling and are the least verified path. **Instagram calls cannot be answered by any app**, because Instagram offers no API for them. Phone-call audio quality depends on your network and Google's current Live model. The free SIP gateway is tested against a simulated SIP phone only (no real softphone, FreeSWITCH, Asterisk, carrier, NAT or packet loss); its limits are listed in [`docs/VOICE_SELF_HOSTED.md`](docs/VOICE_SELF_HOSTED.md).
- **Security.** There is no such thing as unhackable; see [`docs/SECURITY.md`](docs/SECURITY.md). Meta, Telegram, Twilio, Google and Gemini were simulated in tests, and no one has penetration-tested a live deployment. The desktop app and the VS Code extension are described in their own notes: the desktop app was run for real on Linux (project build and packed app) and not on Windows or macOS, its installers are unsigned, and the extension was tested against a simulated editor and the real server, not inside a real VS Code.
- **The AI Engineer** only writes code; it never runs or tests it, and how good the code is depends on the model. Read it and run its tests before you rely on it.
- **Outbound calls** need the recipient's consent, and phone rules differ by country (India's DND, the US TCPA). WhatsApp and Instagram only allow free-form business messages within 24 hours of the customer's last message, so follow-ups, reminders and WhatsApp call summaries can fail to deliver outside that window.
- **Approve from your phone** uses one-time links sent to your own Telegram and needs a public https `APP_URL`.
- **Starter packs** contain blanks you must fill in, never switch booking on by themselves, and cannot confirm things they have no calendar for (such as restaurant tables). **Agency mode** only re-skins the name and colour.
- One server instance is supported; its queue and scheduler run in-process. SQLite is the local default, and hosted Supabase setup is described above.
