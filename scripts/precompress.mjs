// Makes a Brotli (.br) and gzip (.gz) copy of every text file in dist/web, once, at build time.
// The server sends these directly, so visitors download roughly a quarter of the size and the server does no compressing.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const root = path.resolve(process.argv[2] ?? 'dist/web');
const exts = new Set(['.js', '.mjs', '.css', '.svg', '.json', '.webmanifest', '.html']);
let files = 0;
let before = 0;
let after = 0;

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (exts.has(path.extname(entry.name).toLowerCase())) pack(full);
  }
}

function pack(file) {
  const data = fs.readFileSync(file);
  if (data.length < 1024) return;
  const br = zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length } });
  const gz = zlib.gzipSync(data, { level: 9 });
  fs.writeFileSync(file + '.br', br);
  fs.writeFileSync(file + '.gz', gz);
  files++;
  before += data.length;
  after += br.length;
}

if (!fs.existsSync(root)) {
  console.error(`precompress: ${root} does not exist`);
  process.exit(1);
}
walk(root);
console.log(`precompress: ${files} files, ${(before / 1024).toFixed(0)} KB -> ${(after / 1024).toFixed(0)} KB with Brotli`);
