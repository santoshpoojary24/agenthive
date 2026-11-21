// Gets the AgentHive server ready to ship inside the desktop app: the compiled server, the website, and only the packages the
// server needs at run time. Run it from the desktop folder after "npm run build" in the project folder.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const here = path.resolve(import.meta.dirname, '..');
const repo = path.resolve(here, '..');
const out = path.join(here, 'resources', 'server');
const must = (p, hint) => {
  if (!fs.existsSync(p)) {
    console.error(`Missing ${path.relative(repo, p)}. ${hint}`);
    process.exit(1);
  }
};
must(path.join(repo, 'dist', 'server', 'index.js'), 'Run "npm run build" in the project folder first.');
must(path.join(repo, 'dist', 'web', 'index.html'), 'Run "npm run build" in the project folder first.');

// The packages the server bundle loads at run time (everything else is already inside the bundle or is only for the website).
const RUNTIME = ['express', 'helmet', 'ws', 'zod', '@google/genai'];
const bundle = fs.readFileSync(path.join(repo, 'dist', 'server', 'index.js'), 'utf8');
const found = [...bundle.matchAll(/^import\s[^"'\n]*?from\s*["']([^"']+)["']/gm), ...bundle.matchAll(/^import\s*["']([^"']+)["']/gm), ...bundle.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)];
const used = new Set(found.map((m) => m[1]).filter((m) => !m.startsWith('node:') && !m.startsWith('.') && !m.startsWith('/')));
const unknown = [...used].filter((m) => !RUNTIME.includes(m) && !RUNTIME.some((r) => m.startsWith(`${r}/`)));
if (unknown.length) {
  console.error(`The server now loads packages this script does not know about: ${unknown.join(', ')}. Add them to RUNTIME in scripts/stage-server.mjs.`);
  process.exit(1);
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'dist', 'server'), { recursive: true });
for (const f of fs.readdirSync(path.join(repo, 'dist', 'server'))) if (f.endsWith('.js')) fs.copyFileSync(path.join(repo, 'dist', 'server', f), path.join(out, 'dist', 'server', f));
fs.cpSync(path.join(repo, 'dist', 'web'), path.join(out, 'dist', 'web'), { recursive: true });

const rootPkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
const dependencies = {};
for (const name of RUNTIME) {
  const installed = path.join(repo, 'node_modules', ...name.split('/'), 'package.json');
  dependencies[name] = fs.existsSync(installed) ? JSON.parse(fs.readFileSync(installed, 'utf8')).version : rootPkg.dependencies[name];
}
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: 'agenthive-server', version: rootPkg.version ?? '1.0.0', private: true, type: 'module', engines: rootPkg.engines, dependencies }, null, 2));

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
execFileSync(npm, ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock'], { cwd: out, stdio: 'inherit', shell: process.platform === 'win32' });
// The server must be able to load every package it needs from where it will live.
execFileSync(process.execPath, ['--input-type=module', '-e', `${RUNTIME.map((m) => `await import(${JSON.stringify(m)});`).join(' ')} console.log('server packages load: ok');`], { cwd: path.join(out, 'dist', 'server'), stdio: 'inherit' });
console.log(`Staged the server in ${path.relative(repo, out)}`);
