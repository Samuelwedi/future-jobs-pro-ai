import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool } from '../config/database';

type Identity = { id: string; companyId?: string; requestCompanyId?: string; exp?: number };
type Scope = { expectedActorId: string; expectedCompanyId: string };
type Change = Scope & { displayName: string | null; expectedRevision: string | null };
type Presentation = { displayName: string | null; revision: string | null };
const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
export class DisplayIdentityError extends Error {
  constructor(public status: number, public code: string) { super(code); }
}
const invalid = () => new DisplayIdentityError(400, 'DISPLAY_PROFILE_INVALID');
const denied = () => new DisplayIdentityError(403, 'DISPLAY_PROFILE_SCOPE');
const conflict = () => new DisplayIdentityError(409, 'DISPLAY_PROFILE_STALE');
export function readDisplayScope(input: any, write = false): Scope {
  const allowed = ['expectedActorId','expectedCompanyId', ...(write ? ['expectedRevision','displayName'] : [])];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== allowed.length
    || Object.keys(input).some(key => !allowed.includes(key))
    || !isUuid(input.expectedActorId) || !isUuid(input.expectedCompanyId)) throw invalid();
  return { expectedActorId: input.expectedActorId, expectedCompanyId: input.expectedCompanyId };
}
export function readDisplayChange(input: any): Change {
  const scope = readDisplayScope(input,true);
  if (!(input.expectedRevision === null || isUuid(input.expectedRevision))) throw invalid();
  const raw = input.displayName;
  if (raw === null) return { ...scope, expectedRevision: input.expectedRevision, displayName: null };
  if (typeof raw !== 'string' || raw.length > 256 || Buffer.from(raw, 'utf8').toString('utf8') !== raw
    || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Cf}]/u.test(raw.replace(/[\u200c\u200d]/g,''))) throw invalid();
  const displayName = raw.normalize('NFC').replace(/\p{Zs}+/gu,' ').trim();
  if (!/[\p{L}\p{N}\p{S}]/u.test(displayName) || Array.from(displayName).length > 60 || Buffer.byteLength(displayName) > 240) throw invalid();
  return { ...scope, expectedRevision: input.expectedRevision, displayName };
}
function assertScope(actor: Identity, scope: Scope) {
  if (actor.exp !== undefined && (!Number.isFinite(actor.exp) || actor.exp <= Date.now()/1000)) throw new DisplayIdentityError(401,'AUTHENTICATION_REQUIRED');
  if (actor.id !== scope.expectedActorId || (actor.companyId != null && actor.companyId !== scope.expectedCompanyId)
    || (actor.requestCompanyId != null && actor.requestCompanyId !== scope.expectedCompanyId)) throw denied();
}
const noProfile: Presentation = { displayName: null, revision: null };
const present = (row: {display_name: string | null; revision: string} | undefined): Presentation =>
  row?.revision ? { displayName: row.display_name, revision: row.revision } : { ...noProfile };
const eligible = `u.id=$1::uuid AND u.company_id=$2::uuid AND COALESCE(u.is_active,TRUE)=TRUE
  AND COALESCE(NULLIF(to_jsonb(c)->>'is_active','')::boolean,TRUE)=TRUE
  AND COALESCE(NULLIF(to_jsonb(u)->>'must_change_password','')::boolean,FALSE)=FALSE`;
export async function readOwnDisplayIdentity(actor: Identity, scope: Scope) {
  assertScope(actor,scope);
  const found = (await pool.query(`SELECT p.display_name,p.revision
    FROM users u JOIN companies c ON c.id=u.company_id
    LEFT JOIN user_display_profiles p ON p.user_id=u.id AND p.company_id=u.company_id
    WHERE ${eligible}`, [actor.id,scope.expectedCompanyId])).rows[0];
  assertScope(actor,scope);
  if (!found) throw denied();
  return present(found);
}
export async function changeOwnDisplayIdentity(actor: Identity, change: Change) {
  assertScope(actor,change);
  const args = [actor.id,change.expectedCompanyId];
  const client: PoolClient = await pool.connect();
  let commitAttempted = false, discard = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query("SET LOCAL lock_timeout='4s'");
    await client.query("SET LOCAL statement_timeout='10s'");
    // Serialize first writes as well as later edits. A tombstone and an opaque
    // revision distinguish clear/recreate from an initial empty profile.
    const owner = await client.query(`SELECT u.id FROM users u JOIN companies c ON c.id=u.company_id
      WHERE ${eligible} FOR UPDATE OF u FOR SHARE OF c`, args);
    assertScope(actor,change);
    if (!owner.rows.length) throw denied();
    const old = present((await client.query('SELECT display_name,revision FROM user_display_profiles WHERE user_id=$1 AND company_id=$2',args)).rows[0]);
    if (old.revision !== change.expectedRevision) throw conflict();
    let updated = old;
    if (old.displayName !== change.displayName) {
      const revision = randomUUID();
      await client.query(`INSERT INTO user_display_profiles(user_id,company_id,display_name,revision) VALUES($1,$2,$3,$4)
        ON CONFLICT(user_id,company_id) DO UPDATE SET display_name=EXCLUDED.display_name,revision=EXCLUDED.revision`,
      [...args,change.displayName,revision]);
      updated = { displayName: change.displayName, revision };
    }
    assertScope(actor,change);
    commitAttempted = true;
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    if (commitAttempted) {
      discard = true;
      throw new DisplayIdentityError(503,'DISPLAY_PROFILE_READ_BACK');
    }
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally { client.release(discard); }
}
