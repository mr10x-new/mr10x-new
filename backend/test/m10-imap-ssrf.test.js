// M-10: IMAP connections go to the exact address that passed the private-range check,
// with TLS/SNI still bound to the hostname — no second DNS lookup to rebind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePublicHost, buildClientOptions, isSafeImapHost, isPrivateIp } from '../src/imap.js';

const fakeLookup = table => async host => (table[host] || []).map(address => ({ address, family: address.includes(':') ? 6 : 4 }));

test('public name resolving to a public address → that address is returned', async () => {
  const ip = await resolvePublicHost('imap.example-mail.com', fakeLookup({ 'imap.example-mail.com': ['203.0.113.10'] }));
  assert.equal(ip, '203.0.113.10');
});

test('public-looking name resolving to a private / metadata address is refused', async () => {
  for (const addr of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '172.16.3.4', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1', '0.0.0.0']) {
    await assert.rejects(resolvePublicHost('imap.example-mail.com', fakeLookup({ 'imap.example-mail.com': [addr] })), /not allowed/);
  }
  // mixed answers: one private address poisons the whole set
  await assert.rejects(resolvePublicHost('imap.example-mail.com', fakeLookup({ 'imap.example-mail.com': ['203.0.113.10', '10.0.0.1'] })), /not allowed/);
  // no answer at all
  await assert.rejects(resolvePublicHost('imap.example-mail.com', fakeLookup({})), /not allowed/);
});

test('unsafe hostnames never reach DNS', async () => {
  let called = false;
  const spy = async () => { called = true; return [{ address: '203.0.113.10' }]; };
  for (const h of ['localhost', 'db.railway.internal', 'x.railway.app', '169.254.169.254', 'intranet', 'mail.corp', '']) {
    assert.ok(!isSafeImapHost(h), h);
    await assert.rejects(resolvePublicHost(h, spy));
  }
  assert.equal(called, false);
});

test('client options pin the IP and keep SNI + certificate validation on the hostname', () => {
  const o = buildClientOptions('u@example.com', 'pw', 'imap.example-mail.com', '203.0.113.10', 993);
  assert.equal(o.host, '203.0.113.10');
  assert.equal(o.servername, 'imap.example-mail.com');
  assert.equal(o.tls.servername, 'imap.example-mail.com');
  assert.equal(o.tls.rejectUnauthorized, true);
  assert.equal(o.secure, true);
});

test('isPrivateIp treats malformed input as private', () => {
  assert.ok(isPrivateIp('999.1.1.1'));
  assert.ok(isPrivateIp('not-an-ip'));
  assert.ok(!isPrivateIp('8.8.8.8'));
});
