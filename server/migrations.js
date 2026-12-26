import fs from 'node:fs';
import { writeSnapshot } from './backup.js';
import { log } from './logger.js';
import { DEFAULT_PROFILE } from './validate.js';

// Forward-only and idempotent: each step must be safe to run again after an interrupted boot.
export const MIGRATIONS = [
  {
    version: 1,
    name: 'baseline files',
    up(appdata) {
      const ensure = (rel, value) => {
        if (!fs.existsSync(appdata.resolve(rel))) appdata.writeJson(rel, value);
      };
      ensure('config/settings.json', {
        serverName: 'Chronos', publicUrl: '',
        smtp: { enabled: false, host: '', port: 587, secure: false, user: '', password: '', from: '', to: '' },
        oidc: { enabled: false, issuer: '', clientId: '', clientSecret: '' },
        webhooks: [], defaultProfile: { ...DEFAULT_PROFILE },
      });
      ensure('config/tenants.json', { tenants: [], users: [], apiKeys: [] });
      ensure('data/devices.json', { devices: [] });
      ensure('data/schedules.json', { alarms: [], dim: {}, playlists: [], clocks: {} });
    },
  },
  {
    version: 2,
    name: 'device tags and overrides, audit retention',
    up(appdata) {
      const registry = appdata.readJson('data/devices.json', { devices: [] });
      registry.devices = registry.devices.map((d) => ({
        ...d, group: d.group || '', tags: Array.isArray(d.tags) ? d.tags : [],
        profile: d.profile && typeof d.profile === 'object' ? d.profile : {},
      }));
      appdata.writeJson('data/devices.json', registry);
      const settings = appdata.readJson('config/settings.json', {});
      settings.retention ||= { auditMaxBytes: 5 * 1024 * 1024, auditMaxDays: 90, backups: 14 };
      appdata.writeJson('config/settings.json', settings);
    },
  },
  {
    version: 3,
    name: 'client kinds for Kairos mirroring',
    up(appdata) {
      const registry = appdata.readJson('data/devices.json', { devices: [] });
      registry.devices = registry.devices.map((d) => ({ ...d, kind: d.kind || 'display', mirrorOf: d.mirrorOf || '' }));
      appdata.writeJson('data/devices.json', registry);
    },
  },
];

export const LATEST_SCHEMA = MIGRATIONS.at(-1).version;

export function migrate(appdata) {
  const existing = fs.existsSync(appdata.resolve('config/settings.json'));
  const from = Number(appdata.readJson('.schema-version', 0));
  if (!Number.isInteger(from) || from < 0) throw new Error('.schema-version is not a valid number');
  if (from > LATEST_SCHEMA) {
    throw new Error(`/appdata schema v${from} is newer than this image (v${LATEST_SCHEMA}). Upgrade the image.`);
  }
  if (from === LATEST_SCHEMA) return { from, to: from, backup: null, fresh: false };
  const backup = existing ? writeSnapshot(appdata, `pre-migration-v${from}`, 3) : null;
  for (const step of MIGRATIONS.filter((m) => m.version > from)) {
    step.up(appdata);
    appdata.writeJson('.schema-version', step.version);
    log.info('migration applied', { version: step.version, name: step.name });
  }
  return { from, to: LATEST_SCHEMA, backup, fresh: !existing };
}
