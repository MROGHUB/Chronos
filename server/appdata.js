import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './validate.js';

export const DIRS = ['config', 'data', 'assets/backgrounds', 'assets/logos', 'assets/chimes', 'backups'];
export const ASSET_KINDS = {
  backgrounds: { exts: ['png', 'jpg', 'webp', 'gif'], maxBytes: 8 * 1024 * 1024 },
  logos: { exts: ['png', 'jpg', 'webp', 'ico'], maxBytes: 1024 * 1024 },
  chimes: { exts: ['mp3', 'wav', 'ogg'], maxBytes: 3 * 1024 * 1024 },
};

/** Identifies a file by magic bytes; the client-supplied name and MIME type are never trusted. */
export function sniffExtension(buf) {
  const ascii = (a, b) => buf.subarray(a, b).toString('latin1');
  if (buf.length < 12) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
  if (ascii(0, 4) === 'OggS') return 'ogg';
  if (ascii(0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return 'mp3';
  if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return 'ico';
  return null;
}

export function createAppData(root) {
  const base = path.resolve(root);

  function resolve(...parts) {
    const full = path.resolve(base, ...parts);
    if (full !== base && !full.startsWith(base + path.sep)) throw new HttpError(400, 'Invalid path');
    return full;
  }

  function bootstrap() {
    for (const dir of DIRS) fs.mkdirSync(resolve(dir), { recursive: true });
    // Remove temp files orphaned by a crash between write and rename.
    for (const dir of ['.', ...DIRS]) {
      for (const name of fs.readdirSync(resolve(dir))) {
        if (/\.tmp\.\d+\.\d+/.test(name)) fs.rmSync(resolve(dir, name), { force: true });
      }
    }
  }

  /** temp file in the same directory, fsync, rename, fsync directory. */
  function writeFileAtomic(rel, data, mode = 0o600) {
    const target = resolve(rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp.${process.pid}.${Date.now()}${crypto.randomInt(1000, 9999)}`;
    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', mode);
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmp, target);
    } catch (err) {
      if (fd !== undefined) fs.closeSync(fd);
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    try {
      const dirFd = fs.openSync(path.dirname(target), 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch {
      // Some network and Windows filesystems do not support directory fsync.
    }
  }

  const writeJson = (rel, value) => writeFileAtomic(rel, `${JSON.stringify(value, null, 2)}\n`);

  function readJson(rel, fallback) {
    let text;
    try {
      text = fs.readFileSync(resolve(rel), 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return fallback;
      throw err;
    }
    try {
      return JSON.parse(text);
    } catch {
      // Never silently replace a damaged file with defaults: that would destroy data.
      throw new Error(`Corrupt JSON in ${rel}. Restore it from /appdata/backups before starting.`);
    }
  }

  function healthProbe() {
    const rel = `.health.${process.pid}`;
    const token = crypto.randomUUID();
    try {
      writeFileAtomic(rel, token);
      const ok = fs.readFileSync(resolve(rel), 'utf8') === token;
      fs.rmSync(resolve(rel), { force: true });
      return { ok };
    } catch (err) {
      return { ok: false, error: err.code || err.message };
    }
  }

  function saveAsset(kind, tenantId, buffer) {
    const rules = ASSET_KINDS[kind];
    if (!rules) throw new HttpError(404, 'Unknown asset kind');
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new HttpError(400, 'Empty upload');
    if (buffer.length > rules.maxBytes) throw new HttpError(413, `File exceeds ${rules.maxBytes} bytes`);
    const ext = sniffExtension(buffer);
    if (!ext || !rules.exts.includes(ext)) throw new HttpError(415, `Allowed types: ${rules.exts.join(', ')}`);
    const name = `${tenantId}_${crypto.randomBytes(8).toString('hex')}.${ext}`;
    writeFileAtomic(path.join('assets', kind, name), buffer, 0o644);
    return name;
  }

  const listAssets = (kind, tenantId) => fs.readdirSync(resolve('assets', kind))
    .filter((n) => n.startsWith(`${tenantId}_`) && !n.includes('.tmp.'));

  function deleteAsset(kind, tenantId, name) {
    if (!ASSET_KINDS[kind] || !listAssets(kind, tenantId).includes(name)) throw new HttpError(404, 'Asset not found');
    fs.rmSync(resolve('assets', kind, name));
  }

  return { base, resolve, bootstrap, writeFileAtomic, writeJson, readJson, healthProbe, saveAsset, listAssets, deleteAsset };
}
