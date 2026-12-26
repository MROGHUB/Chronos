// Display registry: live previews, pairing, per-device profiles, quick and bulk actions.
import { h, guard, toast, openModal, field, select, announce } from '../ui.js';
import { now } from '../state.js';
import { createFace } from './clock.js';
import { profileForm, DEVICE_FIELDS } from './customizer.js';
import { showQr } from './cast.js';
import { formatDuration, elapsedMs, remainingMs } from '../time-engine.js';

export async function assetOptions(api, kind, none) {
  const { files } = await api(`assets/${kind}`);
  return [['', none], ...files.map((f) => [f, f])];
}

export function uploader(api, kind, label, done) {
  const input = h('input', { type: 'file', 'aria-label': label });
  input.addEventListener('change', guard(async () => {
    const file = input.files[0];
    if (!file) return;
    const { name } = await api(`assets/${kind}`, { method: 'POST', raw: file });
    toast(`Uploaded ${name}`);
    await done(name);
  }));
  return field(label, input);
}

export function createDevices(api, role) {
  const node = h('div');
  const faces = [];
  const can = (minimum) => ['KioskViewer', 'Operator', 'TenantAdmin', 'SuperAdmin'].indexOf(role) >= ['KioskViewer', 'Operator', 'TenantAdmin', 'SuperAdmin'].indexOf(minimum);

  const action = (path, body) => async () => {
    await api(path, { method: 'POST', body: body || {} });
    announce('Done');
    await render();
  };

  function messagePrompt(title, path, extra = {}) {
    const text = h('input', { maxlength: 240, placeholder: 'Leave blank to clear' });
    const seconds = h('input', { type: 'number', min: 5, max: 86400, value: 60 });
    const dialog = openModal(title, h('form', {
      class: 'form', onsubmit: guard(async () => {
        await api(path, { method: 'POST', body: { ...extra, text: text.value, seconds: Number(seconds.value) } });
        dialog.close();
        await render();
      }),
    }, field('Message', text), field('Expires after (seconds)', seconds), h('button', { class: 'primary', type: 'submit', text: 'Send' })));
  }

  async function edit(device) {
    const [schedules, backgrounds, chimes] = await Promise.all([
      api('schedules'), assetOptions(api, 'backgrounds', 'None'), assetOptions(api, 'chimes', 'Built-in tone'),
    ]);
    const name = h('input', { value: device.name, maxlength: 60 });
    const groupName = h('input', { value: device.group, maxlength: 48 });
    const tagInput = h('input', { value: device.tags.join(', ') });
    const form = profileForm(DEVICE_FIELDS, device.effective.profile, {
      overrides: device.profile, overridable: true,
      options: { backgroundImage: backgrounds, chime: chimes, playlistId: [['', 'Default rotation'], ...schedules.playlists.map((p) => [p.id, p.name])] },
    });
    const reopen = async () => {
      const { devices } = await api('devices');
      await edit(devices.find((d) => d.id === device.id));
    };
    const dialog = openModal(`Edit ${device.name}`,
      h('div', { class: 'form' }, field('Friendly name', name), field('Group', groupName), field('Tags, comma separated', tagInput),
        uploader(api, 'backgrounds', 'Upload background', reopen), uploader(api, 'chimes', 'Upload chime', reopen)),
      h('h3', { text: 'Display profile' }), form.node,
      h('div', { class: 'row' }, h('button', {
        class: 'primary', text: 'Save', onclick: guard(async () => {
          await api(`devices/${device.id}`, {
            method: 'PATCH',
            body: { name: name.value, group: groupName.value, tags: tagInput.value.split(',').map((t) => t.trim()).filter(Boolean), profile: form.changed(), inherit: form.inherited() },
          });
          dialog.close();
          await render();
        }),
      })));
  }

  function clockControls(device, kind) {
    const clock = device.effective.clocks[kind];
    const send = (verb, body) => guard(action(`devices/${device.id}/clocks/${kind}/${verb}`, body));
    const minutes = h('input', { type: 'number', min: 1, max: 5999, value: Math.round(clock.durationMs / 60000) || 5, 'aria-label': 'Timer minutes' });
    const readout = kind === 'timer' ? formatDuration(remainingMs(clock, now())) : formatDuration(elapsedMs(clock, now()), { showMs: true });
    return h('div', { class: 'actions' },
      h('span', { class: 'badge', text: `${kind} ${readout}` }),
      h('button', { text: clock.running ? 'Pause' : 'Start', onclick: send(clock.running ? 'pause' : 'start') }),
      h('button', { text: 'Reset', onclick: send('reset') }),
      kind === 'stopwatch' && h('button', { text: 'Lap', onclick: send('lap') }),
      kind === 'timer' && minutes,
      kind === 'timer' && h('button', { text: 'Set minutes', onclick: guard(() => action(`devices/${device.id}/clocks/timer/set`, { durationMs: Number(minutes.value) * 60000 })()) }));
  }

  function card(device, devices) {
    const kairos = device.kind === 'kairos';
    const p = device.effective.profile;
    const host = h('div', { class: 'face' });
    const preview = h('div', { class: `preview${p.rotation % 180 ? ' portrait' : ''}`, 'aria-hidden': 'true' }, host);
    const face = createFace(host, device.effective);
    face.update(now());
    faces.push(face);
    if (device.blackout) preview.append(h('div', { class: 'preview-flag', text: 'Blackout' }));
    const url = `/display/${device.slug}`;
    const button = (label, fn, cls) => h('button', { text: label, class: cls, onclick: guard(fn) });
    const run = (name) => action(`devices/${device.id}/actions/${name}`);
    return h('article', { class: 'card' }, preview,
      h('div', { class: 'device-head' }, h('h3', { text: device.name }), kairos && h('span', { class: 'badge', text: 'KAIROS' }), h('span', { class: `badge ${device.online ? 'ok' : 'off'}`, text: device.online ? 'Online' : 'Offline' })),
      h('div', { class: 'device-meta' },
        h('div', { text: [device.group && `Group: ${device.group}`, device.tags.length && `Tags: ${device.tags.join(', ')}`, `Mode: ${p.mode}`].filter(Boolean).join(' · ') }),
        h('div', { text: `IP ${device.ip || 'unknown'} · ${device.viewport || 'no viewport yet'} · seen ${device.lastSeen ? new Date(device.lastSeen).toLocaleString() : 'never'}` }),
        kairos ? h('div', { text: `Kairos client ${device.clientVersion || ''}` }) : h('a', { href: url, target: '_blank', rel: 'noopener', text: url })),
      mirrorPicker(device, devices),
      (p.mode === 'timer' || p.mode === 'stopwatch') && can('Operator') && !device.effective.broadcast && !device.mirrorOf && clockControls(device, p.mode),
      h('div', { class: 'actions' },
        can('Operator') && [button('Edit', () => edit(device)), button('Identify', run('identify')), button('Test chime', run('chime')),
          button('Reload', run('reload')), button(device.blackout ? 'Restore' : 'Blackout', run('blackout')),
          button('Message', () => messagePrompt(`Message ${device.name}`, `devices/${device.id}/actions/message`))],
        !kairos && button('Cast / QR', () => showQr(api, device)),
        kairos && can('TenantAdmin') && button('New token', async () => {
          if (confirm(`Replace the token for ${device.name}? The current one stops working.`)) showToken(device.name, (await api(`devices/${device.id}/token`, { method: 'POST' })).token);
        }),
        can('TenantAdmin') && [!kairos && button('Clone', run('clone')), button('Delete', async () => {
          if (confirm(`Delete ${device.name}?`)) { await api(`devices/${device.id}`, { method: 'DELETE' }); await render(); }
        }, 'danger')]));
  }

  function claimForm(prefill) {
    const code = h('input', { inputmode: 'numeric', pattern: '\\d{6}', maxlength: 6, required: true, value: prefill || '', placeholder: '123456' });
    const name = h('input', { maxlength: 60, placeholder: 'Lobby TV' });
    const groupName = h('input', { maxlength: 48, placeholder: 'Lobby' });
    return h('form', {
      class: 'card', onsubmit: guard(async () => {
        await api('pair/claim', { method: 'POST', body: { code: code.value, ...(name.value && { name: name.value }), group: groupName.value } });
        toast('Display paired');
        await render();
      }),
    }, h('h3', { text: 'Claim a display' }), h('p', { class: 'muted', text: 'Open /display on the screen and enter its code.' }),
      h('div', { class: 'form' }, field('Pairing code', code), field('Name', name), field('Group', groupName)),
      h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit', text: 'Claim' })));
  }

  function bulkBar(devices) {
    const groups = [...new Set(devices.map((d) => d.group).filter(Boolean))];
    const target = select([['', 'All displays'], ...groups.map((g) => [g, g])], '', { 'aria-label': 'Group' });
    const run = (name, label) => h('button', {
      text: label, onclick: guard(async () => {
        const { count } = await api(`groups/actions/${name}`, { method: 'POST', body: { group: target.value } });
        toast(`${label}: ${count} display(s)`);
        await render();
      }),
    });
    return h('div', { class: 'row' }, h('strong', { text: 'Bulk' }), target, run('identify', 'Identify'), run('chime', 'Test chime'),
      run('reload', 'Reload'), run('blackout', 'Toggle blackout'),
      h('button', { text: 'Push message', onclick: () => messagePrompt('Message group', 'groups/actions/message', { group: target.value }) }));
  }

  const showToken = (name, token) => openModal(`Token for ${name}`,
    h('p', { text: 'Set this as KAIROS_TOKEN in the Kairos container. It is shown only once.' }),
    h('code', { text: token }),
    h('p', { class: 'muted', text: `CHRONOS_URL=${location.origin}` }));

  function mirrorPicker(device, devices) {
    const options = [['', 'Its own profile'], ['master', 'Master timekeeper'],
      ...devices.filter((d) => d.id !== device.id && !d.mirrorOf).map((d) => [d.id, d.name])];
    return field('Mirrors', select(options, device.mirrorOf, {
      disabled: !can('Operator'),
      onchange: guard(async (e) => { await api(`devices/${device.id}`, { method: 'PATCH', body: { mirrorOf: e.target.value } }); await render(); }),
    }));
  }

  function kairosForm(devices) {
    const name = h('input', { required: true, maxlength: 60, placeholder: 'Kairos wall unit' });
    const source = select([['master', 'Master timekeeper'], ...devices.filter((d) => !d.mirrorOf).map((d) => [d.id, d.name]), ['', 'Its own profile']], 'master');
    return h('form', {
      class: 'card', onsubmit: guard(async () => {
        const { token, device } = await api('kairos/clients', { method: 'POST', body: { name: name.value, mirrorOf: source.value } });
        await render();
        showToken(device.name, token);
      }),
    }, h('h3', { text: 'Add a Kairos client' }),
    h('p', { class: 'muted', text: 'Issues a token for the Kairos container. Kairos can also pair with a 6-digit code.' }),
    h('div', { class: 'form' }, field('Name', name), field('Mirrors', source)),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit', text: 'Create token' })));
  }

  let pendingClaim = null;
  async function render() {
    const { devices } = await api('devices');
    faces.length = 0;
    node.replaceChildren(
      ...[can('TenantAdmin') && claimForm(pendingClaim), can('TenantAdmin') && kairosForm(devices), can('Operator') && devices.length > 0 && bulkBar(devices)].filter(Boolean),
      h('div', { class: 'grid' }, devices.length ? devices.map((d) => card(d, devices)) : h('p', { class: 'muted', text: 'No displays yet.' })),
    );
  }

  return {
    node,
    render,
    setClaim: (code) => { pendingClaim = code; },
    tick: () => { if (node.isConnected) for (const face of faces) face.update(now()); },
  };
}
