// Declarative profile form shared by local customization, device overrides and global defaults.
import { h, field, select } from '../ui.js';

const ZONES = typeof Intl.supportedValuesOf === 'function' ? ['UTC', ...Intl.supportedValuesOf('timeZone')] : ['UTC'];

export function zoneList() {
  if (!document.getElementById('zones')) document.body.append(h('datalist', { id: 'zones' }, ZONES.map((z) => h('option', { value: z }))));
  return 'zones';
}

export const LOCAL_FIELDS = [
  ['visual', 'Visual style', 'select', ['digital', 'analog', 'flip', 'ambient']],
  ['face', 'Analog face', 'select', ['minimalist', 'chronometer', 'bauhaus', 'roman', 'railway']],
  ['sweep', 'Smooth sweep hand', 'bool'], ['hour12', '12-hour time', 'bool'], ['showSeconds', 'Show seconds', 'bool'],
  ['showMs', 'Show milliseconds', 'bool'], ['showDate', 'Show date', 'bool'], ['showWeek', 'Show ISO week and day', 'bool'],
  ['showUnix', 'Show Unix and UTC', 'bool'], ['color', 'Text color', 'color'], ['background', 'Background', 'color'],
  ['gradient', 'Gradient background', 'bool'], ['background2', 'Gradient end', 'color'], ['scale', 'Type scale', 'range', [0.5, 2, 0.05]],
];

export const DEVICE_FIELDS = [
  ['mode', 'Mode', 'select', ['clock', 'world', 'timer', 'stopwatch', 'countdown', 'slideshow']],
  ...LOCAL_FIELDS.filter(([key]) => !['showMs', 'showUnix'].includes(key)),
  ['showName', 'Show display name', 'bool'], ['timeZone', 'Time zone (blank: workspace)', 'zone'],
  ['zones', 'World clock zones, comma separated', 'zones'], ['countdownTo', 'Countdown target', 'datetime'],
  ['countdownLabel', 'Countdown label', 'text'], ['playlistId', 'Slideshow playlist', 'select', []],
  ['backgroundImage', 'Background image', 'select', []], ['blur', 'Background blur', 'range', [0, 30, 1]],
  ['rotation', 'Screen rotation', 'select', [[0, '0°'], [90, '90°'], [180, '180°'], [270, '270°']]],
  ['pixelShift', 'OLED pixel shift', 'bool'], ['wakeLock', 'Keep screen awake', 'bool'],
  ['offlineFallback', 'When offline', 'select', ['continue', 'message', 'black']],
  ['sync', 'Timer sync', 'select', [['independent', 'Independent'], ['group', 'Linked to group']]],
  ['audio', 'Alert audio', 'select', [['admin', 'Admin only'], ['device', 'This display'], ['both', 'Both'], ['muted', 'Muted']]],
  ['volume', 'Volume', 'range', [0, 1, 0.05]], ['chime', 'Chime', 'select', []],
];

/**
 * Returns {node, changed(), inherited()}. With overridable=true each field has a checkbox:
 * unchecked means "inherit the global default".
 */
export function profileForm(fields, values, { overrides = {}, overridable = false, options = {}, onChange } = {}) {
  const controls = [];
  const node = h('div', { class: 'form' });
  for (const [key, label, type, extra] of fields) {
    let input;
    if (type === 'bool') input = h('input', { type: 'checkbox', checked: values[key] ? true : null });
    else if (type === 'select') input = select(options[key] || extra, values[key]);
    else if (type === 'color') input = h('input', { type: 'color', value: values[key] });
    else if (type === 'range') input = h('input', { type: 'range', min: extra[0], max: extra[1], step: extra[2], value: values[key] });
    else if (type === 'datetime') input = h('input', { type: 'datetime-local', value: values[key] });
    else if (type === 'zone') input = h('input', { list: zoneList(), value: values[key] });
    else input = h('input', { value: type === 'zones' ? (values[key] || []).join(', ') : values[key] || '' });

    const read = () => {
      if (type === 'bool') return input.checked;
      if (type === 'range' || key === 'rotation') return Number(input.value);
      if (type === 'zones') return input.value.split(',').map((z) => z.trim()).filter(Boolean);
      return input.value;
    };
    const use = overridable ? h('input', { type: 'checkbox', checked: key in overrides ? true : null }) : null;
    input.addEventListener('input', () => {
      if (use) use.checked = true;
      onChange?.(key, read());
    });
    controls.push({ key, read, use });
    node.append(h('div', {}, field(label, input), use && h('label', { class: 'override' }, use, 'Override default')));
  }
  return {
    node,
    changed: () => Object.fromEntries(controls.filter((c) => !c.use || c.use.checked).map((c) => [c.key, c.read()])),
    inherited: () => controls.filter((c) => c.use && !c.use.checked).map((c) => c.key),
  };
}
