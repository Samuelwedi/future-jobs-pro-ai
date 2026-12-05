import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool } from '../config/database';
import { hasComplimentaryAccess } from './complimentaryAccess';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export type ViewIdentity = {
  userId: string; requestCompanyId: string | null; claimedCompanyId: string | null;
  expiresAt?: number; notBefore?: number;
};
type ViewScope = { expectedActorId: string; expectedCompanyId: string };
type ViewedMessage = { id: string; viewVersion: string };
type ViewRequest = ViewScope & { roomId: string; membershipInstanceId: string; messages: ViewedMessage[] };
export class ChatViewError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
const uuid = (value: unknown): value is string => typeof value === 'string' && value.length === 36 && UUID.test(value);
function invalid(): never {
  throw new ChatViewError(400, 'CHAT_VIEW_INVALID', 'A valid private view scope and exact message versions are required.');
}
function stale(): never {
  // Never distinguish a foreign, deleted, edited, self-sent or inaccessible ID.
  throw new ChatViewError(409, 'CHAT_VIEW_STALE', 'The conversation changed. Refresh it before recording viewed messages.');
}
function parseScope(value: any): ViewScope {
  if (!value || !uuid(value.expectedActorId) || !uuid(value.expectedCompanyId)) return invalid();
  return { expectedActorId: value.expectedActorId, expectedCompanyId: value.expectedCompanyId };
}
export function parseViewStateQuery(value: Record<string, unknown>): ViewScope {
  if (Object.keys(value).length !== 2 || Object.keys(value).some(k => !['expectedActorId','expectedCompanyId'].includes(k))) return invalid();
  return parseScope(value);
}
export function parseViewRequest(roomId: unknown, value: any): ViewRequest {
  if (typeof roomId !== 'string' || !roomId || roomId.length > 255 || roomId.trim() !== roomId
    || roomId.includes('\0') || Buffer.from(roomId, 'utf8').toString('utf8') !== roomId
    || roomId.startsWith('support-ticket-') || !value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(k => !['expectedActorId','expectedCompanyId','membershipInstanceId','messages'].includes(k))
    || !uuid(value.membershipInstanceId) || !Array.isArray(value.messages) || value.messages.length < 1 || value.messages.length > 100
    || value.messages.some((m: any) => !m || typeof m !== 'object' || Array.isArray(m)
      || Object.keys(m).length !== 2 || Object.keys(m).some(k => !['id','viewVersion'].includes(k))
      || !uuid(m.id) || !uuid(m.viewVersion))
    || new Set(value.messages.map((m: any) => m.id)).size !== value.messages.length) return invalid();
  return { ...parseScope(value), roomId, membershipInstanceId: value.membershipInstanceId,
    messages: value.messages.map((m: ViewedMessage) => ({ id: m.id, viewVersion: m.viewVersion })) };
}
function assertIdentity(identity: ViewIdentity, input: ViewScope) {
  const now = Date.now() / 1000;
  if (!uuid(identity.userId) || (identity.expiresAt !== undefined && (!Number.isFinite(identity.expiresAt) || now >= identity.expiresAt))
    || (identity.notBefore !== undefined && (!Number.isFinite(identity.notBefore) || now < identity.notBefore))) {
    throw new ChatViewError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required.');
  }
  if (identity.userId !== input.expectedActorId) {
    throw new ChatViewError(403, 'CHAT_VIEW_SCOPE_MISMATCH', 'This view state does not match the signed-in account.');
  }
}
function sponsorFor(companyId: string) {
  const [id, company, extra] = (process.env.COMPLIMENTARY_TESTER_IDENTITY || '').trim().toLowerCase().split(':');
  return !extra && id && company === companyId && hasComplimentaryAccess(id, company) ? id : null;
}
async function authorize(client: PoolClient, identity: ViewIdentity, input: Omit<ViewRequest,'messages'>) {
  assertIdentity(identity, input);
  // Lock order matches saved-text requests: actor/company, sponsor, room,
  // membership, ascending message IDs, ascending view rows. No lock upgrades.
  const row = (await client.query(`SELECT u.id,u.company_id,
      COALESCE((to_jsonb(u)->>'must_change_password')::boolean,FALSE) AS password_required,
      LOWER(COALESCE(c.subscription_status,'inactive')) AS subscription_status,
      COALESCE(c.subscription_current_period_end,c.subscription_expires_at) AS entitlement_ends_at
    FROM users u JOIN companies c ON c.id=u.company_id
    WHERE u.id=$1::uuid AND COALESCE(u.is_active,TRUE)=TRUE
      AND COALESCE(NULLIF(to_jsonb(c)->>'is_active','')::boolean,TRUE)=TRUE
      AND u.company_id=$2::uuid AND ($3::text IS NULL OR u.company_id::text=$3)
      AND ($4::text IS NULL OR u.company_id::text=$4)
    FOR SHARE OF u,c`, [identity.userId,input.expectedCompanyId,identity.requestCompanyId,identity.claimedCompanyId])).rows[0];
  if (!row) throw new ChatViewError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required.');
  if (row.password_required) throw new ChatViewError(403, 'PASSWORD_CHANGE_REQUIRED', 'Change your temporary password before continuing.');
  const sponsor = sponsorFor(input.expectedCompanyId);
  const complimentary = sponsor ? Boolean((await client.query(`SELECT id FROM users
    WHERE id=$1::uuid AND company_id=$2::uuid AND COALESCE(is_active,TRUE)=TRUE
      AND LOWER(role) IN ('boss','owner') FOR SHARE`, [sponsor,input.expectedCompanyId])).rowCount) : false;
  const recheck = () => {
    assertIdentity(identity, input);
    const end = row.entitlement_ends_at ? new Date(row.entitlement_ends_at) : null;
    if (!(complimentary || (['active','trialing'].includes(row.subscription_status)
      && (end ? Number.isFinite(end.getTime()) && end.getTime() > Date.now() : row.subscription_status === 'active')))) {
      throw new ChatViewError(402, 'SUBSCRIPTION_REQUIRED', 'An active subscription or trial is required to use this feature.');
    }
  };
  recheck();
  const room = (await client.query('SELECT company_id FROM chat_rooms WHERE id=$1 FOR SHARE', [input.roomId])).rows[0];
  if (!room || room.company_id !== input.expectedCompanyId) throw new ChatViewError(403, 'CHAT_ACCESS_DENIED', 'Forbidden');
  const member = (await client.query(`SELECT membership_instance_id FROM chat_room_members
    WHERE room_id=$1 AND user_id=$2::uuid FOR SHARE`, [input.roomId,identity.userId])).rows;
  if (member.length !== 1 || member[0].membership_instance_id !== input.membershipInstanceId) return stale();
  recheck();
  return recheck;
}
function context(identity: ViewIdentity, input: ViewRequest) {
  return { actorId: identity.userId, companyId: input.expectedCompanyId, roomId: input.roomId,
    membershipInstanceId: input.membershipInstanceId };
}
type DeliveryScope = Omit<ViewRequest,'messages'>;
export function parseDeliveryLookup(roomId: unknown, query: Record<string,unknown>): ViewRequest {
  const { expectedActorId, expectedCompanyId, membershipInstanceId, messages } = query;
  const entries = typeof messages === 'string' && messages.length <= 3699 ? messages.split(',') : [];
  if (Object.keys(query).length !== 4 || !entries.length || entries.length > 50
    || entries.some(value=>value.length!==73 || value[36]!==':')) return invalid();
  return parseViewRequest(roomId,{ expectedActorId,expectedCompanyId,membershipInstanceId,
    messages:entries.map(value=>({id:value.slice(0,36),viewVersion:value.slice(37)})) });
}

