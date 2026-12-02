# Security: what is protected, what is not, and what you must do

**No software can honestly be called unhackable, and AgentHive does not claim to be.** What it does is remove the common ways in, make the rest expensive and noisy, and tell you plainly where the remaining risk is. This page lists all of it so you can decide for yourself.

AgentHive is a website first. It can be installed on a phone or computer from the browser (a *progressive web app*), which is the same website. `desktop/` can also wrap it as a desktop program, and `vscode-extension/` and `voice-gateway/` connect an editor and SIP phones to it. The protections below are the website's; each of those three has its own section here or its own notes file, and none of them has been independently reviewed.

## Do these five things first (about 20 minutes)

1. **Serve it over https** and set `APP_URL` to the https address. Without it, passwords and chats cross the network in the clear, and the safe sign-in cookies stay off. Caddy, nginx or a Cloudflare Tunnel all work.
2. **Set a long random `APP_SECRET`** (`openssl rand -base64 48`) and back it up. It encrypts every saved password and token.
3. **Turn on two-step sign-in** for yourself, and above all for the server administrator: **Settings → Your account → Two-step sign-in**. Save the recovery codes somewhere that is not your phone.
4. **Close sign-up** with `ALLOW_SIGNUP=false` once your team has accounts. Invite everyone else.
5. **Open Settings → Server → Server safety check.** It reads your live settings and lists anything unsafe in plain words, each with the fix. Run it again after every change.

## What AgentHive does for you

**Signing in**
- Passwords are at least 10 characters, checked against commonly guessed passwords and against your own email and name. Length matters more than symbols, so a few random words are welcome. They are stored with scrypt, never in plain text.
- After five wrong passwords, sign-in pauses for one minute; further failures after each pause increase the delay to two, five, ten, twenty, thirty, then up to sixty minutes. Each address is also limited separately.
- **Two-step sign-in** with any authenticator app (Google Authenticator, Microsoft Authenticator, Authy, 1Password). Each code works once. There are ten single-use recovery codes, shown once and stored only as hashes. Turning it off, changing its codes or adding it needs your password (or, for Google-only accounts, a sign-in from the last 15 minutes) *and* a code. Turning it off signs your other devices out.
- **Sign in with Google** requires Google to confirm the email address. If someone had pre-registered your address with a password, Google proving you own it hands the account to you, and removes the old password, two-step setup and every signed-in device. This is shown in your security activity.
- Sessions are random tokens stored only as hashes, in cookies that scripts cannot read (`HttpOnly`), that other sites cannot send (`SameSite=Lax`), and that are locked to https (`Secure`, and the `__Host-` prefix) when `APP_URL` is https. A new sign-in replaces any old token. Changing or resetting your password signs out other devices. Sessions expire after 30 days of inactivity and 90 days in all.
- **Forgot password** emails a six-digit code (10 minutes, one use, five wrong tries and it is cancelled, a new one at most every 30 seconds and five an hour). The answer is the same for an address that has no account, so it cannot be used to find out who is a customer. A new password must pass the same policy as any other and is checked before the code is used up. Setting it signs out every device and lifts any sign-in lockout, but **two-step sign-in is not skipped**: a code from the inbox does not replace the authenticator app. Both the request and the reset appear in the person's recent activity.
- **Settings → Your account** shows every signed-in device with its own **Sign out**, a **Sign out of all other devices** button, and your recent security activity (sign-ins, wrong passwords, codes used, changes to protection).

**The website itself**
- Requests that come from another website are refused (an origin check on everything that changes data), which defeats cross-site request forgery.
- A strict content-security policy blocks scripts from anywhere except this site; there is no place in the app that inserts raw HTML. The site cannot be shown inside another page, cannot be reached by other origins' scripts, sends no referrer, and (on https) is pinned to https for two years (HSTS).
- API answers are marked `no-store`, so private data is not kept in shared caches. The installable app's service worker stores nothing.
- Every API route is rate-limited, and the expensive ones (anything that spends AI money) more tightly.

**Your data**
- Saved tokens, passwords and AI keys are encrypted at rest (AES-256-GCM), each bound to its own row so a copied value cannot be swapped into another row.
- Every workspace is separate. Someone who is not a member gets "not found", and every route that takes an id checks the workspace. Roles are viewer < member < admin < owner and are re-checked on every request. A teammate's private chat with an employee is not readable by others.
- The data folder is created private to the account running AgentHive (`0700`; the database `0600`).
- Sensitive actions are written to an audit log.

