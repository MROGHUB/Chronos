import test from 'node:test';
import assert from 'node:assert/strict';
import { ntpSample, bestOffset, createSharedClock, applyClockAction, elapsedMs, remainingMs, formatDuration, zonedParts, isoWeek, dayOfYear, inWindow, lapStats } from '../public/js/time-engine.js';
import { buildQuery, parseResponse } from '../server/cast-manager.js';

test('NTP offset is recovered with symmetric latency', () => {
  // Server is 5000 ms ahead; 40 ms each way; 2 ms processing.
  const sample = ntpSample(1000, 6040, 6042, 1082);
  assert.equal(sample.offset, 5000);
  assert.equal(sample.delay, 80);
});

test('the lowest-delay sample wins', () => {
  assert.equal(bestOffset([{ offset: 90, delay: 300 }, { offset: 50, delay: 10 }]), 50);
  assert.equal(bestOffset([]), 0);
});

test('shared clocks start, pause, lap and go into overtime', () => {
  let c = createSharedClock('timer', 1000);
  c = applyClockAction(c, 'start', 10000);
  c = applyClockAction(c, 'lap', 10400);
  c = applyClockAction(c, 'pause', 10600);
  assert.equal(elapsedMs(c, 99999), 600);
  assert.deepEqual(c.laps, [400]);
  c = applyClockAction(c, 'start', 20000);
  assert.equal(remainingMs(c, 20900), -500);
  assert.equal(applyClockAction(c, 'reset', 0).elapsedBefore, 0);
});

test('duration formatting', () => {
  assert.equal(formatDuration(0), '00:00');
  assert.equal(formatDuration(59001), '01:00');
  assert.equal(formatDuration(3661000), '01:01:01');
  assert.equal(formatDuration(1234, { showMs: true }), '00:01.234');
  assert.equal(formatDuration(-2500), '+00:02');
});

test('zones honor daylight saving time', () => {
  assert.equal(zonedParts(Date.UTC(2026, 0, 15, 12), 'America/New_York').hour, 7);
  assert.equal(zonedParts(Date.UTC(2026, 6, 15, 12), 'America/New_York').hour, 8);
});

test('calendar helpers, dim windows and lap analytics', () => {
  assert.equal(isoWeek(2026, 12, 31), 53);
  assert.equal(isoWeek(2027, 1, 1), 53);
  assert.equal(dayOfYear(2026, 12, 31), 365);
  assert.equal(inWindow('23:00', '22:00', '07:00'), true);
  assert.equal(inWindow('12:00', '22:00', '07:00'), false);
  assert.deepEqual(lapStats([100, 400, 450]), { splits: [100, 300, 50], fastest: 2, slowest: 1, average: 150 });
});

test('mDNS query is well formed and junk replies are ignored', () => {
  assert.equal(buildQuery().readUInt16BE(4), 1);
  assert.equal(parseResponse(Buffer.from([1, 2, 3])), null);
});