function deliveryStale(): never {
  throw new ChatViewError(409,'CHAT_DELIVERY_STALE','Refresh the direct conversation before checking delivery.');
}

async function directDeliveryTransaction<T>(identity: ViewIdentity, input: DeliveryScope,
  work: (client: PoolClient, peer: {userId:string; membershipId:string})=>Promise<T>, write: boolean, viewed:false|'sharing'|'consent'=false) {
  if (viewed && process.env.CHAT_DIRECT_VIEWED_PREVIEW !== 'true') {
    throw new ChatViewError(404,'CHAT_VIEWED_DISABLED','Shared viewed receipts are unavailable.');
  }
  if (viewed==='sharing' && process.env.CHAT_DIRECT_VIEWED_PAUSED==='true') {
    throw new ChatViewError(409,'CHAT_VIEWED_PAUSED','Read receipt sharing is paused.');
  }
  if (!viewed && process.env.CHAT_DIRECT_DELIVERY_PREVIEW !== 'true') {
    throw new ChatViewError(404,'CHAT_DELIVERY_DISABLED','Direct delivery receipts are unavailable.');
  }
  assertIdentity(identity,input);
  const client = await pool.connect();
  let begun = false, committing = false, discard = false;
  try {
    await client.query('BEGIN'); begun = true;
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='15s'");
    const recheck = await authorize(client,identity,input);
    // authorize has already locked the room and caller membership. Only
    // exact two-member ordinary direct rooms qualify; do not infer a peer
    // from sender IDs or group shape. Other membership rows use SHARE only.
    const { rows } = await client.query(`SELECT member.user_id,member.membership_instance_id,
      u.company_id,COALESCE(u.is_active,TRUE) AS active
      FROM chat_rooms r JOIN chat_room_members member ON member.room_id=r.id
      LEFT JOIN users u ON u.id=member.user_id
      WHERE r.id=$1 AND r.is_group=FALSE
      ORDER BY member.user_id LIMIT 3 FOR SHARE OF member`,[input.roomId]);
    const peer = rows.find(row=>row.user_id!==identity.userId);
    if (rows.length!==2 || !rows.some(row=>row.user_id===identity.userId && row.membership_instance_id===input.membershipInstanceId)
      || !peer || !peer.active || peer.company_id!==input.expectedCompanyId || !uuid(peer.membership_instance_id)) {
      return viewed ? viewedStale() : deliveryStale();
    }
    // The peer's company and active state must remain valid when sharing.
    if (viewed && !(await client.query(`SELECT id FROM users WHERE id=$1::uuid
      AND company_id=$2::uuid AND COALESCE(is_active,TRUE)=TRUE FOR SHARE`,[peer.user_id,input.expectedCompanyId])).rowCount) {
      return viewedStale();
    }
    const value = await work(client,{userId:peer.user_id,membershipId:peer.membership_instance_id});
    recheck();
    if (write) {
      committing = true;
      await client.query('COMMIT');
    } else {
      try { await client.query('ROLLBACK'); begun = false; }
      catch { begun = false; discard = true; throw Error('Could not settle delivery read'); }
      recheck();
    }
    return value;
  } catch (error) {
    if (committing) {
      discard = true;
      if (viewed) throw new ChatViewError(503,'CHAT_VIEWED_UNCERTAIN','Confirmation was lost. Refresh the conversation before trying again.');
      throw new ChatViewError(503,'CHAT_DELIVERY_UNCERTAIN','Delivery confirmation was lost. Retry only the same received message versions.');
    }
    if (begun) { try { await client.query('ROLLBACK'); } catch { discard = true; } }
    else if (!discard && !(error instanceof ChatViewError)) discard = true;
    throw error;
  } finally { client.release(discard); }
}

