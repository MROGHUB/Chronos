import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';
import { createAppData, DIRS, sniffExtension } from '../server/appdata.js';

test('bootstrap creates the tree and removes orphaned temp files', () => {
  const appdata = createAppData(tempDir());
  appdata.bootstrap();
  for (const dir of DIRS) assert.ok(fs.statSync(path.join(appdata.base, dir)).isDirectory());
  fs.writeFileSync(path.join(appdata.base, 'data/devices.json.tmp.1.2'), 'partial');
  appdata.bootstrap();
  assert.deepEqual(fs.readdirSync(path.join(appdata.base, 'data')), []);
});

test('atomic write replaces content and leaves no temp file', () => {
  const appdata = createAppData(tempDir());
  appdata.bootstrap();
  appdata.writeJson('data/x.json', { n: 1 });
  appdata.writeJson('data/x.json', { n: 2 });
  assert.deepEqual(appdata.readJson('data/x.json'), { n: 2 });
  assert.deepEqual(fs.readdirSync(path.join(appdata.base, 'data')), ['x.json']);
});

test('a failed rename keeps the previous file intact', (t) => {
  const appdata = createAppData(tempDir());
  appdata.bootstrap();
  appdata.writeJson('data/x.json', { safe: true });
  t.mock.method(fs, 'renameSync', () => { throw new Error('power loss'); });
  assert.throws(() => appdata.writeJson('data/x.json', { safe: false }), /power loss/);
  assert.deepEqual(appdata.readJson('data/x.json'), { safe: true });
  assert.deepEqual(fs.readdirSync(path.join(appdata.base, 'data')), ['x.json']);
});

test('corrupt JSON is reported, never replaced with defaults', () => {
  const appdata = createAppData(tempDir());
  appdata.bootstrap();
  fs.writeFileSync(appdata.resolve('data/x.json'), '{broken');
  assert.throws(() => appdata.readJson('data/x.json', {}), /Corrupt JSON/);
});

test('path traversal and disguised uploads are rejected', () => {
  const appdata = createAppData(tempDir());
  appdata.bootstrap();
  assert.throws(() => appdata.resolve('../escape'), /Invalid path/);
  assert.throws(() => appdata.saveAsset('logos', 't1', Buffer.from('<svg onload=alert(1)></svg>')), /Allowed types/);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
  assert.equal(sniffExtension(png), 'png');
  const name = appdata.saveAsset('logos', 't1', png);
  assert.deepEqual(appdata.listAssets('logos', 't1'), [name]);
  assert.deepEqual(appdata.listAssets('logos', 't2'), []);
  assert.throws(() => appdata.deleteAsset('logos', 't2', name), /not found/);
});

test('health probe succeeds on a writable volume', () => {
  const appdata = createAppData(tempDir());
  appdata.bootstrap();
  assert.equal(appdata.healthProbe().ok, true);
});
