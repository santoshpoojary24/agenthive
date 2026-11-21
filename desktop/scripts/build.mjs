// Bundles the main process and the preload script, and copies the app's own pages next to them.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'dist');
fs.rmSync(out, { recursive: true, force: true });
const common = { bundle: true, platform: 'node', target: 'node22', format: 'cjs', external: ['electron'], sourcemap: false, legalComments: 'none', logLevel: 'info' };
await build({ ...common, entryPoints: [path.join(root, 'src/main.ts')], outfile: path.join(out, 'main.js') });
await build({ ...common, entryPoints: [path.join(root, 'src/preload.ts')], outfile: path.join(out, 'preload.js') });
fs.cpSync(path.join(root, 'renderer'), path.join(out, 'renderer'), { recursive: true });
console.log('desktop build done');