const deliveryContext = (input: DeliveryScope) => ({ actorId:input.expectedActorId,companyId:input.expectedCompanyId,
  roomId:input.roomId,membershipInstanceId:input.membershipInstanceId });

export async function acknowledgeDirectDelivery(identity: ViewIdentity,input:ViewRequest) {
  return directDeliveryTransaction(identity,input,async (client,peer) => {
    const requested = [...input.messages].sort((a,b)=>a.id.localeCompare(b.id));
    const messages = (await client.query(`SELECT id,view_version FROM chat_messages
      WHERE room_id=$1 AND company_id=$2::uuid AND sender_id=$3::uuid AND attachment_id IS NULL AND id=ANY($4::uuid[])
      ORDER BY id FOR SHARE`,[input.roomId,input.expectedCompanyId,peer.userId,requested.map(m=>m.id)])).rows;
    if (messages.length!==requested.length || messages.some((m,i)=>m.id!==requested[i].id || m.view_version!==requested[i].viewVersion)) return deliveryStale();
    await client.query(`INSERT INTO chat_direct_delivery_receipts(sender_membership_id,recipient_membership_id,message_id,delivery_version)
      SELECT $1::uuid,$2::uuid,received.id,received.version FROM unnest($3::uuid[],$4::uuid[]) AS received(id,version)
      ORDER BY received.id ON CONFLICT(sender_membership_id,recipient_membership_id,message_id) DO UPDATE
        SET delivery_version=EXCLUDED.delivery_version
      WHERE chat_direct_delivery_receipts.delivery_version IS DISTINCT FROM EXCLUDED.delivery_version`,
      [peer.membershipId,input.membershipInstanceId,requested.map(m=>m.id),requested.map(m=>m.viewVersion)]);
    return {success:true as const,scope:deliveryContext(input),acknowledgedIds:input.messages.map(m=>m.id)};
  },true);
}

