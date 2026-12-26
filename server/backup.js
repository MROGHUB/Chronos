import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { HttpError } from './validate.js';

const FORMAT = 'chronos-backup';
const ALLOWED = /^(\.schema-version|(config|data)\/[A-Za-z0-9._-]+\.(json|jsonl)|assets\/(backgrounds|logos|chimes)\/[A-Za-z0-9_-]+\.[a-z0-9]{2,4})$/;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function walk(appdata, rel, out) {
  const full = appdata.resolve(rel);
  if (!fs.existsSync(full)) return;
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) walk(appdata, child, out);
    else if (entry.isFile() && ALLOWED.test(child)) out.push(child);
  }
}

function collect(appdata) {
  const files = fs.existsSync(appdata.resolve('.schema-version')) ? ['.schema-version'] : [];
  for (const dir of ['config', 'data', 'assets']) walk(appdata, dir, files);
  return files;
}

/** Gzipped JSON bundle of everything under /appdata except backups. */
export function createBundle(appdata) {
  const files = collect(appdata).map((name) => {
    const buf = fs.readFileSync(appdata.resolve(name));
    return { name, sha256: sha(buf), data: buf.toString('base64') };
  });
  const schema = Number(appdata.readJson('.schema-version', 0));
  return zlib.gzipSync(JSON.stringify({ format: FORMAT, createdAt: new Date().toISOString(), schema, files }));
}

export function writeSnapshot(appdata, label, keep = 14) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${label}-${stamp}.json.gz`;
  appdata.writeFileAtomic(path.join('backups', name), createBundle(appdata));
  const same = listSnapshots(appdata).filter((s) => s.name.startsWith(`${label}-`));
  for (const old of same.slice(keep)) fs.rmSync(appdata.resolve('backups', old.name), { force: true });
  return name;
}

export function listSnapshots(appdata) {
  return fs.readdirSync(appdata.resolve('backups'))
    .filter((n) => n.endsWith('.json.gz'))
    .map((name) => {
      const st = fs.statSync(appdata.resolve('backups', name));
      return { name, bytes: st.size, createdAt: st.mtime.toISOString() };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Validates every entry before anything is touched. Accepts gzip or plain JSON. */
export function verifyBundle(buffer, maxSchema) {
  let bundle;
  try {
    const raw = buffer[0] === 0x1f && buffer[1] === 0x8b
      ? zlib.gunzipSync(buffer, { maxOutputLength: 400 * 1024 * 1024 })
      : buffer;
    bundle = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Not a readable backup bundle');
  }
  if (bundle?.format !== FORMAT || !Array.isArray(bundle.files)) throw new HttpError(400, 'Unrecognized backup format');
  if (!Number.isInteger(bundle.schema) || bundle.schema > maxSchema) {
    throw new HttpError(400, 'Backup was made by a newer version');
  }
  const seen = new Set();
  const files = bundle.files.map((f) => {
    if (typeof f?.name !== 'string' || !ALLOWED.test(f.name) || f.name.includes('..') || seen.has(f.name)) {
      throw new HttpError(400, 'Backup contains an unsafe or duplicate file name');
    }
    seen.add(f.name);
    const data = Buffer.from(String(f.data), 'base64');
    if (sha(data) !== f.sha256) throw new HttpError(400, `Checksum mismatch: ${f.name}`);
    if (f.name.endsWith('.json')) {
      try { JSON.parse(data.toString('utf8')); } catch { throw new HttpError(400, `Invalid JSON: ${f.name}`); }
    }
    return { name: f.name, data };
  });
  for (const required of ['config/settings.json', 'config/tenants.json', 'data/devices.json']) {
    if (!seen.has(required)) throw new HttpError(400, `Backup is missing ${required}`);
  }
  return { createdAt: bundle.createdAt, schema: bundle.schema, files };
}

export function restoreBundle(appdata, verified) {
  const safety = writeSnapshot(appdata, 'pre-restore', 5);
  const incoming = new Set(verified.files.map((f) => f.name));
  for (const f of verified.files) appdata.writeFileAtomic(f.name, f.data);
  for (const name of collect(appdata)) if (!incoming.has(name)) fs.rmSync(appdata.resolve(name), { force: true });
  appdata.writeJson('.schema-version', verified.schema);
  return safety;
}
