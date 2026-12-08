// Shared test harness: boots the real Express app against a throw-away SQLite file.
// Nothing here touches the network — mail is recorded (MAIL_DRY_RUN) and pollers are off.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.MR10X_NO_LISTEN = '1';
process.env.MAIL_DRY_RUN = '1';
process.env.NODE_ENV = 'test';
process.env.RAILWAY_VOLUME_MOUNT_PATH ??= mkdtempSync(join(tmpdir(), 'mr10x-test-'));
process.env.ADMIN_PASS ??= 'test-admin-pass-not-real-0000';
process.env.SECRET ??= 't'.repeat(48);
process.env.IMAP_ENCRYPT_KEY ??= 'ab'.repeat(32);
process.env.BASE_URL ??= 'http://localhost';
process.env.QA_STATUS_KEY ??= 'qa-status-key-test';

const serverMod = await import('../src/server.js');
const { default: db } = await import('../src/db.js');
export const app = serverMod.default;
export const sentMail = serverMod.sentMail;
export { db };

let server, base;
export async function start() {
  if (server) return base;
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
  return base;
}
export async function stop() {
  if (!server) return;
  await new Promise(r => server.close(r));
  server = null;
}

/** JSON request helper: returns { status, json, text, headers } */
export async function api(method, path, { body, headers = {}, token, admin } = {}) {
  const h = { ...headers };
  if (body !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  if (admin) h.Authorization = `AdminSession ${admin}`;
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, headers: r.headers };
}

let n = 0;
export const uniq = (p = 'u') => `${p}${Date.now().toString(36)}${(n++).toString(36)}`;

/** Register + verify a seller through the public API; returns { token, email, id } */
export async function makeSeller({ plan = 'plan2' } = {}) {
  const email = `${uniq('s')}@test.local`;
  const reg = await api('POST', '/api/register', { body: { name: 'QA Seller', email, password: 'strongpass1', plan_type: plan } });
  if (reg.status !== 200) throw new Error('register failed: ' + reg.text);
  const rec = db.prepare('SELECT id, code FROM email_verifications WHERE email = ?').get(email);
  const ver = await api('POST', '/api/verify-email', { body: { verifyId: rec.id, code: rec.code } });
  if (ver.status !== 200) throw new Error('verify failed: ' + ver.text);
  const row = db.prepare('SELECT id FROM sellers WHERE email = ?').get(email);
  return { token: ver.json.token, email, id: row.id, password: 'strongpass1' };
}

export async function adminToken() {
  const r = await api('POST', '/api/admin/login', { body: { password: process.env.ADMIN_PASS } });
  if (!r.json?.token) throw new Error('admin login failed ' + r.text);
  return r.json.token;
}