export async function readDirectDelivery(identity:ViewIdentity,input:ViewRequest) {
  return directDeliveryTransaction(identity,input,async (client,peer) => {
    // Positive evidence only. Missing rows do not mean a push failed or the
    // recipient has not read it. Private view state never enters this query.
    const { rows } = await client.query(`SELECT m.id FROM chat_messages m
      JOIN unnest($6::uuid[],$7::uuid[]) AS requested(id,version) ON requested.id=m.id AND requested.version=m.view_version
      JOIN chat_direct_delivery_receipts d ON d.message_id=m.id AND d.delivery_version=m.view_version
        AND d.sender_membership_id=$4::uuid AND d.recipient_membership_id=$5::uuid
      WHERE m.room_id=$1 AND m.company_id=$2::uuid AND m.sender_id=$3::uuid AND m.attachment_id IS NULL
      ORDER BY m.id`,[input.roomId,input.expectedCompanyId,identity.userId,input.membershipInstanceId,peer.membershipId,input.messages.map(m=>m.id),input.messages.map(m=>m.viewVersion)]);
    return {success:true as const,scope:deliveryContext(input),deliveredIds:rows.map(row=>row.id)};
  },false);
}

function viewedStale(): never {
  throw new ChatViewError(409,'CHAT_VIEWED_STALE','Refresh the conversation and its sharing setting.');
}

