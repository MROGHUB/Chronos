// Admin Control Console.
import { h, guard, toast, field, select, download } from '../ui.js';
import { createDevices, uploader, assetOptions } from './devices.js';
import { profileForm, DEVICE_FIELDS, zoneList } from './customizer.js';
import { playChime } from '../audio.js';

const RANK = ['KioskViewer', 'Operator', 'TenantAdmin', 'SuperAdmin'];
const EVENTS = ['device.paired', 'device.online', 'device.offline', 'device.deleted', 'alarm.fired', 'timer.finished', 'backup.restored'];
const MASK = '********';

export function createAdmin(root, { onSession } = {}) {
  let meta = null;
  let me = null;
  let tenantId = '';
  let tab = 'displays';
  let devices = null;
  let socket = null;
  let claim = null;
  let refreshTimer = null;
  let workspaces = [];
  const can = (role) => RANK.indexOf(me?.role) >= RANK.indexOf(role);

  async function api(path, { method = 'GET', body, raw } = {}) {
    const url = new URL(`api/${path}`, document.baseURI);
    if (tenantId) url.searchParams.set('tenantId', tenantId);
    const res = await fetch(url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : raw ? { 'content-type': 'application/octet-stream' } : {},
      body: body ? JSON.stringify(body) : raw,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && me && path !== 'auth/password') {
      me = null;
      socket?.close();
      refresh();
    }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  const table = (headings, rows) => h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, headings.map((t) => h('th', { text: t })))),
    h('tbody', {}, rows.map((cells) => h('tr', {}, cells.map((c) => h('td', {}, c)))))));
  const remove = (path, after) => h('button', { class: 'danger', text: 'Delete', onclick: guard(async () => { if (confirm('Delete this item?')) { await api(path, { method: 'DELETE' }); await after(); } }) });
  const form = (title, controls, submit, label = 'Save') => h('form', { class: 'card', onsubmit: guard(submit) },
    h('h3', { text: title }), h('div', { class: 'form' }, controls), h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit', text: label })));
  const secretOnce = (label, value) => h('div', { class: 'notice' }, h('p', { text: `${label}. Copy it now; it is not shown again.` }), h('code', { text: value }));

  // ---- Login ----
  function loginView() {
    const username = h('input', { autocomplete: 'username', required: true });
    const password = h('input', { type: 'password', autocomplete: 'current-password', required: true });
    root.replaceChildren(h('form', {
      class: 'card login', onsubmit: guard(async () => {
        await api('auth/login', { method: 'POST', body: { username: username.value, password: password.value } });
        await refresh();
      }),
    }, h('h2', { text: 'Admin sign in' }), field('Username', username), field('Password', password),
    h('button', { class: 'primary', type: 'submit', text: 'Sign in' }),
    meta.sso && h('a', { class: 'button', href: 'api/auth/oidc/start', text: 'Sign in with SSO' })));
  }

  // ---- Tabs ----
  async function schedulesTab(body) {
    const data = await api('schedules');
    const reload = () => open('schedules');
    const time = h('input', { type: 'time', required: true });
    const label = h('input', { value: 'Alarm', maxlength: 80 });
    const groupName = h('input', { placeholder: 'All displays' });
    const zone = h('input', { list: zoneList(), placeholder: 'Workspace zone' });
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => ({ d, box: h('input', { type: 'checkbox' }) }));
    const dimOn = h('input', { type: 'checkbox', checked: data.dim.enabled ? true : null });
    const start = h('input', { type: 'time', value: data.dim.start });
    const end = h('input', { type: 'time', value: data.dim.end });
    const level = h('input', { type: 'range', min: 0.1, max: 0.95, step: 0.05, value: data.dim.level });
    const listName = h('input', { maxlength: 60, required: true });
    const items = h('textarea', { rows: 4, value: 'clock 20\nworld 15\ncountdown 10' });
    body.replaceChildren(
      form('New recurring alarm', [field('Time', time), field('Label', label), field('Group', groupName), field('Time zone', zone),
        h('div', { class: 'field' }, 'Days (none = daily)', h('div', {}, days.map((x) => h('label', {}, x.box, ` ${x.d} `))))],
      async () => {
        await api('schedules/alarms', { method: 'POST', body: { time: time.value, label: label.value, group: groupName.value, timeZone: zone.value, days: days.flatMap((x, i) => (x.box.checked ? [i] : [])) } });
        await reload();
      }, 'Add alarm'),
      table(['Time', 'Label', 'Days', 'Group', ''], data.alarms.map((a) => [a.time, a.label, a.days.map((d) => days[d].d).join(' ') || 'Daily', a.group || 'All', remove(`schedules/alarms/${a.id}`, reload)])),
      form('Night dimming', [field('Enabled', dimOn), field('From', start), field('To', end), field('Darkness', level)], async () => {
        await api('schedules/dim', { method: 'PUT', body: { enabled: dimOn.checked, start: start.value, end: end.value, level: Number(level.value) } });
        toast('Dimming saved');
      }),
      form('New slideshow playlist', [field('Name', listName), field('One per line: mode seconds', items)], async () => {
        const parsed = items.value.split('\n').map((l) => l.trim().split(/\s+/)).filter((l) => l.length === 2).map(([mode, seconds]) => ({ mode, seconds: Number(seconds) }));
        await api('schedules/playlists', { method: 'POST', body: { name: listName.value, items: parsed } });
        await reload();
      }, 'Add playlist'),
      table(['Name', 'Sequence', ''], data.playlists.map((p) => [p.name, p.items.map((i) => `${i.mode} ${i.seconds}s`).join(' → '), remove(`schedules/playlists/${p.id}`, reload)])),
    );
  }

  async function workspaceTab(body) {
    const reload = () => open('workspace');
    const { tenants } = await api('tenants');
    const tenant = tenants.find((t) => t.id === (tenantId || me.tenantId));
    const name = h('input', { value: tenant.name, maxlength: 60 });
    const zone = h('input', { list: zoneList(), value: tenant.timeZone });
    const brandName = h('input', { value: tenant.branding.name, maxlength: 60 });
    const accent = h('input', { placeholder: '#7c9cff', value: tenant.branding.accent });
    const logo = select(await assetOptions(api, 'logos', 'None'), tenant.branding.logo);
    const sections = [form('Workspace', [field('Name', name), field('Time zone', zone)], async () => {
      await api('tenant', { method: 'PATCH', body: { name: name.value, timeZone: zone.value } });
      await refresh();
    })];
    sections.push(form('White-label branding', [field('Brand name', brandName), field('Accent color', accent), field('Logo', logo), uploader(api, 'logos', 'Upload logo', reload)], async () => {
        await api('tenant', { method: 'PATCH', body: { branding: { name: brandName.value, accent: accent.value, logo: logo.value } } });
        toast('Branding saved');
      }));

    const username = h('input', { required: true, minlength: 3 });
    const password = h('input', { type: 'password', required: true, minlength: 10, autocomplete: 'new-password' });
    const grantable = RANK.slice(0, RANK.indexOf(me.role) + 1);
    const userRole = select(grantable, 'Operator');
    const { users } = await api('users');
    sections.push(form('Add user', [field('Username or email', username), field('Password (10+ characters)', password), field('Role', userRole)], async () => {
      await api('users', { method: 'POST', body: { username: username.value, password: password.value, role: userRole.value } });
      await reload();
    }, 'Add user'), table(['User', 'Role', ''], users.map((u) => [u.username, u.role, remove(`users/${u.id}`, reload)])));

    const keyName = h('input', { required: true });
    const keyRole = select(grantable, 'Operator');
    const keyOut = h('div');
    const { keys } = await api('apikeys');
    sections.push(form('New API key', [field('Name', keyName), field('Role', keyRole)], async () => {
      const { token } = await api('apikeys', { method: 'POST', body: { name: keyName.value, role: keyRole.value } });
      keyOut.replaceChildren(secretOnce('API key created', token));
    }, 'Create key'), keyOut, table(['Name', 'Role', 'Created', ''], keys.map((k) => [k.name, k.role, new Date(k.createdAt).toLocaleDateString(), remove(`apikeys/${k.id}`, reload)])));

    if (can('SuperAdmin')) {
      const newName = h('input', { required: true, maxlength: 60 });
      sections.push(form('New workspace (client or site)', [field('Name', newName)], async () => {
        await api('tenants', { method: 'POST', body: { name: newName.value } });
        await refresh();
      }, 'Create'), table(['Workspace', ''], tenants.map((t) => [t.name, remove(`tenants/${t.id}`, async () => { tenantId = ''; await refresh(); })])));
    }

    const current = h('input', { type: 'password', autocomplete: 'current-password', required: true });
    const next = h('input', { type: 'password', autocomplete: 'new-password', minlength: 10, required: true });
    sections.push(form('Change my password', [field('Current', current), field('New (10+ characters)', next)], async () => {
      await api('auth/password', { method: 'POST', body: { current: current.value, next: next.value } });
      current.value = '';
      next.value = '';
      toast('Password changed');
    }));
    body.replaceChildren(...sections);
  }

  async function serverTab(body) {
    const reload = () => open('server');
    const { settings } = await api('settings');
    const serverName = h('input', { value: settings.serverName });
    const publicUrl = h('input', { type: 'url', value: settings.publicUrl, placeholder: 'https://clock.example.com' });
    const defaults = profileForm(DEVICE_FIELDS.filter(([k]) => !['playlistId', 'backgroundImage', 'chime'].includes(k)), settings.defaultProfile);
    const smtp = settings.smtp;
    const s = {
      enabled: h('input', { type: 'checkbox', checked: smtp.enabled ? true : null }), secure: h('input', { type: 'checkbox', checked: smtp.secure ? true : null }),
      host: h('input', { value: smtp.host }), port: h('input', { type: 'number', value: smtp.port }), user: h('input', { value: smtp.user }),
      password: h('input', { type: 'password', value: smtp.password, autocomplete: 'off' }), from: h('input', { value: smtp.from }), to: h('input', { value: smtp.to }),
    };
    const sections = [
      form('General', [field('Server name', serverName), field('Public URL', publicUrl)], async () => {
        await api('settings', { method: 'PATCH', body: { serverName: serverName.value, publicUrl: publicUrl.value } });
        toast('Saved');
      }),
      form('Global display defaults', [defaults.node], async () => {
        await api('settings', { method: 'PATCH', body: { defaultProfile: defaults.changed() } });
        toast('Defaults saved');
      }),
      form('Email alerts (display offline)', [field('Enabled', s.enabled), field('TLS on connect', s.secure), field('SMTP host', s.host), field('Port', s.port),
        field('User', s.user), field('Password', s.password), field('From', s.from), field('To', s.to)], async () => {
        await api('settings', { method: 'PATCH', body: { smtp: { enabled: s.enabled.checked, secure: s.secure.checked, host: s.host.value, port: Number(s.port.value), user: s.user.value, password: s.password.value === MASK ? MASK : s.password.value, from: s.from.value, to: s.to.value } } });
        toast('Saved');
      }),
      h('div', { class: 'row' }, h('button', { text: 'Send test email', onclick: guard(async () => { await api('smtp/test', { method: 'POST' }); toast('Sent'); }) })),
    ];
    {
      const url = h('input', { type: 'url', required: true });
      const format = select(['json', 'slack', 'pagerduty'], 'json');
      const routingKey = h('input', { placeholder: 'PagerDuty only' });
      const boxes = EVENTS.map((e) => ({ e, box: h('input', { type: 'checkbox', checked: true }) }));
      const out = h('div');
      sections.push(form('New webhook', [field('URL (Home Assistant, Slack, PagerDuty)', url), field('Format', format), field('Routing key', routingKey),
        h('div', { class: 'field' }, 'Events', boxes.map((b) => h('label', {}, b.box, ` ${b.e}`)))], async () => {
        const { secret } = await api('webhooks', { method: 'POST', body: { url: url.value, format: format.value, routingKey: routingKey.value, events: boxes.filter((b) => b.box.checked).map((b) => b.e) } });
        out.replaceChildren(secretOnce('Webhook signing secret', secret));
      }, 'Add webhook'), out,
      table(['URL', 'Format', 'Events', ''], settings.webhooks.map((w) => [w.url, w.format, w.events.join(', '), remove(`webhooks/${w.id}`, reload)])),
      h('div', { class: 'row' }, h('button', { text: 'Refresh list', onclick: reload }),
        h('button', { text: 'Send test event', onclick: guard(async () => { const r = await api('webhooks/test', { method: 'POST' }); toast(`Delivered ${r.delivered} of ${r.total}`); }) })));
    }
    {
      const enabled = h('input', { type: 'checkbox', checked: settings.oidc.enabled ? true : null });
      const issuer = h('input', { type: 'url', value: settings.oidc.issuer });
      const clientId = h('input', { value: settings.oidc.clientId });
      const clientSecret = h('input', { type: 'password', value: settings.oidc.clientSecret, autocomplete: 'off' });
      sections.push(form('Single sign-on (OIDC)', [field('Enabled', enabled), field('Issuer URL', issuer), field('Client ID', clientId), field('Client secret', clientSecret)], async () => {
        await api('settings', { method: 'PATCH', body: { oidc: { enabled: enabled.checked, issuer: issuer.value, clientId: clientId.value, clientSecret: clientSecret.value } } });
        toast('Saved');
      }), h('p', { class: 'muted', text: 'Redirect URI: <public URL>/api/auth/oidc/callback. Usernames must match the identity email.' }));
    }

    const found = h('div');
    sections.push(h('article', { class: 'card' }, h('h3', { text: 'Cast device discovery' }), h('button', {
      text: 'Scan the network', onclick: guard(async () => {
        const result = await api('cast/discover');
        found.replaceChildren(result.supported
          ? table(['Name', 'Model', 'Address'], result.devices.map((d) => [d.name, d.model, d.address]))
          : h('p', { class: 'muted', text: result.reason }));
        if (result.supported && !result.devices.length) found.append(h('p', { class: 'muted', text: 'No devices answered.' }));
      }),
    }), found));
    body.replaceChildren(...sections.filter(Boolean));
  }

  async function auditTab(body) {
    const { entries } = await api('audit');
    body.replaceChildren(
      h('div', { class: 'row' }, h('button', { text: 'Refresh', onclick: () => open('audit') }),
        h('button', { text: 'Export JSON', onclick: () => download('audit.json', JSON.stringify(entries, null, 2), 'application/json') })),
      table(['Time', 'Actor', 'Action', 'Detail'], entries.map((e) => [new Date(e.ts).toLocaleString(), e.actor, e.action, h('code', { text: JSON.stringify(e.detail) })])),
    );
  }

  async function backupTab(body) {
    const { snapshots } = await api('backup/list');
    const file = h('input', { type: 'file', accept: '.gz,.json', 'aria-label': 'Snapshot file' });
    const report = h('div');
    const restore = h('button', { class: 'danger', text: 'Restore', disabled: true });
    file.addEventListener('change', () => { restore.disabled = true; report.replaceChildren(); });
    restore.addEventListener('click', guard(async () => {
      if (!confirm('Replace all current data with this snapshot? A safety snapshot is taken first.')) return;
      const result = await api('backup/restore', { method: 'POST', raw: file.files[0] });
      toast(`Restored ${result.restored} files`);
      tenantId = '';
      await refresh();
    }));
    const verify = guard(async () => {
      if (!file.files[0]) throw new Error('Choose a snapshot file first');
      restore.disabled = true;
      const result = await api('backup/verify', { method: 'POST', raw: file.files[0] });
      restore.disabled = false;
      report.replaceChildren(h('p', { text: `Valid snapshot from ${result.createdAt}, schema v${result.schema}, ${result.files.length} files. Nothing has been changed.` }),
        table(['File', 'Bytes'], result.files.map((f) => [f.name, String(f.bytes)])));
    });
    body.replaceChildren(
      h('div', { class: 'row' },
        h('a', { class: 'button', href: 'api/backup/export', text: 'Export full snapshot (.json.gz)' }),
        h('button', { text: 'Snapshot now', onclick: guard(async () => { await api('backup/snapshot', { method: 'POST' }); await open('backup'); }) })),
      h('p', { class: 'muted', text: 'Snapshots contain password hashes and integration secrets. Store them securely.' }),
      h('article', { class: 'card' }, h('h3', { text: 'Verify and restore' }), h('div', { class: 'row' }, file, h('button', { text: 'Verify (dry run)', onclick: verify }), restore), report),
      h('h3', { text: 'Stored in /appdata/backups' }),
      table(['Snapshot', 'Size', 'Created'], snapshots.map((s) => [h('a', { href: `api/backup/download/${s.name}`, text: s.name }), `${Math.ceil(s.bytes / 1024)} KB`, new Date(s.createdAt).toLocaleString()])),
    );
  }

  const TABS = [
    ['displays', 'Displays', 'KioskViewer'], ['schedules', 'Schedules', 'Operator'], ['workspace', 'Workspace and users', 'TenantAdmin'],
    ['server', 'Server', 'SuperAdmin'], ['audit', 'Audit log', 'TenantAdmin'], ['backup', 'Storage and backup', 'SuperAdmin'],
  ];
  const ADMIN_TABS = ['workspace', 'server', 'audit'];
  const renderers = { schedules: schedulesTab, workspace: workspaceTab, server: serverTab, audit: auditTab, backup: backupTab };
  let body = h('div');

  async function open(name) {
    tab = name;
    const heading = root.querySelector('h2');
    if (heading) heading.textContent = ADMIN_TABS.includes(name) ? 'Admin console' : TABS.find(([id]) => id === name)[1];
    const bar = root.querySelector('.tabs');
    // Displays, schedules and backups have their own top-level tabs.
    if (bar) bar.hidden = !ADMIN_TABS.includes(name);
    for (const b of root.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
    if (name === 'displays') {
      body.replaceChildren(devices.node);
      await devices.render();
    } else await renderers[name](body);
  }

  function connect() {
    socket?.close();
    const url = new URL('ws', document.baseURI);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    socket = ws;
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'ring' && msg.play) {
        toast(`${msg.label} · ${msg.name}`);
        playChime(msg);
      } else if ((msg.type === 'presence' || msg.type === 'changed') && tab === 'displays' && !document.querySelector('dialog[open]')) {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
          // Do not rebuild the list while someone is typing in it.
          if (!devices.node.contains(document.activeElement) || document.activeElement.tagName === 'BUTTON') devices.render().catch(() => {});
        }, 400);
      }
    });
    ws.addEventListener('close', () => { if (socket === ws && me) setTimeout(() => socket === ws && me && connect(), 3000); });
  }

  async function refresh() {
    if (!meta) {
      root.replaceChildren(h('h2', { text: 'Admin console' }), h('p', { text: 'The admin console needs the Chronos server (Docker). This copy is running in local mode.' }));
      return;
    }
    try {
      const data = await api('auth/me');
      me = data.user;
    } catch {
      me = null;
      onSession?.();
      loginView();
      return;
    }
    const { tenants } = await api('tenants');
    devices = createDevices(api, me.role);
    devices.setClaim(claim);
    workspaces = tenants;
    body = h('div');
    root.replaceChildren(
      h('div', { class: 'device-head' }, h('h2', { text: TABS.find(([id]) => id === tab)?.[1] || 'Admin console' })),
      h('div', { class: 'tabs', role: 'tablist' }, TABS.filter(([id, , role]) => ADMIN_TABS.includes(id) && can(role)).map(([id, label]) => h('button', { role: 'tab', 'data-tab': id, text: label, onclick: guard(() => open(id)) }))),
      body,
    );
    connect();
    onSession?.();
    await open(TABS.some(([id, , role]) => id === tab && can(role)) ? tab : 'displays');
  }

  setInterval(() => devices?.tick(), 500);

  return {
    api,
    refresh: (name) => {
      if (name) tab = name;
      return refresh().catch((err) => toast(err.message, 'error'));
    },
    session: () => (me ? { user: me, workspaces, tenantId: tenantId || me.tenantId, meta, canOperate: can('Operator'), canAdmin: can('TenantAdmin') } : null),
    setWorkspace: async (id) => { tenantId = id; await refresh(); },
    signOut: async () => {
      await api('auth/logout', { method: 'POST' });
      me = null;
      socket?.close();
      await refresh();
    },
    setServer: (value, code) => { meta = value; claim = code; },
  };
}
