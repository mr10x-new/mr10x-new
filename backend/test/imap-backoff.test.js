// A failing IMAP mailbox is retried with growing gaps (capped at 10 minutes) and back to normal after a success.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imapBackoffMs, imapShouldPoll, imapRecordFailure, imapRecordSuccess } from '../src/imap.js';

test('backoff grows and is capped', () => {
  assert.equal(imapBackoffMs(1), 3_000);
  assert.equal(imapBackoffMs(2), 6_000);
  assert.equal(imapBackoffMs(5), 48_000);
  assert.equal(imapBackoffMs(30), 600_000);
});

test('a failing mailbox is skipped until its next try, and reset by a success', () => {
  const id = 'mb-backoff-test', t0 = 1_000_000;
  assert.equal(imapShouldPoll(id, t0), true);
  imapRecordFailure(id, t0);                       // next try in 3s
  assert.equal(imapShouldPoll(id, t0 + 2_000), false);
  assert.equal(imapShouldPoll(id, t0 + 3_000), true);
  imapRecordFailure(id, t0 + 3_000);               // next try in 6s
  assert.equal(imapShouldPoll(id, t0 + 8_000), false);
  imapRecordSuccess(id);
  assert.equal(imapShouldPoll(id, t0 + 8_000), true);
});

test('a failing key waits, while a new key (mailbox linked again) is polled at once', async () => {
  const { imapShouldPoll, imapRecordFailure } = await import('../src/imap.js');
  const t0 = 1_000_000;
  for (let i = 0; i < 5; i++) imapRecordFailure('relink-test:old', t0);
  assert.equal(imapShouldPoll('relink-test:old', t0 + 1000), false);
  assert.equal(imapShouldPoll('relink-test:new', t0 + 1000), true);
});