type ViewedConsent = DeliveryScope & { enabled:boolean; expectedGrantId:string|null };
type SharedViewedRequest = ViewRequest & { grantId:string };
function parseViewedScope(roomId:unknown,value:Record<string,unknown>):DeliveryScope {
  // Apply the same strict room, UUID and support-room policy as private views.
  const {roomId:room,expectedActorId,expectedCompanyId,membershipInstanceId}=parseViewRequest(roomId,{
    ...value,messages:[{id:value.expectedActorId,viewVersion:value.membershipInstanceId}],
  });
  return {roomId:room,expectedActorId,expectedCompanyId,membershipInstanceId};
}
export function parseViewedConsentRead(roomId:unknown,value:Record<string,unknown>):DeliveryScope {
  if (!value || Object.keys(value).length!==3) return invalid();
  return parseViewedScope(roomId,value);
}
export function parseViewedConsentWrite(roomId:unknown,value:any):ViewedConsent {
  if (!value || typeof value!=='object' || Array.isArray(value)) return invalid();
  const {enabled,expectedGrantId,...scope}=value;
  if (enabled===true ? expectedGrantId!==null : enabled!==false || !uuid(expectedGrantId)) return invalid();
  return {...parseViewedConsentRead(roomId,scope),enabled,expectedGrantId};
}
export function parseSharedViewedWrite(roomId:unknown,value:any):SharedViewedRequest {
  if (!value || typeof value!=='object' || Array.isArray(value)) return invalid();
  const {grantId,...body}=value;
  if (!uuid(grantId)) return invalid();
  return {...parseViewRequest(roomId,body),grantId};
}
export function parseSharedViewedEligibility(roomId:unknown,value:unknown):SharedViewedRequest {
  const parsed=parseSharedViewedWrite(roomId,value);
  if(parsed.messages.length>50) return invalid();
  return parsed;
}
export async function readViewedConsent(identity:ViewIdentity,input:DeliveryScope) {
  return directDeliveryTransaction(identity,input,async(client,peer)=>{
    const {rows}=await client.query(`SELECT grant_id, enabled_at FROM chat_direct_viewed_grants
      WHERE recipient_membership_id=$1::uuid AND sender_membership_id=$2::uuid FOR SHARE`,
    [input.membershipInstanceId,peer.membershipId]);
    return {success:true as const,scope:deliveryContext(input),grantId:rows[0]?.grant_id ?? null,enabledAt:rows[0]?.enabled_at ?? null,paused:process.env.CHAT_DIRECT_VIEWED_PAUSED==='true'};
  },false,'consent');
}
export async function changeViewedConsent(identity:ViewIdentity,input:ViewedConsent) {
  return directDeliveryTransaction(identity,input,async(client,peer)=>{
    const grantId=input.enabled ? randomUUID() : null;
    const result = grantId ? await client.query(`INSERT INTO chat_direct_viewed_grants
      (recipient_membership_id,sender_membership_id,grant_id) VALUES($1::uuid,$2::uuid,$3::uuid)
      ON CONFLICT DO NOTHING RETURNING grant_id,enabled_at`,[input.membershipInstanceId,peer.membershipId,grantId])
      : await client.query(`DELETE FROM chat_direct_viewed_grants
        WHERE recipient_membership_id=$1::uuid AND sender_membership_id=$2::uuid AND grant_id=$3::uuid RETURNING grant_id`,
        [input.membershipInstanceId,peer.membershipId,input.expectedGrantId]);
    if (result.rowCount!==1) return viewedStale();
    return {success:true as const,scope:deliveryContext(input),grantId,enabledAt:grantId ? result.rows[0].enabled_at : null,paused:process.env.CHAT_DIRECT_VIEWED_PAUSED==='true'};
  },true,input.enabled?'sharing':'consent');
}
// Only a version with a recorded original keyed Save after opt-in can be
// shared. Applying the same predicate to discovery, write, and sender read
// prevents date repairs or ordinary imports from gaining eligibility.
const prospectiveKeyedText = `m.attachment_id IS NULL AND btrim(m.message)<>'' AND m.created_at>g.enabled_at
  AND EXISTS(SELECT 1 FROM chat_text_requests origin
    WHERE origin.original_message_id=m.id AND origin.room_id=m.room_id
      AND origin.company_id=m.company_id AND origin.actor_id=m.sender_id
      AND origin.created_at>g.enabled_at)`;

