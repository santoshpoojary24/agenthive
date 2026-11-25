# Privacy Policy (First Draft — Review with Privacy Counsel Before Launch)

> **Action required before launch (`[FILL IN]` / ASK A LAWYER):** Replace every `[FILL IN: ...]` placeholder below with your verified business details, sign Data Processing Agreements (DPAs) with your infrastructure and AI providers, confirm your cookie/age/marketing legal strategy with qualified privacy counsel across **India (DPDP Act, 2023 & DPDP Rules)**, the **EU/UK (GDPR / UK GDPR / ePrivacy)**, and the **United States (CCPA/CPRA & COPPA)**, and complete any required regulatory registrations.

**Effective Date:** `[FILL IN: Launch Date, e.g. 1 December 2026]`
**Last Updated:** `[FILL IN: Date]`
**Data Controller / Data Fiduciary:** `[FILL IN: Full Legal Entity Name]`, `[FILL IN: Registered Physical Postal Address, City, State/Country, Postal Code]`
**Privacy / Data Protection Officer / Grievance Officer (India):** `[FILL IN: Full Name]`, `[FILL IN: Dedicated Privacy Email, e.g. privacy@yourdomain.com]` (`GRIEVANCE_OFFICER_NAME` / `GRIEVANCE_OFFICER_EMAIL`)
**EU/UK Representative (GDPR Art. 27, if applicable):** `[FILL IN: EU/UK Representative Name & Address or "Ask a lawyer whether Art. 27 applies"]`

---

## 1. Plain-Language Summary

AgentHive (`[FILL IN: Brand / Company Name]`, "we", "us") provides workspaces where businesses configure AI employees, automation workflows, customer communication channels, appointment booking pages, voice calling lines, and an AI coding assistant.

Depending on what you are using:
- **Account & Workspace Data:** We are the **Data Controller / Data Fiduciary** for your sign-in account, consent records, billing settings, and security logs.
- **Customer & Workspace Content You Connect:** When your business imports customers, emails, Instagram/WhatsApp/Telegram chats, voice recordings/transcripts, or knowledge documents into a workspace, **you (your organization) are the Data Controller / Data Fiduciary**, and we process that data only on your instructions as a **Data Processor**.

---

## 2. What Personal Data We Collect

### A. Data you give us directly
- **Account & Profile:** Name, email address, password hash (`scrypt` — we never store plaintext passwords), optional Google account identifier (`google_sub`) and profile avatar URL if you use Sign in with Google, two-factor authentication secret (encrypted), and single-use recovery codes (hashed).
- **Workspace Content & AI Configuration:** Workspace name, business type/description, website URL, knowledge base documents and chunks, automation definitions, AI employee prompts, AI Engineer chat prompts and generated code proposals, and optional custom AI provider API keys (stored encrypted with AES-256-GCM).
- **End-Customer Records You or Your Visitors Submit:** Booking form submissions (`name`, `phone`, `email`, optional notes), CRM profiles (`people`, `contacts`), inbox threads (`conversations`, `messages`), voice call metadata and transcripts (`voice_calls`), and phone notification targets (`phone_links`).
- **Rights Requests & Grievances:** Details you submit via the Privacy & Consent Center (`/consent`) or Grievance Portal (`/legal/grievances`).

### B. Data collected automatically for security and requested preferences
- **Authentication & Security Metadata:** Session cookie token hash (`ah_session` / `__Host-ah_session`), IP address, user-agent string (parsed into browser/OS label in active devices), login attempt rate-limit counters (salted hashes), and tamper-evident security audit logs (`audit_log`).
- **Consent Ledger (`consent_records`):** Random anonymous visitor ID cookie (`ah_visitor`), timestamp (UTC & IST), privacy notice version and SHA-256 hash, consent choices, source, language, HMAC-hashed IP address, and browser user-agent.
- **Optional Browser Storage (`localStorage`, stored only after you opt in to Preferences):** UI theme (`ah.theme`), density (`ah.density`), sidebar rail state (`ah.rail`), display currency (`ah.currency`), active workspace shortcut (`ah.lastWorkspace`), pinned navigation tabs (`ah.nav.*`), and in-app tour dismissal flags (`agenthive:*`).

### C. What we do NOT collect or use
- **No credit card or payment card storage:** AgentHive does not collect or store payment card numbers, CVVs, or bank details. (If a workspace connects Razorpay as an optional merchant integration, payments are processed on Razorpay under your merchant credentials.)
- **No third-party ad pixels, session replay, or cross-site ad trackers:** AgentHive loads no external ad scripts, heatmaps, keystroke loggers, or Google Fonts CDNs (`fonts.googleapis.com` / `fonts.gstatic.com` are not called; fonts are self-hosted).

