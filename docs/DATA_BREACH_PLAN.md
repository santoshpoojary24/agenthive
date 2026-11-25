# Data Breach & Security Incident Response Plan

> **[FILL IN & ASK A LAWYER]**: Complete every `[FILL IN ...]` placeholder with your real legal entity details, designated officers, and on-call contacts before launch, and review statutory notice templates with qualified privacy counsel in India, the EU/UK, and the US.

## 1. Incident Ownership & Decision Authority

| Role | Designated Owner | Contact |
| --- | --- | --- |
| Incident Commander (makes containment & notification decisions) | `[FILL IN: Founder / CTO / Head of Security Name]` | `[FILL IN: phone + email]` |
| Data Protection / Grievance Officer (India DPDP Sec 13 & GDPR DPO) | Config `GRIEVANCE_OFFICER_NAME` (`GRIEVANCE_OFFICER_EMAIL`) | `[FILL IN: direct 24x7 escalation contact]` |
| Legal Counsel | `[FILL IN: External Privacy Counsel]` | `[FILL IN: phone + email]` |
| Infrastructure / Hosting Owners | Render (`HOSTING`), Supabase (`DATABASE/STORAGE`), DNS/Cloudflare | `[FILL IN: account owners]` |

---

## 2. Detection & Severity Triage (First 1 Hour)

A **personal data breach** is any confirmed or reasonably suspected breach of security leading to accidental or unlawful destruction, loss, alteration, unauthorized disclosure of, or access to personal data (e.g., leaked database backup, compromised `APP_SECRET`, unauthorized API token/session access, exposed OAuth token, misconfigured Supabase bucket).

1. **Log discovery time (UTC & IST)** immediately in an internal incident ticket outside compromised systems.
2. **Preserve evidence** before rebooting containers or truncating logs (`audit_log`, Render HTTP logs, Supabase Postgres logs).
3. Run built-in platform diagnostics:
   - Check `/api/admin/security-check`
   - Review `audit_log` for anomalous logins (`user.login`, `security.session_revoked`, `workspace.*`, `dpdp.*`)

---

## 3. Immediate Containment (Hours 1–4)

- **Revoke sessions & tokens**: Force sign-out affected users (`DELETE FROM sessions WHERE user_id = ...`), revoke leaked editor `api_tokens`, and disable affected `connections`.
- **Rotate compromised secrets**:
  - If an AI provider key or connector token leaked: revoke at the external provider (Google AI Studio, Meta, Slack, GitHub, Twilio, Razorpay) and re-save encrypted in Settings.
  - If `APP_SECRET` or `SUPABASE_SERVICE_ROLE_KEY` may be compromised: rotate in Render + re-encrypt stored secrets immediately.
  - Temporarily pause impacted workspaces via **Pause all** or set `ALLOW_SIGNUP=false` if abuse is ongoing.
- **Database/Storage isolation**: Confirm all `agenthive_app` Postgres tables have RLS enabled (`hardenPostgresSchema()`) and Supabase Storage bucket (`SUPABASE_STORAGE_BUCKET`) remains **private**.

---

## 4. Statutory Notification Deadlines

### India (Mandatory)
1. **CERT-In (Computer Emergency Response Team — India)**
   - **Deadline:** Within **6 hours** of noticing any cyber security incident listed under CERT-In Directions (28 April 2022) (e.g., unauthorized access to IT systems, data breach, data leak, compromise of cloud/API credentials).
   - **Action:** Submit report to CERT-In (`incident@cert-in.org.in` / portal). Retain ICT logs securely in India/accessible within India for 180 days.
2. **Data Protection Board of India & Affected Data Principals (DPDP Act, 2023 Sec 8(6) & DPDP Rules)**
   - **Deadline:** Promptly / without undue delay upon becoming aware (including an immediate plain-language notice + follow-up detailed report to the Board within **72 hours** or as prescribed under active DPDP Rules).
   - **Content for affected users:** Plain-language description of the breach (nature, extent, timing), likely consequences, mitigation steps taken by us, safety measures users can take (e.g., rotate passwords/enable 2FA), and Grievance Officer contact details.

### European Union & United Kingdom (GDPR / UK GDPR)
1. **Lead Supervisory Authority / UK ICO (Article 33)**
   - **Deadline:** Without undue delay and, where feasible, **not later than 72 hours** after becoming aware, unless unlikely to result in a risk to individuals' rights and freedoms.
2. **Affected Individuals (Article 34)**
   - **Deadline:** Without undue delay whenever the breach is likely to result in a **high risk** to their rights and freedoms.

### United States (State Breach Notification Laws & FTC)
- Notify affected US residents and relevant State Attorneys General / consumer agencies **without unreasonable delay** (check strictest state clock applicable to impacted residents, typically **30–45 days**, plus HIPAA/GLBA if customer data falls under regulated sectors).

### Workspace Customers / Business Controllers (B2B Processor Duty)
- If customer CRM data inside a tenant workspace (`people`, `conversations`, `bookings`, `voice_calls`) is impacted, notify the **Workspace Owner(s)** without undue delay so they can notify their end-customers as Data Fiduciary / Controller.

---

## 5. User & Authority Notice Template

- **What happened:** Brief, factual explanation + timestamps (UTC & IST).
- **What data was involved:** Specific categories (`users` account email/name, `messages`, `connections`, etc.) — note whether credentials were encrypted (AES-256-GCM) or hashed (scrypt).
- **What we did:** Containment steps, token/secret rotation, patching.
- **What you should do:** Change password, enable 2-Step Verification in Settings → Account, revoke external OAuth app permissions if relevant.
- **Contact:** Grievance Officer / DPO (`GRIEVANCE_OFFICER_NAME`, `GRIEVANCE_OFFICER_EMAIL`).

---

## 6. Post-Incident Review (Within 7 Days)

- Verify clean test runs (`npm test`), dependency audit (`npm audit`), and backup integrity.
- Document root cause, code/config fix, and tabletop drill improvements.
