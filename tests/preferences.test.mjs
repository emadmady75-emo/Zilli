import test from 'node:test';
import assert from 'node:assert/strict';
import { directory, normalizeDigits, preference, validCompanion } from '../src/lib/preferences.ts';

test('Arabic/dark are defaults and English changes reading direction', () => {
  assert.equal(preference('bad', ['ar', 'en'], 'ar'), 'ar');
  assert.equal(preference(undefined, ['dark', 'light'], 'dark'), 'dark');
  assert.equal(directory('ar'), 'rtl');
  assert.equal(directory('en'), 'ltr');
});
test('PIN preserves leading zero and accepts both Arabic digit sets', () => {
  assert.equal(normalizeDigits('٠۱۲٣'), '0123');
  assert.equal(normalizeDigits('٠a'), '0a');
});
test('companion constraints reject mismatched avatars and arbitrary CSS colors', () => {
  assert.ok(validCompanion({ nickname:'عماد', name:'نور', gender:'female', avatar:'nour_echo', aura:'#F43F5E' }));
  assert.equal(validCompanion({ nickname:' ', name:'نور', gender:'female', avatar:'nour_echo', aura:'#F43F5E' }), false);
  assert.equal(validCompanion({ nickname:'Emad', name:'Nour', gender:'female', avatar:'mared_classic', aura:'#F43F5E' }), false);
  assert.equal(validCompanion({ nickname:'Emad', name:'Nour', gender:'female', avatar:'nour_echo', aura:'red' }), false);
});
