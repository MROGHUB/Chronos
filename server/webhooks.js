import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { log } from './logger.js';

export const EVENTS = ['device.paired', 'device.online', 'device.offline', 'device.deleted', 'alarm.fired', 'timer.finished', 'backup.restored', 'test'];

export const signPayload = (secret, timestamp, body) =>
  `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;

/** Shapes the JSON body for the receiving product. */
export function formatBody(hook, event) {
  const text = `Chronos: ${event.type} ${event.data.name || event.data.label || ''}`.trim();
  if (hook.format === 'slack') return { text };
  if (hook.format === 'pagerduty') {
    return {
      routing_key: hook.routingKey,
      event_action: event.type === 'device.online' ? 'resolve' : 'trigger',
      dedup_key: `chronos-${event.data.id || event.type}`,
      payload: { summary: text, source: 'chronos', severity: 'warning', custom_details: event.data },
    };
  }
  return event;
}

export function createDispatcher({ store, retries = 3, baseDelayMs = 1000, fetchImpl = fetch }) {
  const pending = new Set();

  async function deliver(hook, event) {
    const body = JSON.stringify(formatBody(hook, event));
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      try {
        const res = await fetchImpl(hook.url, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
          headers: {
            'content-type': 'application/json', 'x-chronos-event': event.type,
            'x-chronos-delivery': event.id, 'x-chronos-timestamp': timestamp,
            'x-chronos-signature': signPayload(hook.secret, timestamp, body),
          },
          body,
        });
        if (res.ok) return true;
        // Client errors other than 429 will not succeed on retry.
        if (res.status < 500 && res.status !== 429) break;
      } catch (err) {
        log.debug('webhook attempt failed', { hook: hook.id, error: err.message });
      }
      if (attempt < retries) await new Promise((r) => setTimeout(r, baseDelayMs * 2 ** attempt).unref?.());
    }
    log.warn('webhook delivery failed', { hook: hook.id, event: event.type });
    return false;
  }

  async function sendMail(subject, text) {
    const smtp = store.settings.smtp;
    if (!smtp?.enabled || !smtp.host || !smtp.to) return false;
    const transport = nodemailer.createTransport({
      host: smtp.host, port: smtp.port, secure: smtp.secure,
      auth: smtp.user ? { user: smtp.user, pass: smtp.password } : undefined,
      connectionTimeout: 8000,
    });
    await transport.sendMail({ from: smtp.from || smtp.user, to: smtp.to, subject, text });
    return true;
  }

  function emit(type, tenantId, data = {}) {
    const event = { id: crypto.randomUUID(), type, tenantId, at: new Date().toISOString(), data };
    const jobs = [];
    for (const hook of store.settings.webhooks) {
      if (hook.enabled && (hook.events.includes(type) || type === 'test')) jobs.push(deliver(hook, event));
    }
    if (type === 'device.offline') {
      jobs.push(sendMail(`Display offline: ${data.name}`, `${data.name} went offline at ${event.at}.`)
        .catch((err) => log.warn('email failed', { error: err.message })));
    }
    for (const job of jobs) {
      pending.add(job);
      job.finally(() => pending.delete(job));
    }
    return Promise.all(jobs);
  }

  return { emit, deliver, sendMail, drain: () => Promise.allSettled([...pending]) };
}
