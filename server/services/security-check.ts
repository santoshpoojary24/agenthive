import fs from 'node:fs';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';

export interface SecurityCheck {
  id: string;
  /** ok = fine, warn = worth fixing, bad = fix before real customers use it. */
  level: 'ok' | 'warn' | 'bad';
  title: string;
  detail: string;
  fix?: string;
}

const ORDER = { bad: 0, warn: 1, ok: 2 } as const;

/**
 * Looks at how this server is actually set up, and says in plain words what is safe and what is not. Only checks things
 * the server can really see; it cannot know about the machine around it (firewall, backups, who has the password).
 */
export function runSecurityChecks(config: Config, db: Db, opts: { metaSecretSet?: boolean } = {}): SecurityCheck[] {
  const prod = config.env === 'production';
  const out: SecurityCheck[] = [];
  const add = (c: SecurityCheck) => out.push(c);

  const https = Boolean(config.appUrl?.startsWith('https://'));
  add(
    https
      ? { id: 'https', level: 'ok', title: 'Served over https', detail: 'Everything between the browser and AgentHive is encrypted.' }
      : { id: 'https', level: prod ? 'bad' : 'warn', title: 'Not served over https', detail: 'Without https, passwords and chats can be read by anyone on the network between the person and the server.', fix: 'Put AgentHive behind an https address (Caddy, nginx or a Cloudflare Tunnel) and set APP_URL to it.' },
  );
  add(
    config.cookieSecure
      ? { id: 'cookies', level: 'ok', title: 'Sign-in cookies are locked to https', detail: 'They are never sent over plain http, and other sites cannot read or overwrite them.' }
      : { id: 'cookies', level: prod ? 'bad' : 'warn', title: 'Sign-in cookies can travel over plain http', detail: 'A sign-in cookie sent over http can be stolen on shared Wi-Fi.', fix: 'Set APP_URL to your https address (or COOKIE_SECURE=true).' },
  );

  const secret = config.appSecret;
  const weakSecret = new Set(secret).size < 12 || /^(.)\1+$/.test(secret) || /changeme|password|secret|example/i.test(secret);
  add(
    weakSecret
      ? { id: 'secret', level: 'bad', title: 'APP_SECRET looks guessable', detail: 'This key encrypts every saved password and token. A guessable one makes that encryption pointless.', fix: 'Generate a random one with `openssl rand -base64 48`. Note that changing it means re-connecting your apps.' }
      : { id: 'secret', level: 'ok', title: 'APP_SECRET is long and random', detail: 'Saved passwords, tokens and AI keys are encrypted with it (AES-256-GCM).' },
  );

  if (prod && !config.trustProxy) {
    add({ id: 'proxy', level: 'warn', title: 'Proxy headers are not trusted', detail: 'If AgentHive sits behind a reverse proxy, every visitor looks like the same address, so the per-address sign-in limits would treat all your customers as one person.', fix: 'Behind Caddy, nginx or Cloudflare, set TRUST_PROXY=true. Without a proxy, leave it off.' });
  } else if (config.trustProxy) {
    add({ id: 'proxy', level: 'ok', title: 'Proxy headers are trusted', detail: 'Make sure the server can only be reached through your proxy, or visitors could forge their address.' });
  }

  const users = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n ?? 0;
  add(
    config.allowSignup && users > 1
      ? { id: 'signup', level: 'warn', title: 'Anyone who finds the address can create an account', detail: 'New accounts get their own empty workspace and cannot see yours, but they still use your server and your platform AI key.', fix: 'Set ALLOW_SIGNUP=false once your team has joined. People can still join by invite.' }
      : { id: 'signup', level: 'ok', title: config.allowSignup ? 'Sign-up is open (only you so far)' : 'Sign-up is by invite only', detail: config.allowSignup ? 'You are the only account, so there is nothing to protect yet.' : 'Only people you invite can create an account.' },
  );

  add(
    config.allowPrivateNetwork
      ? { id: 'ssrf', level: prod ? 'warn' : 'ok', title: 'Automations may reach private network addresses', detail: 'The HTTP step and URL import can call things inside your network. Anyone who can build an automation could probe them.', fix: 'Leave ALLOW_PRIVATE_NETWORK_REQUESTS off unless you need it.' }
      : { id: 'ssrf', level: 'ok', title: 'Automations cannot reach your private network', detail: 'The HTTP step and URL import refuse internal addresses, so a workflow cannot be used to probe your network.' },
  );

  if (!config.supabaseDatabaseUrl && process.platform !== 'win32' && config.dbPath !== ':memory:') {
    try {
      const dir = fs.statSync(config.dataDir).mode & 0o077;
      const file = fs.statSync(config.dbPath).mode & 0o077;
      add(
        dir || file
          ? { id: 'files', level: 'warn', title: 'Other users on this machine can read the data folder', detail: 'The database holds your conversations and encrypted credentials.', fix: `Run: chmod 700 ${config.dataDir} && chmod 600 ${config.dbPath}*` }
          : { id: 'files', level: 'ok', title: 'The data folder is private to this account', detail: 'Only the account running AgentHive can read the database.' },
      );
    } catch {
      /* the file may not exist yet */
    }
  }

  const admins = db.all<{ email: string; has2fa: number }>('SELECT email, totp_enabled_at IS NOT NULL AS has2fa FROM users WHERE is_platform_admin = 1');
  const without = admins.filter((a) => !a.has2fa).map((a) => a.email);
  add(
    without.length
      ? { id: 'admin-2fa', level: 'warn', title: 'The server administrator has no two-step sign-in', detail: `${without.join(', ')} can change server-wide settings. A stolen password would be enough to take over.`, fix: 'Open Settings → Your account → Two-step sign-in and turn it on.' }
      : { id: 'admin-2fa', level: 'ok', title: 'The server administrator uses two-step sign-in', detail: 'A stolen password alone is not enough to take over the server.' },
  );

  const metaConns = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM connections WHERE provider IN ('instagram','whatsapp')")?.n ?? 0;
  if (metaConns > 0) {
    add(
      opts.metaSecretSet
        ? { id: 'webhooks', level: 'ok', title: 'Instagram and WhatsApp messages are signature-checked', detail: 'Only messages really sent by Meta are accepted; forged ones are dropped.' }
        : { id: 'webhooks', level: 'bad', title: 'Instagram or WhatsApp is connected but the app secret is missing', detail: 'Without it AgentHive cannot tell a real Meta message from a forged one.', fix: 'Add the Meta app secret in Settings → Server (or in the connect form under More options).' },
    );
  }

  return out.sort((a, b) => ORDER[a.level] - ORDER[b.level]);
}
