// Copies the built voice gateway to where the website serves it (web/public/downloads/agenthive-gateway.mjs),
// so a person can fetch it from their own AgentHive with one command.
import fs from 'node:fs';
import path from 'node:path';
const from = path.resolve('voice-gateway/dist/agenthive-gateway.mjs');
if (!fs.existsSync(from)) {
  console.error('The gateway is not built. Run "npm run gateway" first.');
  process.exit(1);
}
const out = path.resolve('web/public/downloads');
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(from, path.join(out, 'agenthive-gateway.mjs'));
console.log('Copied the gateway to web/public/downloads/agenthive-gateway.mjs');
