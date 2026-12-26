// Passive Google Cast discovery over mDNS. It only reports what answers on the LAN;
// launching is done by the browser (Presentation API) or by opening the display URL on the device.
import dgram from 'node:dgram';

const SERVICE = '_googlecast._tcp.local';
const GROUP = '224.0.0.251';

export function buildQuery(name = SERVICE) {
  const header = Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
  const labels = name.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)]));
  // QTYPE PTR, QCLASS IN with the unicast-response bit.
  return Buffer.concat([header, ...labels, Buffer.from([0, 0, 12, 0x80, 1])]);
}

function readName(buf, offset) {
  const labels = [];
  let pos = offset;
  let end = null;
  for (let hops = 0; hops < 128; hops += 1) {
    const len = buf.readUInt8(pos);
    if (len === 0) return { name: labels.join('.'), next: end ?? pos + 1 };
    if ((len & 0xc0) === 0xc0) {
      end ??= pos + 2;
      pos = buf.readUInt16BE(pos) & 0x3fff;
    } else {
      labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
      pos += len + 1;
    }
  }
  throw new Error('name loop');
}

/** Returns {name, model} from a Cast response's TXT records, or null. */
export function parseResponse(buf) {
  try {
    const questions = buf.readUInt16BE(4);
    const records = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
    let pos = 12;
    for (let i = 0; i < questions; i += 1) pos = readName(buf, pos).next + 4;
    let found = null;
    for (let i = 0; i < records; i += 1) {
      const { name, next } = readName(buf, pos);
      const type = buf.readUInt16BE(next);
      const length = buf.readUInt16BE(next + 8);
      const start = next + 10;
      if (type === 16 && name.endsWith(SERVICE)) {
        const txt = {};
        for (let p = start; p < start + length; p += buf[p] + 1) {
          const [k, ...v] = buf.toString('utf8', p + 1, p + 1 + buf[p]).split('=');
          txt[k] = v.join('=');
        }
        found = { name: (txt.fn || name.split('.')[0]).slice(0, 80), model: (txt.md || '').slice(0, 80) };
      }
      pos = start + length;
    }
    return found;
  } catch {
    return null;
  }
}

export function discoverCastDevices({ timeoutMs = 2500, enabled = process.env.CAST_DISCOVERY === 'true' } = {}) {
  if (!enabled) {
    return Promise.resolve({ supported: false, reason: 'Set CAST_DISCOVERY=true and use Docker host networking.', devices: [] });
  }
  return new Promise((resolve) => {
    const devices = new Map();
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let done = false;
    const finish = (reason) => {
      if (done) return;
      done = true;
      try { socket.close(); } catch { /* already closed */ }
      resolve({ supported: !reason, reason: reason || null, devices: [...devices.values()] });
    };
    socket.on('error', (err) => finish(err.message));
    socket.on('message', (msg, remote) => {
      const info = parseResponse(msg);
      if (info) devices.set(remote.address, { ...info, address: remote.address });
    });
    socket.bind(0, () => {
      socket.send(buildQuery(), 5353, GROUP, (err) => err && finish(err.message));
      setTimeout(() => finish(), timeoutMs);
    });
  });
}
