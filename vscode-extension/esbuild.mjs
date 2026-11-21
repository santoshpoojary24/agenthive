// Builds two files: the extension itself (runs inside VS Code) and the chat page script (runs inside the chat tab).
import { build } from 'esbuild';
import fs from 'node:fs';

fs.mkdirSync('dist', { recursive: true });
await build({ entryPoints: ['src/vscode/extension.ts'], bundle: true, platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'], outfile: 'dist/extension.cjs', minify: false, sourcemap: false, logLevel: 'info' });
await build({ entryPoints: ['src/webview/main.ts'], bundle: true, platform: 'browser', format: 'iife', target: 'es2022', outfile: 'dist/webview.js', minify: true, sourcemap: false, logLevel: 'info' });
fs.copyFileSync('src/webview/chat.css', 'dist/webview.css');