async function eligibleIncomingViewed(client:PoolClient,input:SharedViewedRequest,
  peer:{userId:string;membershipId:string}) {
  const grant=await client.query(`SELECT grant_id FROM chat_direct_viewed_grants
    WHERE recipient_membership_id=$1::uuid AND sender_membership_id=$2::uuid AND grant_id=$3::uuid FOR SHARE`,
  [input.membershipInstanceId,peer.membershipId,input.grantId]);
  if(grant.rowCount!==1) return viewedStale();
  const {rows}=await client.query(`SELECT m.id FROM chat_messages m
    JOIN chat_direct_viewed_grants g ON g.grant_id=$4::uuid AND g.recipient_membership_id=$5::uuid
      AND g.sender_membership_id=$6::uuid
    JOIN unnest($7::uuid[],$8::uuid[]) AS requested(id,version)
      ON requested.id=m.id AND requested.version=m.view_version
    WHERE m.room_id=$1 AND m.company_id=$2::uuid AND m.sender_id=$3::uuid
      AND ${prospectiveKeyedText}
    ORDER BY m.id FOR SHARE OF m`,[input.roomId,input.expectedCompanyId,peer.userId,input.grantId,
    input.membershipInstanceId,peer.membershipId,input.messages.map(m=>m.id),input.messages.map(m=>m.viewVersion)]);
  return rows.map(row=>row.id as string);
}

export async function discoverSharedViewedEligibility(identity:ViewIdentity,input:SharedViewedRequest) {
  return directDeliveryTransaction(identity,input,async(client,peer)=>{
    // Positive evidence for the current recipient's own exact pairs only.
    // This does not record a view or authorize any later write.
    const eligibleIds=await eligibleIncomingViewed(client,input,peer);
    return {success:true as const,scope:deliveryContext(input),eligibleIds};
  },false,'sharing');
}
export async function acknowledgeSharedViewed(identity:ViewIdentity,input:SharedViewedRequest) {
  return directDeliveryTransaction(identity,input,async(client,peer)=>{
    const eligibleIds=await eligibleIncomingViewed(client,input,peer);
    if(eligibleIds.length!==input.messages.length) return viewedStale();
    const requested=[...input.messages].sort((a,b)=>a.id.localeCompare(b.id));
    await client.query(`INSERT INTO chat_direct_viewed_receipts
      (recipient_membership_id,sender_membership_id,grant_id,message_id,viewed_version)
      SELECT $1::uuid,$2::uuid,$3::uuid,observed.id,observed.version
      FROM unnest($4::uuid[],$5::uuid[]) AS observed(id,version)
      ORDER BY observed.id ON CONFLICT (recipient_membership_id,sender_membership_id,grant_id,message_id)
      DO UPDATE SET viewed_version=EXCLUDED.viewed_version
      WHERE chat_direct_viewed_receipts.viewed_version IS DISTINCT FROM EXCLUDED.viewed_version`,
    [input.membershipInstanceId,peer.membershipId,input.grantId,requested.map(m=>m.id),requested.map(m=>m.viewVersion)]);
    return {success:true as const,scope:deliveryContext(input),acknowledgedIds:input.messages.map(m=>m.id)};
  },true,'sharing');
}
export async function readSharedViewed(identity:ViewIdentity,input:ViewRequest) {
  return directDeliveryTransaction(identity,input,async(client,peer)=>{
    const {rows}=await client.query(`SELECT m.id FROM chat_messages m
      JOIN unnest($6::uuid[],$7::uuid[]) AS requested(id,version) ON requested.id=m.id AND requested.version=m.view_version
      JOIN chat_direct_viewed_grants g ON g.sender_membership_id=$4::uuid AND g.recipient_membership_id=$5::uuid
      JOIN chat_direct_viewed_receipts r ON r.sender_membership_id=g.sender_membership_id
        AND r.recipient_membership_id=g.recipient_membership_id AND r.grant_id=g.grant_id
        AND r.message_id=m.id AND r.viewed_version=m.view_version
      WHERE m.room_id=$1 AND m.company_id=$2::uuid AND m.sender_id=$3::uuid
        AND ${prospectiveKeyedText}
      ORDER BY m.id FOR SHARE OF g,m`,[input.roomId,input.expectedCompanyId,identity.userId,input.membershipInstanceId,peer.membershipId,input.messages.map(m=>m.id),input.messages.map(m=>m.viewVersion)]);
    return {success:true as const,scope:deliveryContext(input),viewedIds:rows.map(r=>r.id)};
  },false,'sharing');
}

