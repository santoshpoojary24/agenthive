# AgentHive Master Environment, API & Configuration Reference

This document provides a complete, production-ready reference for all environment variables, Render cloud configurations, authentication protocols, third-party APIs, webhooks, and desktop application settings.

---

## 1. Environment Variables (`.env`)

### 🔴 Critical & Required (Production)
| Variable | Example Value | Description |
|---|---|---|
| `APP_SECRET` | `<redacted: set your own value>` | 32+ character random secret used for AES-256-GCM encryption of stored access tokens and credentials. **Must be backed up.** |
| `APP_URL` | `https://agenthive-dy89.onrender.com` | Public base URL without trailing slash. Used for OAuth redirects and webhook routing. |
| `NODE_ENV` | `production` | Enforces production security headers, HTTPS cookie flags, and strict error handling. |

### ⚙️ Core Server Tuning & Policies
| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` (or `10000` on Render) | Port on which the Express server listens. |
| `HOST` | `0.0.0.0` | Network binding interface. |
| `DATA_DIR` | `./data` (or `/data` in Docker) | Directory where the SQLite database (`agenthive.db`), backups, and uploaded media reside. |
| `TRUST_PROXY` | `true` | Must be `true` behind reverse proxies (Render, Cloudflare, Caddy, NGINX) to trust `X-Forwarded-*` headers. |
| `KEEP_AWAKE` | *(automatic on Render)* | On Render the app requests its own public `/healthz` every 10 minutes so the free plan does not put it to sleep. `0` switches it off, `1` switches it on for another host (uses `APP_URL`). Optional: `KEEP_AWAKE_URL`, `KEEP_AWAKE_MINUTES` (1–14). See `docs/SPEED.md`. |
| `ALLOW_SIGNUP` | `true` | When `false`, public sign-up is closed; new users must join via invitation link. |
| `SESSION_TTL_DAYS` | `30` | Lifetime (in days) of user login session cookies. |
| `COOKIE_SECURE` | auto (`true` if `APP_URL` has https) | Enforces the `Secure` attribute on cookies so they only transmit over HTTPS. |
| `LOG_LEVEL` | `info` | Logging verbosity (`debug`, `info`, `warn`, `error`). |
| `SIGNUP_RATE_PER_HOUR` | `20` | Max accounts created per IP address per hour. |
| `PUBLIC_BOOKING_RATE_PER_HOUR` | `10` | Max booking requests per IP per hour on public booking pages. |
| `WORKER_CONCURRENCY` | `4` | Max parallel automation workflow steps processed simultaneously. |
| `RUN_TIMEOUT_SECONDS` | `600` | Automation step execution timeout before marking failed. |
| `AGENT_MAX_STEPS` | `12` | Max reasoning iterations per agent task to prevent infinite tool loops. |

---

## 2. Render.com Environment Setup

These are the exact key-value pairs configured in your **Render Dashboard → Environment** tab:

```ini
NODE_ENV=production
TRUST_PROXY=true
ALLOW_SIGNUP=true
APP_URL=https://agenthive-dy89.onrender.com
APP_SECRET=<redacted: set your own APP_SECRET>
GOOGLE_CLIENT_ID=47286146441-ntothomc2euqch6aj313u21k8tdac8vv.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=<redacted: your Google client secret>
GEMINI_API_KEY=your_gemini_api_key_here
```

### Persistent Disk Configuration (Render)
* **Mount Path**: `/data`
* **Disk Name**: `agenthive-data`
* **Size**: `1 GB`
* **Purpose**: Persists SQLite database (`/data/agenthive.db`) across restarts and deploys.

---

## 3. AI Engine Configuration (Gemini)

AgentHive utilizes Google Gemini models across three distinct operational tiers:

| Variable | Default Model | Purpose / Capability |
|---|---|---|
| `GEMINI_API_KEY` | *(Your Gemini Key)* | Primary API key generated from [aistudio.google.com/apikey](https://aistudio.google.com/apikey). |
| `GEMINI_MODEL_SMART` | `gemini-4-argon` | **Smartest** tier: Complex multi-step reasoning, architectural planning, and code generation. |
| `GEMINI_MODEL_BALANCED` | `gemini-3.8-flash` | **Balanced** tier: Daily conversation, customer support, and standard workflow execution. |
| `GEMINI_MODEL_ECONOMY` | `gemini-3.5-flash-lite` | **Fastest** tier: Quick classification, triage, entity extraction, and sentiment scoring. |
| `GEMINI_FALLBACK_MODELS` | `gemini-3.6-flash,gemini-3.1-flash-lite,gemini-2.5-flash` | Automatic fallback ladder if primary models hit rate limits or quotas. |
| `GEMINI_EMBEDDING_MODEL` | `gemini-embedding-001` | Generates vector embeddings for knowledge base retrieval (RAG). |
| `GEMINI_LIVE_MODEL` | `gemini-3.8-live` | Powers real-time bidirectional voice calling via WebSockets. |
| `GEMINI_VIDEO_MODEL` | `gemini-omni-1.1-flash` | Used for generative video creation and video comprehension tasks. |
| `VIDEO_MAX_PER_DAY` | `5` | Maximum daily video generations per workspace to avoid unexpected costs. |

---

## 4. Authentication & Security Architecture

| Security Domain | Implementation Details |
|---|---|
| **Database Engine** | Embedded SQLite 3 with Write-Ahead Logging (`WAL`) and `FTS5` full-text search. |
| **Password Hashing** | Secure password hashing using salt with progressive rate-limited account lockouts. |
| **Session Cookies** | Named `agenthive_session`, flagged with `HttpOnly`, `SameSite=Lax`, and `Secure`. |
| **Two-Factor Auth (2FA)** | Time-based One-Time Password (TOTP RFC 6238) plus single-use backup recovery codes. |
| **Credential Encryption** | AES-256-GCM authenticated encryption using `APP_SECRET`. |
| **Desktop Isolation** | Electron sandbox with IPC context isolation, strict URL whitelist, and disabled node integration. |

---

## 5. Third-Party OAuth & App Credentials

OAuth credentials can be set via `.env` or dynamically configured within the application under **Settings → Platform**.

### 1. Google (Login, Gmail, Sheets, Drive, Calendar, YouTube)
* **Client ID Key**: `GOOGLE_CLIENT_ID`
* **Client Secret Key**: `GOOGLE_CLIENT_SECRET`
* **Console**: [Google Cloud Console](https://console.cloud.google.com/apis/credentials)
* **Authorized Origin**:
  ```
  https://agenthive-dy89.onrender.com
  ```
* **Authorized Redirect URI**:
  ```
  https://agenthive-dy89.onrender.com/api/oauth/callback/google
  ```

### 2. Meta (Instagram DMs, Comments & WhatsApp Business)
* **App ID Key**: `META_APP_ID`
* **App Secret Key**: `META_APP_SECRET`
* **Verify Token Key**: `META_WEBHOOK_VERIFY_TOKEN`
* **Console**: [Meta for Developers](https://developers.facebook.com/apps/)
* **OAuth Redirect URI**:
  ```
  https://agenthive-dy89.onrender.com/api/oauth/callback/meta
  ```
* **Webhook URLs**:
  ```
  https://agenthive-dy89.onrender.com/webhooks/instagram
  https://agenthive-dy89.onrender.com/webhooks/whatsapp
  ```

### 3. Slack
* **Client ID Key**: `SLACK_CLIENT_ID`
* **Client Secret Key**: `SLACK_CLIENT_SECRET`
* **Console**: [Slack API Apps](https://api.slack.com/apps)
* **OAuth Redirect URI**:
  ```
  https://agenthive-dy89.onrender.com/api/oauth/callback/slack
  ```

### 4. GitHub
* **Client ID Key**: `GITHUB_CLIENT_ID`
* **Client Secret Key**: `GITHUB_CLIENT_SECRET`
* **Console**: [GitHub Developer Settings](https://github.com/settings/developers)
* **OAuth Redirect URI**:
  ```
  https://agenthive-dy89.onrender.com/api/oauth/callback/github
  ```

### 5. Notion
* **Client ID Key**: `NOTION_CLIENT_ID`
* **Client Secret Key**: `NOTION_CLIENT_SECRET`
* **Console**: [Notion Integrations](https://www.notion.so/profile/integrations)
* **OAuth Redirect URI**:
  ```
  https://agenthive-dy89.onrender.com/api/oauth/callback/notion
  ```

### 6. X (Twitter)
* **Client ID Key**: `X_CLIENT_ID`
* **Client Secret Key**: `X_CLIENT_SECRET`
* **Console**: [X Developer Portal](https://developer.x.com/en/portal/dashboard)
* **OAuth Redirect URI**:
  ```
  https://agenthive-dy89.onrender.com/api/oauth/callback/x
  ```

---

## 6. Supported Connectors & Integrations Catalog

| Connector | Connection Mechanism | Key Capabilities |
|---|---|---|
| **Google Workspace** | OAuth 2.0 | Read/send emails, read/append spreadsheets, manage Google Drive files, organize Calendar events. |
| **Instagram** | User Token / OAuth | Auto-reply to customer DMs, comment monitoring and replies, post analytics. |
| **WhatsApp Business** | Meta Cloud API | Inbound/outbound customer messaging, interactive message templates. |
| **Telegram** | Bot Token (`@BotFather`) | Two-way automated customer chat, media delivery, zero-approval setup. |
| **Slack** | Bot Token / OAuth | Read channel feeds, respond to mentions, send notifications into channels. |
| **GitHub** | Personal Token / OAuth | Inspect repositories, open issues, summarize pull requests, post comments. |
| **Notion** | Integration Token / OAuth | Search databases, extract documentation, append and update wiki pages. |
| **Shopify** | Admin API Token | Query orders, track shipments, check product inventories, customer lookups. |
| **Razorpay** | Key ID + Secret | Create payment links, verify invoice settlement statuses. |
| **Twilio** | Account SID + Auth Token | Automated telephone agent (inbound/outbound interactive voice calls). |
| **SIP Voice Gateway** | FreeSWITCH / Asterisk / SIP | Free self-hosted AI calling line (`voice-gateway/`). |
| **Discord** | Webhook URL | Outbound real-time channel alert notifications. |
| **Bluesky** | Handle + App Password | Automated social posts, thread replies, and feed interactions. |

---

## 7. Desktop Application (`AgentHive.exe`)

| Parameter | Configuration Value |
|---|---|
| **Installer Path** | `desktop\release\AgentHive-1.0.0-win-x64.exe` |
| **Platform / Arch** | Windows 10/11 x64 (NSIS Installer) |
| **Connection Mode** | **Cloud Mode** |
| **Server Address** | `https://agenthive-dy89.onrender.com` |
| **Local AppData Directory** | `%APPDATA%\AgentHive\` |
| **Local Settings File** | `%APPDATA%\AgentHive\config.json` |