---

## 3. Why We Collect It & Legal Bases

| Purpose | Personal Data Used | Legal Basis (GDPR / UK GDPR) | Legal Basis (India DPDP 2023) |
| --- | --- | --- | --- |
| Account creation, sign-in, 2FA, CSRF & rate limiting | Name, email, password hash, session hash, IP | Performance of contract (Art. 6(1)(b)) & legitimate interest in security (Art. 6(1)(f)) | Certain legitimate uses / requested service (Sec 7(a)) & reasonable security (Sec 8(5)) |
| Providing workspaces, channels, inbox, bookings, AI tasks | Workspace & customer records you configure | Performance of contract (Art. 6(1)(b)) | Consent (Sec 6) / performance of service |
| Optional UI preferences memory (`localStorage`) | Theme, currency, layout choices | **Explicit opt-in consent** (ePrivacy / Art. 6(1)(a)) | **Explicit Consent** (Sec 6) |
| Service diagnostics & AI usage telemetry | Token counters, error logs (redacted) | **Explicit opt-in consent** | **Explicit Consent** (Sec 6) |
| AI processing via selected models | Prompts, chat history, knowledge snippets | **Explicit opt-in consent** / instruction as Processor | **Explicit Consent** (Sec 6) |
| Security alerts, approvals, & service emails | Name, email, notification channels | **Explicit opt-in consent** (for optional updates) / contract security alerts | **Explicit Consent** (Sec 6) |
| Legal compliance, rights requests & grievances | Request details, email, timestamps | Legal obligation (Art. 6(1)(c)) | Statutory obligation (Sec 11–13) |

---

## 4. Who We Share Data With (Sub-Processors & Connected Services)

We do **not** sell your personal data for money, and we do **not** share personal data for third-party cross-context behavioural advertising.

Depending on server hosting and workspace settings enabled by you or your workspace admin, data may be processed by:
1. **Infrastructure Hosting & Database Providers (when hosted):** `[FILL IN: Hosting Provider, e.g., Render]` and `[FILL IN: Database & Private File Storage, e.g., Supabase Postgres & Private Storage Bucket]` — or strictly your own server/computer when self-hosted.
2. **AI Model Providers (only when you enable/configure an AI key or provider):** Google Gemini (`generativelanguage.googleapis.com`), NVIDIA NIM (`integrate.api.nvidia.com`), OpenRouter (`openrouter.ai`), Cohere (`api.cohere.ai`), Requesty (`router.requesty.ai`), Agnes AI (`apihub.agnes-ai.com`), BlazeAPI (`api.blazeapi.org`), xKiro (`api.xkiro.com`), or custom OpenAI-compatible endpoints configured by your workspace admin. Prompts and task context sent to an AI provider leave this server and are governed by that provider's API data-retention settings (`[ASK A LAWYER & VERIFY PROVIDER TIER: e.g., confirm zero-data-retention / paid API opt-out of model training]`). AI outputs are labeled as AI-assisted/generated in the product.
3. **Authentication & External App Connectors (only when explicitly connected by a user/admin):** Google (OAuth sign-in, Gmail, Calendar, Drive, Sheets, YouTube), Meta (Instagram & WhatsApp), Telegram, Slack, GitHub, Notion, Twilio, Razorpay, Bluesky, Discord, Shopify, or custom webhook URLs.
4. **Transactional Email Delivery (if configured):** Resend (`api.resend.com`) `[FILL IN / VERIFY IF ENABLED]` for account deletion confirmation emails.
5. **Legal & Regulatory Authorities:** Only when strictly required by law, court order, or valid regulatory mandate (e.g., CERT-In / Data Protection Board of India / supervisory authority).

---

## 5. How Long We Keep Your Data (Retention Schedule)