export async function acknowledgeChatViews(identity: ViewIdentity, input: ViewRequest) {
  assertIdentity(identity, input);
  const client = await pool.connect();
  let begun = false, commitAttempted = false, discard = false;
  try {
    await client.query('BEGIN'); begun = true;
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='15s'");
    const recheck = await authorize(client, identity, input);
    const requested = [...input.messages].sort((a,b) => a.id.localeCompare(b.id));
    // Match history visibility: sender must exist, but need not still be active,
    // in the company or a room member. Those facts are not historical visibility.
    const messages = (await client.query(`SELECT cm.id,cm.view_version FROM chat_messages cm
      JOIN users sender ON sender.id=cm.sender_id
      WHERE cm.room_id=$1 AND cm.company_id=$2::uuid AND cm.sender_id<>$3::uuid
        AND cm.id=ANY($4::uuid[]) ORDER BY cm.id FOR SHARE OF cm`,
    [input.roomId,input.expectedCompanyId,identity.userId,requested.map(m => m.id)])).rows;
    recheck();
    if (messages.length !== requested.length || messages.some((m,i) => m.id !== requested[i].id || m.view_version !== requested[i].viewVersion)) return stale();
    await client.query(`INSERT INTO chat_message_views(membership_instance_id,message_id,view_version)
      SELECT $1::uuid,requested.id,requested.version FROM unnest($2::uuid[],$3::uuid[]) AS requested(id,version)
      ORDER BY requested.id ON CONFLICT(membership_instance_id,message_id)
      DO UPDATE SET view_version=EXCLUDED.view_version`,
    [input.membershipInstanceId,requested.map(m => m.id),requested.map(m => m.viewVersion)]);
    recheck();
    commitAttempted = true;
    await client.query('COMMIT');
    return { success: true as const, viewContext: context(identity,input), acknowledged: input.messages };
  } catch (error) {
    if (commitAttempted) {
      discard = true;
      throw new ChatViewError(503, 'CHAT_VIEW_UNCERTAIN', 'View confirmation was lost. Retry the same observed message versions or refresh.');
    }
    if (begun) { try { await client.query('ROLLBACK'); } catch { discard = true; } }
    else discard = true;
    throw error;
  } finally { client.release(discard); }
}

