# Connecting your apps, step by step

Every app in AgentHive connects the same way: **Apps → pick the app → Connect → paste the token → Connect.** The connect window shows the exact steps for that app. This guide is the same material in one place, with the answers to the questions people ask most.

After connecting, press **Test the connection** on the app. It runs a short checklist (token works, account type is right, permission to read and answer messages, how new messages arrive, the last message received) and tells you in plain words what to do about anything that is not a tick.

- [Which app should I start with?](#which-app-should-i-start-with)
- [Instagram](#instagram) · [private accounts](#can-i-connect-a-private-instagram-account) · [Meta says "you can't make this change"](#meta-says-you-cant-make-this-change-at-the-moment)
- [Telegram](#telegram-the-five-minute-way-to-try-everything)
- [WhatsApp Business](#whatsapp-business)
- [Google (Gmail, Sheets, Drive, Calendar)](#google-gmail-sheets-drive-calendar)
- [Slack](#slack) · [GitHub](#github) · [Notion](#notion) · [Shopify](#shopify) · [Razorpay](#razorpay)
- [Other tools that already hold your messages (ManyChat, Make, Zapier)](#using-manychat-make-or-zapier)
- [Building automations with the Assistant](#the-assistant)

---

## Which app should I start with?

| You want to… | Start with | Why |
|---|---|---|
| See an AI employee answer a customer today | **Telegram** | No business account, no review, no public address. Five minutes. |
| Answer Instagram DMs | **Instagram** (token) | Needs an Instagram *professional* account and a free Meta developer app. No webhook needed. |
| Answer WhatsApp customers | **WhatsApp Business** | Needs a Meta app and a public https address. |
| Read email or sheets | **Google** | One click once the Google keys are in Settings. |

---

## Instagram

### What you need

1. An Instagram **professional account** (Business or Creator). It is free: Instagram app → *Settings and privacy* → *Account type and tools* → *Switch to professional account*.
2. A free **Meta developer account** at developers.facebook.com (any Facebook login; a Facebook Page is not needed).

That is all. You do **not** need a webhook, a public web address, a tunnel or your app secret. After you paste the token, AgentHive asks Instagram for new messages every few seconds. It works from a laptop.

### Can I connect a private Instagram account?

**No, and no honest tool can.** Instagram only lets outside programs read and answer messages for *professional* accounts. Personal accounts, private or not, are not allowed through the official API, and professional accounts are always public.

You will see tools that ask for your Instagram username and password instead. AgentHive deliberately does not do this: it breaks Instagram's rules, it needs your password stored on a server, and Instagram detects and bans accounts that are driven that way, often permanently.

What to do instead:

- If the account is for your business, switch it to professional. It is free, reversible, and the profile simply becomes public.
- If you must keep your personal profile private, create a **second, professional account** for the business and connect that.
- If neither works for you, use **Telegram** or **WhatsApp** for the AI employee and keep Instagram manual.

### Step by step

1. **Switch to a professional account** (above).
2. Go to **developers.facebook.com** and sign in. If it asks you to register as a developer, accept the terms and confirm your phone number. (If Meta blocks you here, see [the next section](#meta-says-you-cant-make-this-change-at-the-moment).)
3. **My Apps → Create App.** Choose *Other* / *Business* when asked what you want your app to do. Any name works.
4. On the app's dashboard find **Instagram** and click **Set up**, then choose **API setup with Instagram login**.
5. In step 1, **Generate access tokens**, click **Add account**, sign in to your Instagram professional account and allow access.
6. Click **Generate token** next to the account. Copy the long token. It starts with `IGAA`.
7. In AgentHive: **Apps → Instagram → Connect**, paste the token, press **Connect Instagram**. AgentHive finds the account by itself.
8. Press **Test the connection**. You should see ticks. Then press **Turn on automatic replies** in the same window.
9. Send a DM to your account from another Instagram profile. The conversation appears in the **Inbox** within seconds and the AI employee answers.

Instagram Login tokens last 60 days and AgentHive renews them by itself.

### Connect with an EAA Facebook User token

Use this route if Meta gave you an `EAA…` token from Facebook Login / Instagram Messaging instead of an `IGAA…` Instagram Login token.

1. The Instagram account must be Professional and linked to a Facebook Page.
2. Generate a Facebook **User** access token with access to that Page and the `instagram_basic`, `instagram_manage_messages`, `pages_manage_metadata`, and `pages_show_list` permissions.
3. In **Apps → Instagram → Connect**, paste the EAA token. AgentHive finds the linked Instagram account and uses its Page access token. If more than one linked Page is available, enter the desired Page ID in the optional field.
4. For instant delivery, configure Meta Webhooks for the **Instagram** object, subscribe to `messages` and `messaging_postbacks`, and set the callback to `https://your-domain/webhooks/instagram`. Copy the verify token from **Settings → Server** and add your Meta app secret in the connect form or server settings. Polling still works if you do not configure webhooks.
5. Press **Test the connection**, then send a message to the business Instagram account and confirm it appears in the Inbox.

The EAA route requires a Facebook Page linked to the Instagram Professional account. The IGAA Instagram Login route above does not require that Page.

### While your Meta app is in development mode

Instagram only delivers messages from accounts that have a role on your Meta app. For testing, add your second profile under **App roles → Roles → Add people → Instagram testers**, then accept the invitation in the Instagram app (*Settings → Apps and websites → Tester invitations*). To answer the general public, switch the app to *Live* and pass Meta's app review for the messaging permissions. That review is Meta's process; AgentHive cannot skip it.

Instagram also only allows replies **within 24 hours of the customer's last message**. AgentHive shows when a conversation is outside the window instead of failing silently.

### Optional: instant delivery with a webhook

Polling is enough for most businesses (new messages are picked up within seconds). If you want true instant delivery:

1. Make AgentHive reachable on https. On a server, put it behind a reverse proxy (see the README). On a laptop, a tunnel such as `cloudflared tunnel --url http://localhost:3000` gives you a temporary https address; set `APP_URL` to it and restart.
2. In the Meta dashboard under *Configure webhooks*, set the callback URL (`https://your-domain/webhooks/instagram`), the verify token shown in **Settings → Server**, and subscribe to `messages`, `messaging_postbacks` and `comments`.
3. Paste the **Instagram app secret** into the connect form's *More options*. AgentHive uses it to verify that webhook calls really come from Meta, and ignores any that are not signed.

When webhooks are working, AgentHive skips polling automatically and says so in *Test the connection*.

### Optional: a one-click "Connect with Instagram" button

Only needed if you want other people to authorise their own accounts through AgentHive. Set `META_APP_ID` and `META_APP_SECRET` in the server environment, then add `https://your-domain/api/oauth/callback/meta` to *Business login settings → OAuth redirect URIs* in Meta's dashboard. The app ID is a number of about 16 digits. You can skip this and paste an Instagram access token instead.

### Meta says "You can't make this change at the moment"

This is a temporary safety flag on the Facebook account, usually triggered by a new device, a VPN or a first-time developer sign-up. It is not a problem with AgentHive or with your Instagram account.

1. **Stop retrying.** Each attempt can extend the block.
2. Use the phone or computer, browser and network you normally use for Facebook, and turn off any VPN.
3. Make sure the Facebook account has a confirmed email, a confirmed phone number and two-step login turned on.
4. Try again after **24 to 48 hours**.
5. If it persists, use *Contact us* on the Meta for Developers page, or ask a friend or teammate with an established Facebook account to create the app and add you as an **admin** under *App roles*.
6. In the meantime, connect **Telegram** to try the whole flow.

### Instagram troubleshooting

| What you see | What to do |
|---|---|
| "That does not look like an Instagram token" | Use an `IGAA` token from Instagram Login, or an `EAA` Facebook User token with the linked-Page permissions and setup described above. An email or password is never a token. |
| Test says the account type is wrong | Switch to a Professional account (see above). |
| Test says permission to read messages is missing | When you generate the token allow *Manage messages*. In Instagram: *Settings → Messages and story replies → Message controls* → allow access to messages for connected tools. |
| Connected but no replies | Open the chat in the **Inbox**: a red note under the conversation now says exactly why nothing answered (no workflow listens for Instagram, the workflow is switched off, the AI is paused because a team member took over, or the keyword filter did not match). Then check that the **Instagram auto-reply** automation is on and your AI employee has Instagram under *Apps and freedom*. In development mode only accounts with a role on the app can message you. |
| "The AI is paused in this chat" | A team member replied (or typed in the Instagram app), so the AI stepped back. Set **Who answers** (top right of the chat) back to **AI answers**, or let it take the chat back by itself after the quiet period set in **Settings → Features → AI takes a chat back after (hours)** (default 12; 0 turns this off). A chat the AI handed to a person never goes back by itself. |
| "Not delivered … Instagram could not be reached from this server" | The message was written but this server could not open a connection to Instagram. Press **Resend** under the message once the connection is back (see below). It is not a problem with your account or token. |
| Replies refused | The customer's last message was more than 24 hours ago. |

### "Not delivered — Network error"

The error used to read only "fetch failed". It now names the real reason, with a code in square brackets:

| Code in the message | Meaning | What to do |
|---|---|---|
| `ENOTFOUND`, `EAI_AGAIN` | This server could not look up Instagram's address (DNS). | Usually brief. AgentHive already retries twice by itself. If it persists, restart the service and check your host's status page. |
| `UND_ERR_CONNECT_TIMEOUT`, `ETIMEDOUT` | It could not connect in time. | Same as above. Free plans can be slow right after waking up. |
| `ENETUNREACH`, `EHOSTUNREACH` | There is no network route from the server to Instagram. | Restart the service. If it keeps happening, the host's outgoing network is the problem; contact them. |
| `ECONNRESET`, `UND_ERR_SOCKET` | The connection closed before Instagram answered. | AgentHive does **not** repeat this one by itself, because the message may already have arrived and a repeat could send it twice. Check the chat in the Instagram app, then press **Resend** if it is missing. |
| `TIMEOUT` | Instagram did not answer within 20 seconds. | Same as the line above. |

How it behaves:
- If the connection cannot be made at all, AgentHive tries up to three times in a few seconds before giving up. Nothing was sent in that case, so a message is never doubled.
- A failed message stays in the chat as **Not delivered** with the reason. **Resend** (shown under it) sends the same message again, and turns it into a normal delivered message. Two quick clicks send it once.
- **Test the connection** on the Instagram app card now has a line **Reaching Instagram from this server**, so a connection problem is no longer reported as a bad token.
- At start-up the server prefers IPv4 and gives each address 2.5 seconds to answer (Node's default is 0.25), which fixes the most common cause of this error on free hosts. To switch that off, set `AGENTHIVE_IPV6_FIRST=1`.

---

## Telegram: the five-minute way to try everything

1. In Telegram, message **@BotFather** and send `/newbot`. Choose a name, then a username ending in `bot`.
2. Copy the token BotFather gives you (`123456789:AAH…`).
3. **Apps → Telegram → Connect**, paste, connect.
4. Open your bot in Telegram, press Start, and send a message. It appears in the Inbox and the AI employee answers.

If AgentHive is running on a laptop without a public address, it fetches Telegram messages every few seconds instead of using a webhook. On a public https address it registers the webhook for you.

---

## WhatsApp Business

WhatsApp only delivers messages to a public https address, so AgentHive must be reachable from the internet (`APP_URL`, or a tunnel such as `cloudflared tunnel --url http://localhost:3000` while testing).

1. At developers.facebook.com create (or open) an app and add the **WhatsApp** product.
2. **WhatsApp → API Setup:** copy the **Phone number ID** and the **WhatsApp Business Account ID** (both are long numbers; neither is the phone number itself). For a first test press *Generate access token* (valid 24 hours). For a permanent token, create a **System User** in Meta Business Settings, give it your app and the `whatsapp_business_messaging` and `whatsapp_business_management` permissions, and generate a token.
3. **Apps → WhatsApp → Connect:** paste the Phone number ID and the token. Open *More options* and add the **Business Account ID** (this lets AgentHive subscribe your number so Meta actually sends messages here) and the **Meta app secret** (App settings → Basic → App secret; it lets AgentHive check that messages really come from Meta; you can also save it once in **Settings → Server**).
4. **WhatsApp → Configuration:** set the callback URL `https://your-domain/webhooks/whatsapp` and the verify token shown in **Settings → Server**, and subscribe to `messages`.
5. Press **Test the connection**. Every line should have a tick. Then send your number a WhatsApp message from another phone. It shows up in the **Inbox**.

### Messages do not appear in the Inbox

Open the **Inbox**: each connected channel has a chip (*receiving*, *ready*, *needs attention*) and a problem is explained in words with a link to fix it. **Test the connection** checks the whole path in order:

| Check | What a failure means |
|---|---|
| Account | The token is wrong or expired. Generate a new one and reconnect. |
| Subscription | Meta is not sending this account's messages to your app. Add the Business Account ID and reconnect, or subscribe the app in *WhatsApp → Configuration*. |
| Public address | `APP_URL` is `localhost` or not https, so Meta cannot reach you. Use your domain or a tunnel. |
| App secret | Without it AgentHive cannot verify Meta's calls, so they are ignored. Add it in the connect form or **Settings → Server**. |
| Webhook | The callback URL or verify token in the Meta dashboard does not match. |

---

## Voice calls

Open **Team → an AI employee → Voice**. Turn on **Answer calls**, pick a voice (Kore, Puck, Aoede and others), the language (or *Automatic* to follow the caller), an opening line and the longest call length, then **Save**. The employee speaks with Google's Gemini Live model using your Gemini key (`AQ.…` and `AIza…` keys both work). Calls are listed in **Calls** with a transcript, a summary and any message the caller left, and they count against your AI budget.

### Talk from your browser (no setup)

Press **Start a call** on the Voice tab and allow the microphone. You can interrupt the employee mid-sentence. Use this first to check the voice, the opening line and what the employee knows.

### Normal phone calls (Twilio)

1. In [console.twilio.com](https://console.twilio.com) copy the **Account SID** (starts with `AC`) and **Auth Token**. Buy or use a number with **Voice** capability. Trial accounts can only call numbers you have verified.
2. AgentHive must be on a public https address (`APP_URL`). On your own computer use a tunnel and restart AgentHive with `APP_URL` set to the https address it prints.
3. **Apps → Phone calls (Twilio) → Connect:** paste the SID, token and number with the country code (`+14155550123`). AgentHive points the number's voice webhook to itself.
4. **Team → the employee → Voice:** choose this line and make sure **Answer calls** is on.
5. Press **Test the connection**, then call the number from another phone.

Twilio charges per minute and for the number. Calls that cannot be answered (for example the budget is used up, or no employee is chosen for the line) are recorded as **Missed** in *Calls* so nothing disappears.

### WhatsApp calls

WhatsApp calls run on Meta's own network and are not handed to normal apps. A provider with **WhatsApp Business Calling** (Telnyx does) receives the call and forwards it to AgentHive.

1. At Telnyx enable WhatsApp Business Calling for your WhatsApp Business number (follow Telnyx's guide) and create a **TeXML application**.
2. **Apps → WhatsApp / other voice line → Connect.** Name it, choose kind `whatsapp` and format `telnyx`.
3. **Team → the employee → Voice:** choose the line. The webhook address appears there with a **Copy** button.
4. Paste the address into the TeXML application's **Voice URL** (POST) and attach your number to the application.
5. Call the number from WhatsApp. The call appears in **Calls**.

This path is tested against a simulation of Telnyx's streaming protocol but **not against a live WhatsApp call**. Treat your first call as a test.

### Free calls with your own SIP gateway

If you want calls without a Twilio or Telnyx account, choose the format `sip` when you connect **Apps → WhatsApp / other voice line**, give the line to an employee in **Team → the employee → Voice**, and run the small gateway program on your own server with the commands shown there. Any SIP phone app, FreeSWITCH or Asterisk can then call it. The software and SIP-to-SIP calls are free; a real phone number, or minutes to ordinary phones, are not. The full guide, the safety rules (it is closed to everyone except the addresses you list) and what has not been tested are in [`VOICE_SELF_HOSTED.md`](VOICE_SELF_HOSTED.md).

### Instagram calls

Instagram has no calling API for businesses or apps, so no AI can answer an Instagram voice call. Your AI team can still answer Instagram **messages**; for voice, point customers to your phone or WhatsApp number.

---

## Gemini API keys

Google's newer keys start with `AQ.` and the older ones with `AIza`. Both work everywhere in AgentHive: paste either into **Settings → AI** (or `GEMINI_API_KEY`). The key is checked with Google before it is saved, stored encrypted, sent in Google's `x-goog-api-key` header (never in a URL) and removed from logs. If AgentHive says the key was rejected, copy it again from [Google AI Studio](https://aistudio.google.com/apikey) without spaces or line breaks. An email address, an OpenAI `sk-…` key or a partly copied key is explained instead of being sent to Google.

---

## Google (Gmail, Sheets, Drive, Calendar)

One-time setup by the person who runs the server:

1. At console.cloud.google.com create a project, then **APIs & Services → OAuth consent screen** (External is fine; while it is in *Testing*, add your own address under *Test users*).
2. **Credentials → Create credentials → OAuth client ID → Web application.** Add the redirect URL shown in **Settings → Server** under *Authorised redirect URIs*.
3. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in the server environment.
4. Enable the APIs you want (Gmail, Sheets, Drive, Calendar) under *APIs & Services → Library*.

After that, anyone in the workspace connects with **Connect with Google** and Google's own consent screen.

## Slack

1. api.slack.com/apps → create an app for your workspace.
2. *OAuth & Permissions* → add the bot scopes `chat:write`, `chat:write.public`, `channels:read`, `channels:history`, `groups:read`, `users:read`, `users:read.email`, then **Install to Workspace**.
3. Copy the **Bot User OAuth Token** (`xoxb-…`) into **Apps → Slack → Connect**.

## GitHub

1. GitHub → *Settings → Developer settings → Personal access tokens*.
2. Create a classic token with the `repo` scope, or a fine-grained token with *Issues* and *Pull requests* access to the repositories you want.
3. Paste it into **Apps → GitHub → Connect**.

## Notion

1. notion.so/profile/integrations → create an internal integration.
2. Copy its secret (`ntn_…` or `secret_…`) into **Apps → Notion → Connect**.
3. In Notion open each page or database you want to use, **••• → Connections**, and add the integration. It can only see what you share with it.

## Shopify

1. Shopify admin → *Settings → Apps and sales channels → Develop apps* → create a custom app.
2. *Configuration → Admin API access scopes*: enable `read_orders`, `read_products`, `read_locations`, `read_inventory`, `write_inventory`, then **Install app**.
3. Copy the **Admin API access token** (`shpat_…`; Shopify shows it once) and your store address (`my-store.myshopify.com`) into **Apps → Shopify → Connect**.

## Razorpay

1. Razorpay Dashboard → *Account & Settings → API keys* → **Generate Key** (use a test-mode key first).
2. Copy the Key Id (`rzp_test_…` or `rzp_live_…`) and the Key Secret (shown once) into **Apps → Razorpay → Connect**.

---

## Using ManyChat, Make or Zapier

If you already run your Instagram or WhatsApp conversations through a tool like ManyChat, Make or Zapier, you can hand the conversations to AgentHive without connecting the channel directly. Create an automation that starts with the **Webhook** trigger. Its address (`/hooks/<token>`) is shown on the canvas. Have the other tool POST the customer's message to it, and add an AI employee step and a step that returns or forwards the reply.

Note that these tools use the same official Instagram API underneath, so the professional-account rule applies to them too.

---

## The Assistant

**Assistant** in the sidebar (or the box on Home) turns what you want into a working automation. Describe it in your own words:

- "Reply to my Instagram messages from our price list, and hand angry customers to me."
- "Every morning at 9 send me a summary of yesterday's messages."
- "When a customer comments 'price' on a post, send them a DM with the catalogue."
- "Why did last night's run fail?"

What happens:

1. It reads which apps are connected, which AI employees you have and which automations exist.
2. It asks one short question only if something essential is missing, otherwise it chooses sensible defaults and tells you what it assumed.
3. It builds the steps, checks them against the same rules the editor uses, fixes its own mistakes, and saves the result as a **draft**.
4. You see the steps on a card. **Open and review** shows the canvas, **Test run** follows the steps without sending anything, **Turn on** makes it live.

You can also reach it from any page: the **Build with AI** button at the bottom-right (or **Ctrl+J**) opens the same Assistant as a small chat, and the conversation continues on the Assistant page.

It can also hire an AI employee when none fits, change an automation you already have (open the automation and press **Ask Assistant**), and explain a failed run (**Ask the Assistant why** on the run).

Things to know:

- **It never turns anything on by itself.** Everything it makes is a draft until you press Turn on.
- **It is for admins**, because it creates automations and hires employees, which are admin actions.
- Steps that message customers or change data in your apps are set to ask for approval first, unless you tell it otherwise.
- It needs the Gemini key from **Settings → AI**. It uses the same AI budget as your employees.
- If an app it needs is not connected it says which one and offers to build the rest.
