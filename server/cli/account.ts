// Recovery for someone locked out. Needs shell access to the server, which already means full control of the data.
//   npm run account -- reset-2fa someone@example.com        turn off their two-step sign-in (they can set it up again)
//   npm run account -- reset-password someone@example.com   give them a new temporary password and sign them out everywhere
// In Docker:  docker compose exec agenthive node dist/server/account.js reset-2fa someone@example.com
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.ts';
import { openDb } from '../db/index.ts';
import { hashPassword, randomToken } from '../lib/crypto.ts';
import { LoginGuard } from '../services/login-guard.ts';

const [command, rawEmail] = process.argv.slice(2);
const email = (rawEmail ?? '').trim().toLowerCase();
const usage = () => {
  console.error('Usage:\n  account reset-2fa <email>\n  account reset-password <email>');
  process.exit(1);
};
if (!email || (command !== 'reset-2fa' && command !== 'reset-password')) usage();

const config = loadConfig();
if (!config.supabaseDatabaseUrl && !fs.existsSync(config.dbPath)) {
  const file = path.resolve(config.dbPath);
  console.error(`No database found at ${file}. Set DATA_DIR to the folder the server uses.`);
  process.exit(1);
}
const db = openDb(config.dbPath, config.supabaseDatabaseUrl);
const user = db.get<{ id: string; name: string }>('SELECT id, name FROM users WHERE email = ?', email);
if (!user) {
  console.error(`No account with the address ${email}.`);
  db.close();
  process.exit(1);
}
// Also lift any "too many wrong passwords" wait on this account.
const clearLocks = () => {
  for (const key of [LoginGuard.key('acct', email), LoginGuard.key('mfa', user.id)]) db.run('DELETE FROM login_attempts WHERE key = ?', key);
};

if (command === 'reset-2fa') {
  db.run('UPDATE users SET totp_secret_enc = NULL, totp_enabled_at = NULL, totp_last_step = 0 WHERE id = ?', user.id);
  db.run('DELETE FROM recovery_codes WHERE user_id = ?', user.id);
  db.run('DELETE FROM login_challenges WHERE user_id = ?', user.id);
  db.run('DELETE FROM sessions WHERE user_id = ?', user.id);
  clearLocks();
  console.log(`Two-step sign-in is off for ${user.name} <${email}>, and every device was signed out. They can sign in with their password and set it up again.`);
} else {
  // Long and random, shown once. They should change it as soon as they are in.
  const temporary = `${randomToken(9)}-${randomToken(9)}`;
  db.run('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?', await hashPassword(temporary), new Date().toISOString(), user.id);
  db.run('DELETE FROM sessions WHERE user_id = ?', user.id);
  db.run('DELETE FROM login_challenges WHERE user_id = ?', user.id);
  clearLocks();
  console.log(`New temporary password for ${user.name} <${email}> (every device was signed out):\n\n  ${temporary}\n\nGive it to them privately and ask them to change it in Settings → Your account. If they use two-step sign-in they still need their codes; use reset-2fa if those are lost too.`);
}
db.close();
