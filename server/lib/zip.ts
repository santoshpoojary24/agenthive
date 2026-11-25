export interface ZipEntryInput {
  path: string;
  content: string | Uint8Array;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d = new Date()): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear());
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const date = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

function cleanEntryPath(raw: string): string {
  const s = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!s || s.startsWith('/') || /^[a-zA-Z]:/.test(s)) return '';
  const segs = s.replace(/^(\.\/)+/, '').split('/').filter(Boolean);
  if (!segs.length || segs.some((seg) => seg === '.' || seg === '..')) return '';
  return segs.join('/');
}

/**
 * Builds a standard uncompressed (STORE + CRC32) PKZIP archive preserving full folder hierarchy.
 * Compatible with Windows Explorer, macOS Archive Utility, Linux unzip, Python zipfile, and browsers.
 */
export function buildZipArchive(entries: ZipEntryInput[], rootFolder?: string): Buffer {
  const { time, date } = dosDateTime();
  const prefix = rootFolder ? cleanEntryPath(rootFolder) : '';
  const dirSet = new Set<string>();
  const normalized: { name: string; data: Buffer; isDir: boolean }[] = [];

  if (prefix) dirSet.add(`${prefix}/`);

  for (const e of entries) {
    const clean = cleanEntryPath(e.path);
    if (!clean || clean === '.' || clean.startsWith('..')) continue;
    const fullName = prefix ? `${prefix}/${clean}` : clean;
    const parts = fullName.split('/');
    for (let i = 1; i < parts.length; i++) {
      dirSet.add(`${parts.slice(0, i).join('/')}/`);
    }
    const buf = typeof e.content === 'string' ? Buffer.from(e.content, 'utf8') : Buffer.from(e.content);
    normalized.push({ name: fullName, data: buf, isDir: false });
  }

  const ordered = [
    ...[...dirSet].sort().map((dir) => ({ name: dir, data: Buffer.alloc(0), isDir: true })),
    ...normalized,
  ];

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const item of ordered) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const sum = item.isDir ? 0 : crc32(item.data);
    const size = item.data.length;
    // UTF-8 filename flag (bit 11 = 0x0800)
    const flags = 0x0800;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed: 2.0
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(0, 8); // compression method: 0 = STORE
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    locals.push(local, item.data);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // version made by: UNIX + 3.0
    central.writeUInt16LE(20, 6); // version needed: 2.0
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(0, 10); // compression method: STORE
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra len
    central.writeUInt16LE(0, 32); // comment len
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attrs
    // external attrs: UNIX directory (040755 << 16 | 0x10) or regular file (0100644 << 16), unsigned 32-bit
    const extAttrs = (item.isDir ? (0o040755 << 16) | 0x10 : 0o100644 << 16) >>> 0;
    central.writeUInt32LE(extAttrs, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centrals.push(central);
    offset += local.length + size;
  }

  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(ordered.length, 8);
  eocd.writeUInt16LE(ordered.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, cdBuf, eocd]);
}

export function safeZipSlug(title: string | null | undefined, fallback = 'agenthive-project'): string {
  const s = String(title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56);
  return s || fallback;
}
