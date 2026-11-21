// Copies the newest packaged VS Code extension to where the website serves it (web/public/downloads/agenthive-vscode.vsix).
import fs from 'node:fs';
import path from 'node:path';
const dir = path.resolve('vscode-extension');
const found = fs.readdirSync(dir).filter((f) => f.endsWith('.vsix')).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t)[0];
if (!found) {
  console.error('No .vsix found. Run "npm --prefix vscode-extension run package" first.');
  process.exit(1);
}
const out = path.resolve('web/public/downloads');
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(path.join(dir, found.f), path.join(out, 'agenthive-vscode.vsix'));
console.log(`Copied ${found.f} to web/public/downloads/agenthive-vscode.vsix`);