export async function readChatViewState(identity: ViewIdentity, input: ViewScope) {
  assertIdentity(identity,input);
  const sponsor = sponsorFor(input.expectedCompanyId);
  // Policy, membership incarnation, current messages and matching versions are
  // read in ONE SQL snapshot. No count is joined onto an earlier room-list read.
  const result = await pool.query(`WITH actor AS (
    SELECT u.id,u.company_id,
      COALESCE(c.subscription_current_period_end,c.subscription_expires_at) AS entitlement_ends_at,
      EXISTS (SELECT 1 FROM users sponsor WHERE sponsor.id=$5::uuid
        AND sponsor.company_id=u.company_id AND COALESCE(sponsor.is_active,TRUE)=TRUE
        AND LOWER(sponsor.role) IN ('boss','owner')) AS complimentary,
      COALESCE((to_jsonb(u)->>'must_change_password')::boolean,FALSE) AS password_required,
      ((EXISTS (SELECT 1 FROM users sponsor WHERE sponsor.id=$5::uuid
          AND sponsor.company_id=u.company_id AND COALESCE(sponsor.is_active,TRUE)=TRUE
          AND LOWER(sponsor.role) IN ('boss','owner')))
        OR (LOWER(COALESCE(c.subscription_status,'inactive')) IN ('active','trialing') AND (
          (COALESCE(c.subscription_current_period_end,c.subscription_expires_at) IS NULL AND LOWER(c.subscription_status)='active')
          OR (isfinite(COALESCE(c.subscription_current_period_end,c.subscription_expires_at))
            AND floor(extract(epoch FROM COALESCE(c.subscription_current_period_end,c.subscription_expires_at))*1000)<=8640000000000000
            AND date_trunc('milliseconds',COALESCE(c.subscription_current_period_end,c.subscription_expires_at))
              > date_trunc('milliseconds',statement_timestamp()))))) AS entitled
    FROM users u JOIN companies c ON c.id=u.company_id
    WHERE u.id=$1::uuid AND u.company_id=$2::uuid AND COALESCE(u.is_active,TRUE)=TRUE
      AND COALESCE(NULLIF(to_jsonb(c)->>'is_active','')::boolean,TRUE)=TRUE
      AND ($3::text IS NULL OR u.company_id::text=$3) AND ($4::text IS NULL OR u.company_id::text=$4)
  ), rooms AS (
    SELECT cr.id,member.membership_instance_id,counts.n
    FROM actor JOIN chat_rooms cr ON cr.company_id=actor.company_id
    JOIN chat_room_members member ON member.room_id=cr.id AND member.user_id=actor.id
    CROSS JOIN LATERAL (
      SELECT count(*)::integer AS n FROM (
        SELECT cm.id FROM chat_messages cm JOIN users sender ON sender.id=cm.sender_id
        WHERE cm.room_id=cr.id AND cm.company_id=cr.company_id AND cm.sender_id<>actor.id
          AND NOT EXISTS (SELECT 1 FROM chat_message_views v
            WHERE v.membership_instance_id=member.membership_instance_id AND v.message_id=cm.id AND v.view_version=cm.view_version)
        LIMIT 100
      ) unviewed
    ) counts
    WHERE NOT actor.password_required AND actor.entitled AND cr.id NOT LIKE 'support-ticket-%'
  ) SELECT EXISTS(SELECT 1 FROM actor) AS actor_exists,
    COALESCE((SELECT password_required FROM actor),FALSE) AS password_required,
    COALESCE((SELECT entitled FROM actor),FALSE) AS entitled,
    (SELECT entitlement_ends_at FROM actor) AS entitlement_ends_at,
    COALESCE((SELECT complimentary FROM actor),FALSE) AS complimentary,rooms.*
    FROM (SELECT 1) seed LEFT JOIN rooms ON TRUE ORDER BY rooms.id`,
  [identity.userId,input.expectedCompanyId,identity.requestCompanyId,identity.claimedCompanyId,sponsor]);
  assertIdentity(identity,input);
  const policy = result.rows[0];
  if (!policy?.actor_exists) throw new ChatViewError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required.');
  if (policy.password_required) throw new ChatViewError(403, 'PASSWORD_CHANGE_REQUIRED', 'Change your temporary password before continuing.');
  const end = policy.entitlement_ends_at ? new Date(policy.entitlement_ends_at) : null;
  if (!policy.entitled || (!policy.complimentary && end && (!Number.isFinite(end.getTime()) || end.getTime() <= Date.now()))) throw new ChatViewError(402, 'SUBSCRIPTION_REQUIRED', 'An active subscription or trial is required to use this feature.');
  const rooms = result.rows.filter(r => r.id).map(r => ({ roomId: r.id, membershipInstanceId: r.membership_instance_id,
    unviewedCount: Math.min(r.n,99), unviewedCountCapped: r.n > 99 }));
  return { success: true as const, viewState: { actorId: identity.userId, companyId: input.expectedCompanyId,
    rooms, historyPolicy: 'unmarked_until_viewed' as const } };
}
export function chatViewFailure(error: any) {
  if (error instanceof ChatViewError) return { status: error.status, body: { success: false, code: error.code,
    message: error.message, ...(error.code === 'CHAT_VIEW_STALE' ? { refreshRequired: true } : {}) } };
  return { status: 503, body: { success: false, code: 'CHAT_VIEW_UNAVAILABLE',
    message: 'Private view state is unavailable. Refresh or retry the same observed message versions later.' } };
}