**Messages from outside**
- Instagram and WhatsApp messages must carry Meta's signature, checked per account: one account's secret can never vouch for another account's messages. Telegram uses a per-connection secret. Twilio calls are signature-checked. Automation webhook links are long random keys and can be given a shared secret.
- Fetching a web page or calling a URL from an automation refuses private and internal addresses (including the tricky IPv6 forms), re-checks the address when it connects so it cannot be tricked by DNS, and does not forward credentials across redirects.
- Approve-from-phone links are random, stored as hashes, single-use, expire in 24 hours, change nothing when merely opened, and re-check your role when used.
- Secret links (approve, webhook, invite, phone-line) are masked in the server's logs.

**Editors (VS Code) and other programs that act for you**
- An editor signs in with a pairing code, never with your password: it shows a code, you open the page on the website while signed in, check that the code matches and choose which workspace it may use. The editor then collects its own token. The pairing code expires in minutes and works once; the editor's secret device code and its token are stored only as hashes.
- The token belongs to **one workspace**, works for 90 days, and never carries more than member powers, even if you are the owner on the website. A fixed list of routes is all it can reach: the AI Engineer and read-only lists of workflows, runs and employees. It cannot read the inbox, customers or connected apps, change settings, or manage people. Anything it does with the AI Engineer counts against the workspace's AI budget.
- You can see every connected editor under **AI Engineer → Editors** and disconnect any of them at once. A token sent with the wrong workspace, or one that is not a real editor token, is refused with a 401 rather than falling back to a cookie.
- The AI Engineer only writes code. Nothing it produces is run by AgentHive, and the extension checks every file path again on your own machine before writing: nothing outside the folder you opened (including through symbolic links), nothing in `.git`, `node_modules` or key folders, and never `.env` or key files.

**The AI**
- Customer text is handled as data, never as instructions. Replies pass a safety check before sending, and the employee hands over to a person when unsure.
- Passwords, keys and tokens are scrubbed from what an AI employee writes and from what it passes to apps.
- Work that began with a stranger's words (a customer message, an incoming email, a webhook call) cannot send email, post in Slack or do any other outside action without a person's OK, unless you deliberately turned approvals off for that app. Replying in the customer's own chat is exempt, and cannot go to anyone but that customer.
- Each workspace has an AI spending budget with a kill switch.

**Running it**
- The Docker setup runs as an unprivileged user, with a read-only filesystem, no extra Linux capabilities, `no-new-privileges`, and limits on processes and memory. Program files are owned by root and cannot be rewritten by the app.
- Dependencies were audited (`npm audit`: no known vulnerabilities at the time of writing). Run `npm audit` and update regularly.

**The free voice gateway (`voice-gateway/`)**
- It answers calls that cost you money, so it is closed by default: only addresses you list in `SIP_ALLOW` (default: this computer) are answered, and everyone else is ignored without any reply, so it cannot be used to bounce traffic at someone else. It also limits calls at the same time and calls per minute from one address.
- **It has no SIP password and no encryption.** The allow-list is the only check, and SIP and RTP over UDP are readable on the network. Keep it on one machine, a private network or a VPN. Never allow `0.0.0.0/0` on a public server.
- Its line address contains a secret, is masked in logs, and is replaced by disconnecting and reconnecting the line. Each call gets a signed audio ticket from AgentHive that is valid for three minutes and opens one call; the usual limits (AI budget, call length, per-workspace calls in progress) still apply.
- The details, and what was not tested, are in [`VOICE_SELF_HOSTED.md`](VOICE_SELF_HOSTED.md).

**The desktop app (`desktop/`)**
- The window is isolated from your computer, stays on your server and a short list of sign-in sites, and the private copy on This-computer mode listens on `127.0.0.1` only. What it enforces and what it does not protect against (other users on a shared computer, unsigned installers, no automatic updates) are in [`../desktop/SECURITY-NOTES.md`](../desktop/SECURITY-NOTES.md).

## What it does not protect against (read this)

