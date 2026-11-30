import assert from 'node:assert/strict';
import test from 'node:test';
import { localContext } from '../src/lib/ai/local-context.ts';
test('device time zone determines date, weekday and daypart without trusting the device clock',()=>{
  const now=new Date('2026-11-26T22:30:00Z');
  assert.deepEqual(localContext('Africa/Cairo',now),{date:'2026-11-27',weekday:'Friday',daypart:'late night',zone:'Africa/Cairo'});
  assert.equal(localContext('America/Los_Angeles',now).daypart,'afternoon');
  assert.equal(localContext('bad-input',now).zone,'UTC');
  assert.equal(localContext(null,now).zone,'UTC');
});
