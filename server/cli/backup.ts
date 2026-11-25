// Online, consistent snapshot of the database (safe while the server is running).
//   npm run backup                 -> ./data/backups/agenthive-<timestamp>.db
//   npm run backup -- /some/file.db
//   npm run backup -- --retain 14  (keeps the 14 newest agenthive-*.db snapshots in ./data/backups)
// Restore: stop the server, copy the snapshot over <DATA_DIR>/agenthive.db (delete the -wal/-shm files), start again.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from '../lib/sqlite.ts';

if (process.env.SUPABASE_DB_URL) {
  console.error('This command backs up SQLite only. Use Supabase database backups or export for a Supabase deployment.');
  process.exit(1);
}
const args = process.argv.slice(2);
let outArg: string | undefined;
let retainCount = Number(process.env.BACKUP_RETAIN_COUNT || 0);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--retain' && args[i + 1]) {
    retainCount = Number(args[++i]);
  } else if (!args[i]!.startsWith('-')) {
    outArg = args[i];
  }
}
const dataDir = path.resolve(process.env.DATA_DIR || './data');
const source = path.join(dataDir, 'agenthive.db');
if (!fs.existsSync(source)) {
  console.error(`No database found at ${source}. Set DATA_DIR to the folder the server uses.`);
  process.exit(1);
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupsDir = path.join(dataDir, 'backups');
const target = path.resolve(outArg || path.join(backupsDir, `agenthive-${stamp}.db`));
fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
if (fs.existsSync(target)) {
  console.error(`Refusing to overwrite ${target}.`);
  process.exit(1);
}
const db = new DatabaseSync(source, { readOnly: true });
try {
  db.exec('PRAGMA busy_timeout = 10000');
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
} finally {
  db.close();
}
fs.chmodSync(target, 0o600);
const check = new DatabaseSync(target, { readOnly: true });
const ok = (check.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
check.close();
if (ok !== 'ok') {
  console.error(`Backup written to ${target} but the integrity check said: ${ok}`);
  process.exit(2);
}
if (!outArg && Number.isInteger(retainCount) && retainCount > 0 && fs.existsSync(backupsDir)) {
  const files = fs
    .readdirSync(backupsDir)
    .filter((f) => /^agenthive-.*\.db$/.test(f))
    .sort()
    .reverse();
  for (const stale of files.slice(retainCount)) {
    fs.rmSync(path.join(backupsDir, stale), { force: true });
  }
}
console.log(`Backup written and verified: ${target} (${(fs.statSync(target).size / 1024).toFixed(0)} KB)`);
console.log('Keep a copy of APP_SECRET too: stored app credentials cannot be decrypted without it.');
