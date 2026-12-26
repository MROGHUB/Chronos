import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.LOG_LEVEL ||= 'silent';
process.env.ADMIN_PASSWORD = 'test-password-123';
for (const k of ['PUBLIC_URL', 'TRUST_PROXY', 'CORS_ORIGINS', 'METRICS_TOKEN']) delete process.env[k];

export const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'chrono-'));
export async function startServer(t, options = {}) {
  const { createApp } = await import('../server/index.js');
  const dir = options.appdataDir || tempDir();
  const instance = await createApp({ appdataDir: dir });
  await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${instance.server.address().port}`;
  t.after(async () => {
    await instance.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const client = (auth = {}) => async (url, { method = 'GET', body, raw, headers = {} } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...auth, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : raw,
    });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, headers: res.headers, data: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };

  async function login(username = 'admin', password = 'test-password-123') {
    const res = await client()('/api/auth/login', { method: 'POST', body: { username, password } });
    if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
    return client({ cookie: res.headers.get('set-cookie').split(';')[0] });
  }
  return { ...instance, dir, base, anon: client(), client, login };
}
