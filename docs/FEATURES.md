# What your AI team can do, and where to find it

Everything below works from the website with no code. Each item says where to find it, what it does, and what it will *not* do. Settings that apply to the whole business are under **Settings → Features**.

## Teaching and quality

**Learn from corrections.** In the **Inbox**, hover over an AI reply that was wrong and press **Teach this**. Write what it should have said. The correction becomes a lesson your employee reads before every future answer. Lessons are listed under **Knowledge → What your team learned**, where you can edit or remove them. It only learns what you teach it. It never changes its own rules.

**Knowledge-gap report.** **Knowledge → Questions to answer** lists the questions customers asked that your team could not answer from what it knows, most frequent first. Write the answer once and the gap closes. A gap is detected mainly when the AI itself says "I am not sure and need a person", so a confidently wrong answer will not show up here. That is what *Teach this* is for.

**Practice arena.** **Team → an employee → Practice** runs your employee through realistic customer situations (an angry customer, a price question, a refund request, someone asking for something you do not offer) *without sending anything to anyone*. You read each reply, and for any weak one you can add a rule on the spot.

**Copilot mode.** When you open a chat that is yours to answer, a drafted reply is waiting above the box. Edit it or send it as it is. Nothing is sent until you press send. Turn the automatic draft on or off in **Settings → Features → Copilot**; you can always ask for a draft by hand.

## Customers

**One customer, one profile.** **Customers** gathers the same person across Instagram, WhatsApp and Telegram into one profile with their chats, bookings and notes. AgentHive suggests matches (same phone number or email); you confirm a merge, and you can split it again. It never merges by guessing at names alone.

**Priority routing.** Chats that need a person are sorted by how urgent they sound, with VIPs first. If one waits longer than the time you set in **Settings → Features → Reply speed**, you get a nudge; urgent chats are nudged in half the time.

**Sales follow-ups.** When a customer showed interest and then went quiet, your employee sends one friendly nudge. It never writes to anyone who said stop, who is marked *do not contact*, or who was only saying thanks. Turn it on in **Settings → Features → Sales follow-ups**.

**Quiet hours.** Between the hours you set (in your business time zone) your team will not send follow-ups, reminders or place calls. Replies to customers who write to you are never held back.

**Booking.** In **Settings → Features → Booking** set your opening hours, appointment length and (optionally) a Google Calendar. Customers can ask for an appointment in any chat; your employee offers only times inside your hours that are not already taken, books them, and you get a notification. See and cancel bookings on the **Bookings** page. It cannot confirm things it has no calendar for, such as a restaurant table.

## Calls

