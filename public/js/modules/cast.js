// Only standard browser APIs, each feature-detected. No vendor SDKs are loaded.
import { h, guard, toast, openModal } from '../ui.js';
import { state, now } from '../state.js';
import { createFace } from './clock.js';

const localConfig = () => ({ profile: { ...state.profile, mode: 'clock', zones: state.zones, timeZone: '' }, clocks: {} });

export async function openPip() {
  if (!('documentPictureInPicture' in window)) throw new Error('Picture-in-Picture for documents is not supported by this browser (use Chrome or Edge).');
  const pip = await window.documentPictureInPicture.requestWindow({ width: 360, height: 200 });
  for (const name of ['base', 'themes', 'layouts']) {
    pip.document.head.append(h('link', { rel: 'stylesheet', href: new URL(`css/${name}.css`, document.baseURI).href }));
  }
  const host = pip.document.body;
  host.className = 'pip-root';
  const face = createFace(host, localConfig());
  const timer = setInterval(() => face.update(now()), 200);
  face.update(now());
  pip.addEventListener('pagehide', () => clearInterval(timer));
}

export function openPopout() {
  if (!window.open('index.html?popout=1', 'chronos-popout', 'width=900,height=560')) toast('Allow pop-ups to open a second window.', 'error');
}

export async function showQr(api, device) {
  const { url, qr } = await api(`devices/${device.id}/qr`);
  openModal(`Cast to ${device.name}`,
    h('img', { class: 'qr', src: qr, alt: `QR code for ${url}` }),
    h('p', {}, h('code', { text: url })),
    guide(),
    'PresentationRequest' in window && h('button', {
      class: 'primary', text: 'Send to a Cast or second screen', onclick: guard(async () => {
        await new window.PresentationRequest([url]).start();
      }),
    }));
}

function guide() {
  const rows = [
    ['Smart TV, Fire TV, Raspberry Pi, Fully Kiosk', 'Open the display URL in the browser and set it as the start page.'],
    ['iPad', 'Open the URL, add to Home Screen, then turn on Guided Access.'],
    ['Apple AirPlay', 'Control Center → Screen Mirroring → choose the Apple TV.'],
    ['Android', 'Quick Settings → Screen Cast (or Smart View) → choose the TV.'],
    ['Windows Miracast', 'Press Win + K and pick the wireless display.'],
    ['Chromecast', 'In Chrome: menu → Cast, save, and share → Cast.'],
  ];
  return h('div', { class: 'scroll' }, h('table', {}, h('tbody', {}, rows.map(([a, b]) => h('tr', {}, h('th', { text: a }), h('td', { text: b }))))));
}

export function createCast(root) {
  const video = h('video', { class: 'capture', autoplay: true, muted: true, playsinline: true, hidden: true });
  let stream = null;
  const stop = () => {
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    video.hidden = true;
  };
  const capture = guard(async () => {
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Screen capture requires HTTPS (or localhost) and a desktop browser.');
    stop();
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
    video.srcObject = stream;
    video.hidden = false;
    stream.getVideoTracks()[0].addEventListener('ended', stop);
  });
  const support = (ok) => h('span', { class: `badge ${ok ? 'ok' : 'off'}`, text: ok ? 'supported' : 'not available here' });

  root.replaceChildren(
    h('h2', { text: 'Cast and second screens' }),
    h('div', { class: 'grid' },
      h('article', { class: 'card' }, h('h3', { text: 'Picture-in-Picture' }), support('documentPictureInPicture' in window),
        h('p', { text: 'Keep a floating clock above other windows.' }), h('button', { text: 'Open', onclick: guard(openPip) })),
      h('article', { class: 'card' }, h('h3', { text: 'Pop-out window' }), support('BroadcastChannel' in window),
        h('p', { text: 'A synced window to drag onto a projector or monitor.' }), h('button', { text: 'Open', onclick: openPopout })),
      h('article', { class: 'card' }, h('h3', { text: 'Screen capture preview' }), support(Boolean(navigator.mediaDevices?.getDisplayMedia)),
        h('p', { text: 'Preview a window or screen here. Nothing is recorded or uploaded.' }),
        h('div', { class: 'row' }, h('button', { text: 'Choose source', onclick: capture }), h('button', { text: 'Stop', onclick: stop }),
          h('button', { text: 'Fullscreen', onclick: guard(() => video.requestFullscreen()) }))),
    ),
    video,
    h('article', { class: 'card' }, h('h3', { text: 'Kairos dedicated client' }),
      h('p', { text: 'Kairos mirrors the master timekeeper or any display. Add one under Devices & Casts.' }),
      h('a', { class: 'button', href: '#devices', text: 'Open Devices & Casts' })),
    h('h3', { text: 'TVs, tablets and mirroring' }),
    h('p', { class: 'muted', text: 'Paired displays have their own URL and QR code under Admin → Displays.' }),
    guide(),
  );
}
