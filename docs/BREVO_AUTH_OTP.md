# Brevo email and phone verification

AgentHive uses Brevo transactional email and SMS for account sign-up, phone verification, password changes and **forgotten passwords**. Email and phone codes are separate, single-use six-digit codes that expire after 10 minutes. A forgotten password needs only the email code.

To prevent repeated requests, each email address can receive one code every 30 seconds and at most five codes per hour. The per-source-IP limits are configurable with `OTP_SEND_RATE_PER_15_MIN` (asking for codes) and `OTP_VERIFY_RATE_PER_15_MIN` (entering them, default 30).

## Set up Brevo

1. Create a Brevo account and enable transactional email.
2. Add a domain you own in Brevo and authenticate it by publishing the DNS records Brevo provides. Then create and verify a sender address on that domain (for example, `auth@yourdomain.com`). Do not use a free Gmail, Yahoo, or Outlook address as the sender: recipient providers may block or reject mail that does not meet their sender-authentication requirements.
3. In **Settings → SMTP & API**, create an API key. Keep it private; it is a server secret.
4. Enable transactional SMS in Brevo. Buy SMS credits and configure the required sender identity for your destination countries. SMS credits are sold separately; the Free email plan does not make SMS free. Local sender-ID and registration rules may apply (including India DLT requirements).
5. In Render, open the AgentHive web service and add these environment variables:

   | Variable | Value |
   | --- | --- |
   | `BREVO_API_KEY` | The Brevo API key |
   | `BREVO_SENDER_EMAIL` | The verified sender email address |
   | `BREVO_SENDER_NAME` | A short name such as `AgentHive` |
   | `BREVO_SMS_SENDER` | Your approved alphanumeric sender (1–11 letters/numbers) |
   | `OTP_SEND_RATE_PER_15_MIN` | Optional; defaults to `10` requests per source IP |
   | `OTP_VERIFY_RATE_PER_15_MIN` | Optional; defaults to `30` code checks per source IP |

6. Save the variables and redeploy/restart the service. The database migration is applied automatically at startup; no manual SQL is needed.
7. Test a new sign-up with an email address you can access and a phone number in international format, including `+` and country code (for example `+919876543210`). Then test **Profile → Email and phone verification** and a password change.

Keep the existing `RESEND_API_KEY` and `EMAIL_FROM` settings if you use Resend for account-deletion messages. They are separate from Brevo authentication OTPs.

## Forgot password

On the sign-in page, **Forgot password?** asks for the email address and sends a six-digit code (subject: "Your AgentHive password reset code"). The person types the code and a new password (twice) and is sent back to sign in. Details that matter:

- It works without being signed in and needs no phone number, so it works for accounts that never added one.
- The page and the API answer the same way for an address with no account (no email is sent), so nobody can use it to check who has an account.
- Five wrong codes cancel the code; asking again needs a wait of 30 seconds (the page counts it down) and at most five codes an hour per address. Asking for a new code makes the earlier one stop working.
- A password that breaks the password rules is refused **before** the code is used, so a typo does not cost a try.
- Success signs the person out everywhere, lifts any sign-in lockout and is written to their recent activity. If they use two-step sign-in, the authenticator code is still required to sign in.
- API: `POST /api/auth/password/forgot` with `{ email }`, then `POST /api/auth/password/reset` with `{ email, challengeId, emailCode, newPassword }`.

## Troubleshooting

- **Codes could not be sent:** check the Render deploy logs for the OTP delivery failure, confirm the API key is active, and verify the sender email and SMS sender in Brevo.
- **Email not received:** check spam, Brevo transactional logs, that transactional email is enabled, and that the sender uses your authenticated domain. A free email-domain address may fail Gmail, Yahoo, or Outlook sender checks.
- **SMS not received:** verify the account has SMS credits, the destination includes its country code, the sender is approved for that country, and any local registration/template requirements are met.
- **"Forgot password" email does not arrive:** the same checks as for sign-up email (below). The page says "If there is an account for…" on purpose, whether or not one exists, so a missing email is also what an address with no account looks like. The server owner can still run `npm run account -- reset-password <email>`.
- **Password change asks to verify contacts:** existing accounts must verify their email and add/verify a phone number once in Profile. This lets password changes require both codes without locking out older accounts.

## Official Brevo references

- [Transactional email API](https://developers.brevo.com/docs/send-a-transactional-email)
- [Transactional SMS API](https://developers.brevo.com/docs/transactional-sms-endpoints)
- [Brevo pricing](https://www.brevo.com/pricing/)
