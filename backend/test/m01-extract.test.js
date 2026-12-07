// M-01: OTP extraction prefers keyword context and ignores phone/order/amount numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractCode } from '../src/extract.js';

const cases = [
  // [subject, body, expected]
  ['Your sign-in code', 'Enter this code to sign in: 4821. Questions? Call 1-866-579-7172', '4821'],
  ['Netflix', 'رمز التحقق الخاص بك هو 5521\nللمساعدة اتصل 800 850 1234', '5521'],
  ['Order #123456 shipped', 'Your order will arrive Tuesday.', null],
  ['Your code', 'Your verification code is 7391. This code expires in 15 minutes. © 2026', '7391'],
  ['Security alert', 'New login attempt from a new device. Use 583921 to continue.', '583921'],
  ['Your Mr10x verification code', 'Your Mr10x verification code is 583921. رمز التحقق 583921', '583921'],
  ['', 'code 442211', '442211'],
  ['Google', 'G-123456 is your Google verification code', '123456'],
  ['WhatsApp', 'Your WhatsApp code: 123-456\nDon\'t share this code', '123456'],
  ['Apple', 'Your Apple ID Code is: 773 311. Don\'t share it with anyone.', '773311'],
  ['Microsoft account security code', 'Security code: 9X7K2P', '9X7K2P'],
  ['', '847291 is your Instagram code', '847291'],
  ['', '583921 هو رمز التحقق الخاص بك', '583921'],
  ['Invoice', 'Invoice #884421 for SAR 149.00 is due', null],
  ['Receipt', 'You paid 150000 SAR for order 998877. Call +966 55 123 4567', null],
  ['Alert', 'Sign-in attempt from IP 192.168.100.200 — your code is 902211', '902211'],
  ['Welcome', 'Thanks for joining in 2024! Visit us at 123456.com', null],
  ['Code', '<html><style>.x{width:123456px}</style><body><p>Your code is <b>6677</b></p></body></html>', '6677'],
  ['Netflix: your sign-in code', '<p>Enter this code to sign in</p><p style="font-size:32px">6611</p><p>Call 1-866-579-7172 for help</p>', '6611'],
  ['Shahid', 'رمز التفعيل: 20931', '20931'],
  ['', 'Your login attempt failed. Account locked.', null],
  ['Newsletter', 'Save 20% this week — offer ends in 48 hours', null],
];

for (const [subject, body, expected] of cases) {
  test(`${JSON.stringify(subject)} / ${JSON.stringify(body).slice(0, 50)} → ${expected}`, () => {
    assert.equal(extractCode(subject, body), expected);
  });
}

test('non-string inputs do not throw', () => {
  assert.equal(extractCode(undefined, undefined), null);
  assert.doesNotThrow(() => extractCode(null, 12345));
  assert.doesNotThrow(() => extractCode({}, []));
});