- **Your own mistakes and your own device.** A weak or reused password, a phone with malware, a recovery-code sheet left on your desk, or an authenticator you lose with no recovery codes. A forgotten password is reset by email (see above), so whoever controls a person's inbox controls the account: protect that mailbox, and turn on two-step sign-in, which a stolen inbox does not get around. If email is not set up, or the authenticator and recovery codes are lost, whoever runs the server can recover a locked-out person from the command line: `npm run account -- reset-2fa them@example.com` turns their two-step sign-in off and signs them out, and `npm run account -- reset-password them@example.com` gives them a temporary password (in Docker: `docker compose exec agenthive node dist/server/account.js reset-2fa them@example.com`). That works because shell access to the server already means full control of the data.
- **Things outside AgentHive's control.** The server's operating system, your hosting provider, your DNS, your reverse proxy, a stolen `APP_SECRET`, or a stolen backup. Keep the machine patched, the firewall tight, and the backups private.
- **Compromised accounts at Meta, Google, Slack, GitHub and the others.** AgentHive holds access tokens for them; if one of those accounts is taken over, tokens can be revoked there.
- **The AI being fooled.** Prompt injection is not solved anywhere. The rails above limit what a fooled employee can *do* (outside actions wait for you, replies stay in the chat, secrets are scrubbed), but it can still say something wrong to a customer inside the chat. Keep important actions on *ask a person first*.
- **Denial of service.** There are per-address limits, but a determined flood needs a front door built for it (a CDN or your host's protection).
- **A takeover through someone's open session.** Two-step sign-in protects the sign-in, not a session that is already open. Use *Sign out of all other devices* if a device is lost.

## Known trade-offs (chosen on purpose)

- **"Forgot password" hides whether an account exists in what it says, not in how long it takes.** For an address with an account the server waits for the email provider to accept the message; for one without, it answers at once. Someone timing many requests could tell the two apart. The per-address and per-IP limits make that slow to do, but it is not impossible.
- **Lockout can be abused.** Five wrong passwords lock an account for a few minutes (never more than 30), so someone who knows your email can keep you out of that account briefly. The alternative is letting them guess forever.
- **Sign-up reveals whether an email is already registered**, because it has to say "already in use". It is rate-limited. Close sign-up to remove it.
- **No email verification at sign-up**, again because there is no mail service. For a private installation, close sign-up. The Google path is the only one that proves an address, and it takes over unverified accounts, as described above.
- **The content-security policy still allows inline styles** (for the design system). Scripts are not allowed inline.
- **Requests with neither an `Origin` nor a `Sec-Fetch-Site` header are allowed**, because command-line tools and server-to-server calls send neither. Browsers always send one, so a browser cannot be used to forge them.
- **Approve-from-phone links are bearer links**: whoever holds one can use it once. They are sent only to your own linked Telegram chat.
- **White-label mode only changes the name and colour** shown inside the app.

## How this was checked

- 637 automated tests, among them tests written as attacks: forged webhooks, signed-in strangers reading other workspaces, replayed one-time codes and recovery codes (including requests racing each other), redirects, injected markup, private-network requests, and role checks on every route that takes an id.
- 72 steps in a real browser, including turning on two-step sign-in with a real authenticator code, signing in with a code and with a recovery code, signing out a device, and the safety check screen.
- An independent review by a separate reviewer that was given the code and not our conclusions. It found seven real problems (a cross-account Meta webhook forgery, a Google account takeover path, a viewer seeing webhook keys and private chats, members running unsaved workflows against connected apps, a replay race on one-time codes, a takeover path on password-less accounts, and secret links in logs), plus several smaller ones. All were fixed and each has a test that reproduces the original attack.
- **What was not tested against the real services:** Meta, Telegram, Twilio, Google and Gemini Live were simulated; so was the SIP phone for the voice gateway. The Docker image could not be built where this was developed. A penetration test by a person, against your live deployment, is the next step if real customer data is at stake.

## If something goes wrong

1. Open **Settings → Your account → Sign out of all other devices**, then change your password.
2. Look at **Recent security activity** for sign-ins you do not recognise.
3. Rotate what the attacker could have seen: reconnect the affected apps (this replaces their tokens), and replace `APP_SECRET` if the server itself was reached (this means reconnecting every app).
4. Report a vulnerability privately to whoever runs your installation; do not post it publicly.