| Data Category | Retention Period |
| --- | --- |
| Account profile & workspace configuration | While your account or workspace remains active; immediately erased on self-service account deletion |
| Sessions, OAuth state & login challenges | Sessions expire after 30 days inactive / 90 days max; OAuth states & 2FA challenges expire in 5–10 minutes |
| Generated temporary media (`media_files`) | 7 days (purged hourly, or immediately upon workspace/account deletion) |
| Failed login rate-limit lockouts (`login_attempts`) | Automatically expired and pruned once lockout/window lapses |
| Notifications & finished automation runs | Automatically pruned after **90 days** (`scheduler.ts`) |
| Processed webhook logs & completed device codes | Webhook events pruned after **14 days**; closed device codes pruned after **30 days** |
| Anonymous unlinked cookie consent records (`user_id IS NULL`) | Automatically pruned after **365 days** |
| Resolved DPDP/GDPR rights requests & closed grievances | Automatically pruned **365 days** after resolution |
| Database backups (SQLite `--retain` / Supabase) | `[FILL IN: Backup retention window, e.g., 14–30 days encrypted snapshot rotation — ask host/DevOps]` |
| Append-only security audit log (`audit_log`) | Retained immutably for security integrity & legal defence (`[FILL IN: Statutory audit retention window with counsel]`; deleted account events contain zero name/email) |

---

## 6. Your Privacy Rights & How to Exercise Them

Depending on your jurisdiction (**India DPDP Act, 2023**, **EU/UK GDPR**, and **US State Privacy Laws including California CCPA/CPRA**), you have the right to:
- **Withdraw Consent at Any Time:** Open the Consent Banner from the footer (`Cookies / Your Privacy Choices`) or visit `/consent` or `/cookies` to toggle off or reject non-essential storage/processing as easily as accepting it.
- **Global Privacy Control (GPC) & US Opt-Out:** If your browser sends a Global Privacy Control (`navigator.globalPrivacyControl`) signal, we honor it automatically for non-essential tracking/sharing preferences. US residents can also review or opt out via **Your Privacy Choices** in the footer (`/cookies` & `/consent`).
- **Download Your Data (Portability / Right to Access):** Sign in and go to **Settings → Account → Your Data & Account Lifecycle → Download my data** (or `/consent`) to immediately download a machine-readable JSON archive (`GET /api/consent/my-data`).
- **Delete Your Account & Data (Right to Erasure):** Go to **Settings → Account → Delete my account** (`DELETE /api/auth/account`). This immediately removes your profile, sessions, 2FA secrets, chats, Engineer files, sole-owner workspaces (including disconnecting external webhooks/connectors and purging stored media), and anonymizes shared workspace references.
- **Correction, Nomination (DPDP Sec 14), Restriction & Objection:** Submit a request in `/consent` or email our Grievance Officer / DPO (`GRIEVANCE_OFFICER_EMAIL`).
- **Content Moderation & Copyright Takedown (IT Rules 2021 / DMCA):** Report objectionable content or copyright infringement via the Grievance Portal category **Content Report / Copyright Takedown** (`/consent`) or email `GRIEVANCE_OFFICER_EMAIL`.
- **Right to Complain:** You may escalate unresolved grievances to the **Data Protection Board of India**, your local **EU Supervisory Authority**, the **UK ICO**, or your **US State Attorney General**.

---

## 7. Children's Privacy

AgentHive is a business productivity platform strictly intended for individuals aged **18 and older** (satisfying India DPDP Act Section 9's age-18 threshold, GDPR/UK consent ages, and US COPPA's under-13 prohibition). We do not knowingly collect personal data from children under 18 or run behavioural advertising or profiling on minors. If we learn a minor registered without verifiable parental consent, please contact us immediately so we can delete the account.

---

## 8. Security & Cross-Border Transfers

- All passwords are hashed with `scrypt`; stored connector tokens, 2FA secrets, and AI keys are encrypted using authenticated **AES-256-GCM** with row-bound context tags.
- Postgres deployments enforce **Row Level Security (`ENABLE ROW LEVEL SECURITY`)** on all tables inside the private `agenthive_app` schema and use private Storage buckets.
- Traffic must be served over **HTTPS/TLS** in production (`HSTS`, `HttpOnly`, `SameSite=Lax`, `__Host-` cookies, strict self-hosted `CSP`).
- Cross-border transfers to AI APIs or hosting infrastructure rely on workspace-owner instruction and `[FILL IN & ASK A LAWYER: EU Standard Contractual Clauses (SCCs) / UK IDTA / DPDP Sec 16 transfer safeguards]`.

---

## 9. Contact Us `[FILL IN]`

- **Legal Entity:** `[FILL IN: Company Legal Name]`
- **Postal Address:** `[FILL IN: Street Address, City, State/PIN/ZIP, Country]`
- **Privacy & Grievance Officer:** `[FILL IN: Officer Name]` — `[FILL IN: GRIEVANCE_OFFICER_EMAIL]`
- **Physical Support / Mailing Desk (US CAN-SPAM / IT Rules compliance for any marketing emails):** `[FILL IN: Physical Street Address & Working Hours]`
