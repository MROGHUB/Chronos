import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { tempDir } from './helpers.js';
import { createAppData } from '../server/appdata.js';
import { migrate, LATEST_SCHEMA } from '../server/migrations.js';
import { listSnapshots, verifyBundle, createBundle, restoreBundle } from '../server/backup.js';

const fresh = () => {
  const appdata = createAppData(tempDir());
  appdata.bootstrap();
  return appdata;
};

test('a new volume is initialized at the latest schema without a backup', () => {
  const appdata = fresh();
  const result = migrate(appdata);
  assert.equal(result.fresh, true);
  assert.equal(result.backup, null);
  assert.equal(appdata.readJson('.schema-version'), LATEST_SCHEMA);
});

test('upgrading v1 data snapshots first, preserves it, and is idempotent', () => {
  const appdata = fresh();
  appdata.writeJson('config/settings.json', { serverName: 'Mine', webhooks: [] });
  appdata.writeJson('config/tenants.json', { tenants: [], users: [], apiKeys: [] });
  appdata.writeJson('data/devices.json', { devices: [{ id: 'd1', name: 'Old' }] });
  appdata.writeJson('data/schedules.json', { alarms: [], dim: {}, playlists: [], clocks: {} });
  appdata.writeJson('.schema-version', 1);

  const result = migrate(appdata);
  assert.match(result.backup, /^pre-migration-v1-/);
  assert.equal(listSnapshots(appdata).length, 1);
  assert.deepEqual(appdata.readJson('data/devices.json').devices[0], { id: 'd1', name: 'Old', group: '', tags: [], profile: {}, kind: 'display', mirrorOf: '' });
  assert.equal(appdata.readJson('config/settings.json').serverName, 'Mine');
  assert.equal(migrate(appdata).backup, null);
  assert.equal(listSnapshots(appdata).length, 1);
});

test('data from a newer release is refused', () => {
  const appdata = fresh();
  appdata.writeJson('.schema-version', LATEST_SCHEMA + 1);
  assert.throws(() => migrate(appdata), /newer than this image/);
});

test('bundles round-trip and tampering is detected', () => {
  const appdata = fresh();
  migrate(appdata);
  const bundle = createBundle(appdata);
  appdata.writeJson('data/devices.json', { devices: [{ id: 'later' }] });
  restoreBundle(appdata, verifyBundle(bundle, LATEST_SCHEMA));
  assert.deepEqual(appdata.readJson('data/devices.json'), { devices: [] });

  const evil = JSON.stringify({ format: 'chronos-backup', schema: 1, files: [{ name: '../../etc/x.json', data: '', sha256: '' }] });
  assert.throws(() => verifyBundle(Buffer.from(evil), LATEST_SCHEMA), /unsafe/);
  assert.throws(() => verifyBundle(Buffer.from('junk'), LATEST_SCHEMA), /Not a readable/);
});
