import assert from 'node:assert/strict';
import test from 'node:test';
import { googleNickname } from '../src/lib/auth/nickname.ts';

const google = user_metadata => ({ app_metadata: { provider: 'google' }, user_metadata });

test('Google nickname removes control and bidi formatting without dropping Arabic letters', () => {
  assert.equal(googleNickname(google({ full_name: '\u202e  أحمد\t  علي  \u0000' })), 'أحمد علي');
});

test('Google nickname falls back to first name and never relies on client-set provider metadata', () => {
  assert.equal(googleNickname(google({ full_name: '\u202e ', given_name: ' Noor ' })), 'Noor');
  assert.equal(googleNickname({ app_metadata: { provider: 'email' }, user_metadata: { provider: 'google', full_name: 'Ignore' } }), '');
});

test('Google nickname fits the existing 60-unit input limit without a split surrogate', () => {
  assert.equal(googleNickname(google({ full_name: 'a'.repeat(59) + '😊' })), 'a'.repeat(59));
});
