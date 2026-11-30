'use server';
import { headers } from 'next/headers';
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse, type AuthenticationResponseJSON, type RegistrationResponseJSON } from '@simplewebauthn/server';
import { isPin, normalizeDigits } from '@/lib/preferences';
import { workspaceSession } from '@/lib/session';
import type { PinResult } from '@/lib/supabase/types';

async function relyingParty() {
  try {
    const raw = (await headers()).get('origin');
    if (!raw) return null;
    const actual = new URL(raw);
    const expected = new URL(process.env.MARED_APP_URL || raw);
    if (actual.origin !== expected.origin || (expected.protocol !== 'https:' && !['localhost','127.0.0.1'].includes(expected.hostname))) return null;
    return { origin: expected.origin, id: expected.hostname };
  } catch { return null; }
}
export async function beginEnrollment() {
  const { db, uid, sessionId } = await workspaceSession();
  const rp = await relyingParty();
  if (!rp || !sessionId) return null;
  const { data: pin } = await db.rpc('has_privacy_pin');
  if (pin !== true) return null;
  const options = await generateRegistrationOptions({ rpName:'Zilli', rpID:rp.id, userName:uid,
    userID:new TextEncoder().encode(uid), attestationType:'none', timeout:60_000,
    authenticatorSelection:{authenticatorAttachment:'platform',residentKey:'preferred',userVerification:'required'},
  });
  const { error } = await db.rpc('put_passkey_challenge',{p_session:sessionId,p_kind:'enroll',p_challenge:options.challenge});
  return error ? null : options;
}
export async function finishEnrollment(response: RegistrationResponseJSON, current: string): Promise<PinResult|'failed'> {
  const pin = typeof current === 'string' ? normalizeDigits(current) : '';
  if (!isPin(pin)) return 'invalid';
  const { db, sessionId } = await workspaceSession();
  const rp = await relyingParty();
  if (!rp || !sessionId) return 'failed';
  const { data: challenge } = await db.rpc('take_passkey_challenge',{p_session:sessionId,p_kind:'enroll'});
  if (!challenge) return 'failed';
  try {
    const result = await verifyRegistrationResponse({response,expectedChallenge:challenge,expectedOrigin:rp.origin,expectedRPID:rp.id,requireUserVerification:true});
    if (!result.verified || !result.registrationInfo) return 'failed';
    const { credential } = result.registrationInfo;
    const { data, error } = await db.rpc('save_passkey',{p_pin:pin,p_id:credential.id,p_key:Buffer.from(credential.publicKey).toString('base64url'),p_count:credential.counter});
    return error || !data ? 'failed' : data;
  } catch { return 'failed'; }
}
export async function beginBiometricUnlock() {
  const { db, sessionId } = await workspaceSession();
  const rp = await relyingParty();
  if (!rp || !sessionId) return null;
  const { data } = await db.rpc('get_passkey');
  if (!data) return null;
  const options = await generateAuthenticationOptions({rpID:rp.id,allowCredentials:[{id:data.id,transports:['internal']}],userVerification:'required',timeout:60_000});
  const { error } = await db.rpc('put_passkey_challenge',{p_session:sessionId,p_kind:'unlock',p_challenge:options.challenge});
  return error ? null : options;
}
export async function finishBiometricUnlock(response: AuthenticationResponseJSON): Promise<boolean> {
  const { db, sessionId } = await workspaceSession();
  const rp = await relyingParty();
  if (!rp || !sessionId) return false;
  const { data: challenge } = await db.rpc('take_passkey_challenge',{p_session:sessionId,p_kind:'unlock'});
  if (!challenge) return false;
  const { data: saved } = await db.rpc('get_passkey');
  if (!saved || response?.id !== saved.id) return false;
  try {
    const r = await verifyAuthenticationResponse({response,expectedChallenge:challenge,expectedOrigin:rp.origin,expectedRPID:rp.id,requireUserVerification:true,
      credential:{id:saved.id,publicKey:Uint8Array.from(Buffer.from(saved.key,'base64url')),counter:saved.counter,transports:['internal']},
    });
    if (!r.verified) return false;
    const { data, error } = await db.rpc('advance_passkey',{p_id:saved.id,p_old:saved.counter,p_count:r.authenticationInfo.newCounter});
    return !error && data === true;
  } catch { return false; }
}
export async function disableBiometrics(current: string): Promise<PinResult|'failed'> {
  const pin = typeof current === 'string' ? normalizeDigits(current) : '';
  if (!isPin(pin)) return 'invalid';
  const { db } = await workspaceSession();
  const { data, error } = await db.rpc('remove_passkey',{p_pin:pin});
  return error || !data ? 'failed' : data;
}
