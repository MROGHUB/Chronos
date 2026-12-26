#!/usr/bin/env node
// Minimal reference for the Kairos protocol: connects, syncs time and prints what it would render.
//   CHRONOS_URL=http://localhost:8080 KAIROS_TOKEN=krs_… node examples/kairos-probe.js
import WebSocket from 'ws';
import { ntpSample, bestOffset, monotonicNow, remainingMs, formatDuration } from '../public/js/time-engine.js';

const { CHRONOS_URL = 'http://localhost:8080', KAIROS_TOKEN } = process.env;
if (!KAIROS_TOKEN) {
  console.error('Set KAIROS_TOKEN');
  process.exit(1);
}

let config = null;
let samples = [];
let offset = 0;
let delay = 1000;

function connect() {
  const url = new URL('/ws?client=kairos', CHRONOS_URL);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${KAIROS_TOKEN}` } });
  ws.on('open', () => {
    delay = 1000;
    samples = [];
    ws.send(JSON.stringify({ type: 'hello', version: 'probe-1', viewport: '1920x1080' }));
    for (let i = 0; i < 5; i += 1) setTimeout(() => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'time', t0: monotonicNow() })), i * 200);
  });
  ws.on('message', (data) => {
    const msg = JSON.parse(data);
    if (msg.type === 'time') {
      samples.push(ntpSample(msg.t0, msg.t1, msg.t2, monotonicNow()));
      offset = bestOffset(samples);
    } else if (msg.type === 'config') {
      config = msg.config;
      console.log(`config: ${config.name} · mode=${config.profile.mode} · mirrors=${config.mirrorOf || 'own profile'}`);
    } else console.log(`event: ${msg.type} ${msg.label || ''}`);
  });
  ws.on('error', (err) => console.error(err.message));
  ws.on('close', (code) => {
    if (code === 4004 || code === 4001) {
      console.error('Client removed or token rotated');
      process.exit(1);
    }
    setTimeout(connect, delay);
    delay = Math.min(delay * 2, 30000);
  });
}

setInterval(() => {
  if (config?.profile.mode === 'timer') console.log(`timer ${formatDuration(remainingMs(config.clocks.timer, monotonicNow() + offset))}`);
}, 1000);
connect();