**Outbound calls from automations.** In the automation canvas, the **Call a customer** step phones a number from the trigger (for example, a missed call or a new lead). It has a required box, **These people agreed to be phoned**, because calling people who did not agree can be illegal (for example under India's DND rules and the US TCPA). It respects quiet hours. It needs a phone line (Twilio) connected under **Apps**. Instagram has no calling API, so calls are phone and WhatsApp-voice only.

**Warm handoff.** **Settings → Features → Hand a caller to a person**: when a caller asks for a human, or your employee cannot help, it says so and rings the people you listed. They hear who is calling and press 1 to take the call. If nobody picks up, the AI apologises and you get a notification.

**Call summary sent to WhatsApp or email.** After every phone call you get a short summary (who called, what about, any message left, a link to the full call) on your own WhatsApp number or by email. Set the destinations in **Settings → Features → Call summaries**. WhatsApp needs your WhatsApp Business connected under **Apps**, and email is sent through your connected Gmail. WhatsApp only lets a business send free-form messages inside 24 hours of the other person writing to it, so a summary may not arrive on WhatsApp if you have not messaged your own business number recently. The email copy is not affected by that window.

**Free voice with your own SIP gateway.** Under **Apps → WhatsApp / other voice line**, choose the format `sip`. AgentHive then shows, in the employee's Voice tab, two commands that start a small program (the *voice gateway*) on your own server. Any SIP phone app, FreeSWITCH or Asterisk can call it and the employee answers, with no phone company involved. What is free is the software and SIP-to-SIP calls; a real phone number or minutes to ordinary phones still come from a carrier, and Instagram has no calling API at all. WhatsApp calls need a phone system in front of the gateway and Meta's own setup. Read [`docs/VOICE_SELF_HOSTED.md`](VOICE_SELF_HOSTED.md) for what it supports, how to keep it safe (it is closed to everyone except the addresses you list) and what has not been tested.

## Running it from anywhere

**Approve from your phone.** **Settings → Your account → Approve from your phone** links your own Telegram chat once. After that, when your AI team wants to do something that needs your OK (send an email, issue a payment link), you get a Telegram message with a link that opens a one-tap page: see exactly what it wants to do, then **Approve** or **Reject**, with no sign-in. Each link works once, lasts 24 hours, and re-checks your role when you tap it. The link is a key: it needs a public https `APP_URL`, and anyone who gets hold of it before you use it can approve, so do not forward it. AgentHive can also be installed on a phone like an app (your browser's *Add to Home screen* or *Install* option); the installed app stores nothing on the device beyond the sign-in cookie your browser already keeps.

## Building and automating

**Idea gallery.** **Automations → New automation** opens a gallery of ready-made ideas grouped into themes: Trending, New, YouTube Shorts and video, Daily publishing, Latest AI models, AI engineers, and Customers and inbox. "Trending" is our own pick of what small businesses and creators set up most, not live statistics. Each card says which apps it needs and whether you have them connected; pick one and it opens as a draft you can read before turning anything on. Video and publishing ideas need the matching app connected under **Apps** (YouTube, Discord, Bluesky and others). Nothing posts until you turn the automation on.

**AI Engineer.** **AI Engineer** (left bar) is a chat where you describe what you want built. A team of five roles works on it in the open: the Analyst reads the request and, when it does not know enough, asks you questions (pick a suggestion or type your own; anything you skip, the team decides and tells you what it chose), the Architect plans the files, the Developer writes them, the Tester writes tests and the Reviewer checks the result, and the Developer fixes what it finds. Each role's short note on what it decided is shown beside the files it wrote; you can read, copy or download every file. It uses your workspace's AI budget. **It only writes code**: nothing is run or tested on a real machine, so read it and run its tests yourself.

**AI Engineer inside VS Code.** The same team works from an editor: the AgentHive extension (download it on the AI Engineer page, then *Extensions → … → Install from VSIX*) adds a chat panel, shows the plan and each file as it is written, lets you answer the team's questions, and opens or applies the files in your project. **AgentHive: Sign In** opens a page in your browser showing a code; approve it only if it matches the code in the editor. The editor then holds a token that works for 90 days, can only use the AI Engineer and read your workflows, runs and employees (not your inbox, customers or apps), and can be disconnected any time under **AI Engineer → Editors**. See [`docs/ENGINEER_API.md`](ENGINEER_API.md) for the interface it uses.

**Booking on your own website.** **Bookings → Use on your website** gives you a booking page link, a one-line snippet and an iframe to paste into your site, and a read-only feed of taken times, so visitors can see free times and book without signing in. The same screen has the safety settings (which websites may embed it, rate limits).

## Your company, currency and the desktop app

**Your company.** The left bar stays short: Home, Assistant, Automations, AI Engineer, Apps and **Your company**. Everything about running the business (Inbox, Customers, Bookings, Calls, Knowledge, Your team) is inside **Your company**, which also adds up what needs you. You can pin the pages you use most to the left bar.

**Currency.** The button in the top bar changes the currency amounts are shown in (the Indian rupee is the default). AgentHive counts AI costs in US dollars, because that is what Google bills in, and converts them for display with a rate you can edit; there is no live exchange-rate feed, so the starting rates are approximate. Set today's rate if you need it exact.

**Desktop app.** `desktop/` builds AgentHive as a desktop program (Electron) with two modes. *Cloud* connects the window to your hosted AgentHive: automations keep running when the app is closed or the computer is off, because the work happens on the server. *This computer* runs a private copy on the machine: it survives closing the window (it lives in the tray, can start at login and stops the computer sleeping) but stops when the computer is off. AgentHive uses its own server and database rather than Firebase or Supabase; the reasons are in [`desktop/README.md`](../desktop/README.md). The installers are not code-signed, and it has been run and tested on Linux only.

## Setting up for many businesses

**Industry starter packs.** Choosing a business type when you create a workspace (or **Team → Or start from a starter pack**) hires a ready-made employee for it. There are five: salon, spa or barbershop; restaurant or café; clinic or dental practice; online store; and coaching, classes or training. A pack adds one trained employee and starter answers in the knowledge base, and, for businesses that take one appointment at a time, a suggested booking setup. The starter answers contain `[[blanks]]`, such as your opening hours and prices, that only you can fill in. Your employee is told never to repeat a blank, and **Knowledge** shows a banner until none are left. A pack never turns booking on by itself, and running one twice does not hire the same person twice.

**Agency mode.** If you run AgentHive for several businesses, **Agency** (in the workspace switcher) shows every client on one page: who is waiting for a reply, what needs approval, what is broken (an app that needs reconnecting, a used-up AI budget) and what each costs this month, with the ones that need you first. **New client** creates a workspace, applies a pack, sets its name and colour, and can reuse the AI key of a workspace you manage. **Settings → Workspace → Name and colour** re-skins the app for a client. This only changes the name and accent colour shown in the app: "AgentHive" is still named in places such as the sign-in page and emails.

## Reliability of the workflow, Assistant and AI Engineer backends

- **Every Instagram message gets an explained outcome.** The Inbox shows a note when a message was not answered and why. Workflows match the connected account even if the connection was re-created, so a replaced Instagram connection does not silence them.
- **AI steps retry by themselves.** A workflow step that asks an AI employee tries up to three times, with growing pauses, when the model is busy, rate-limited or slow. Wrong keys and other permanent problems are reported at once, not retried.
- **A model that goes silent is cut off.** Every model call has a 100-second limit; the Assistant, workflows and AI Engineer all retry or report it instead of staying "working" forever. The AI Engineer says "did not answer in time. Trying again shortly" in the chat.
- **Runs cannot be orphaned.** Every two minutes the server fails any workflow run that lost its background job (for example after a restart on a free host), with a clear reason, and leaves runs that are legitimately waiting alone.
- **The Assistant retries** a busy or rate-limited model up to three times before telling you, and never retries a rejected key.
- **Failed Instagram sends can be resent** with one press (see [Connect your apps](CONNECT.md)).
- **Instagram connection problems are named, not hidden.** "Network error: fetch failed" is replaced by the real reason (the server could not look up Instagram's address, the connection was refused, it timed out, and so on). A message that never reached Instagram is retried automatically, and one that may have arrived is never sent twice. **Test the connection** adds a step that says plainly when the server itself cannot reach Instagram, so you do not go and change a token that is fine.
- **A workflow answers only on the app it was made for.** An Instagram auto-reply never starts on a WhatsApp message, and the other way round, also after an app was disconnected and connected again (the workflow remembers which app it listened to and follows the new connection of that same app).
- **Pages load faster and the server stays quiet when idle.** Compressed downloads, fewer repeat requests, remembered answers for the workspace summary and Home, a quieter job queue, and connection settings that avoid random 502 errors behind Render. On Render's free plan the app also keeps itself from falling asleep by requesting its own `/healthz` every 10 minutes (`KEEP_AWAKE=0` turns it off). What it cannot do (wake an instance that is already asleep) and the backup for that are in [Speed on Render](SPEED.md).
- **Settings are easier to find your way around.** A side menu names each section and says in one line what is inside it (on a phone it becomes a row you slide sideways). **Search settings** finds a card by everyday words ("opening hours", "api key", "invite", "currency"), goes to it and marks it for a moment. The AI tab leads with **Which AI model answers?**, then how much the AI should think; the developer tools (keys, model playground, provider quota) sit behind **Advanced** and load nothing until opened. Phone-call settings only appear when they apply, and the duplicate pause control was removed.
- **Every model is in the model pickers.** The Assistant, AI Engineer, each AI employee, workflow steps and Settings → AI show every chat model your providers offer, grouped by provider, searchable, with **Auto** on top, instead of Auto and a few tested models. The list is read from the providers each time you open the site (and with **Refresh**), without sending any test messages. If a provider cannot be read you see its built-in models and the reason. Details in [AI providers](AI_PROVIDERS.md).
- **Auto can be saved when credit is empty.** Settings → AI used to block saving "Auto" while the credit balance was zero; now only a locked provider is blocked.
- **Forgot your password? A code by email sets a new one.** **Forgot password?** on the sign-in page emails a 6-digit code; the code and a new password (typed twice, with a show/hide button) change it, every device is signed out, and two-step sign-in is still asked for. Details and limits in [Brevo email codes](BREVO_AUTH_OTP.md#forgot-password).
- **A clearer way to add AI credits.** The **Credits** button opens a wallet with the balance up front, quick amounts (₹500 to ₹5,000) or your own, a summary of what you pay and what it covers in AI usage, and a secure Razorpay window. After paying you see a receipt; a payment that Razorpay has not confirmed yet is kept and completed by **Check again** (it can never be counted twice). Closing the window or a declined card says what happened and that nothing was charged. It fits a phone and the dark theme. Top-ups still accept Razorpay **test** keys only, and the screen says so.

## Honest limits

- The AI can be wrong. Corrections, practice and the knowledge-gap report make it better; they do not make it infallible. Keep important actions on *ask a person first*.
- WhatsApp and Instagram only allow free-form business messages within 24 hours of the customer's last message. Follow-ups and reminders sent after that window may not be delivered.
- Starter packs are a head start, not a finished business. Fill in the blanks before you turn anything on.
- The AI Engineer writes code and has never run it. The VS Code extension has been tested against a simulated editor and the real server, not inside a real VS Code.
- The tests use faked Instagram, WhatsApp, Telegram, Twilio and Gemini servers. They prove AgentHive sends and receives the right things; they cannot prove your own accounts are set up correctly. Do one real test message and one real call after setup.
