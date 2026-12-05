'use strict';
// Source-only, local HTTP + PGlite. The synthetic pool serializes every query
// and transaction: overlap tests are NOT multi-session PostgreSQL lock tests.
const {test,before,beforeEach,after}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const http=require('node:http');
const ts=require('typescript');
const express=require('express');
const jwt=require('jsonwebtoken');
const {PGlite}=require('@electric-sql/pglite');
const root=path.resolve(__dirname,'..'),uid=n=>`00000000-0000-4000-a000-${String(n).padStart(12,'0')}`;
const [company,other,alice,bob,eve,mallory,sponsor]=Array.from({length:7},(_,i)=>uid(i+1));
process.env.JWT_SECRET='synthetic-private-view-tests';process.env.COMPLIMENTARY_TESTER_IDENTITY='';
let db,server,url,cache,service,queue=Promise.resolve(),held=0,trace=[],released=[],afterQuery,beforeConnect,fault,emissions=0;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function lock(){const prev=queue;let unlock;queue=new Promise(r=>unlock=r);await prev;return unlock;}
async function query(sql,args,client){trace.push({sql,args,client});if(fault&&fault(sql))throw Object.assign(Error('Injected failure'),{code:'55P03'});const result=await db.query(sql,args);if(afterQuery)await afterQuery(sql,args);return{rows:result.rows,rowCount:result.rows.length||result.affectedRows||0};}
const pool={async query(sql,args){assert.equal(held,0,'No nested pool query');const unlock=await lock();try{return await query(sql,args,false);}finally{unlock();}},async connect(){const unlock=await lock();const hook=beforeConnect;beforeConnect=undefined;if(hook)await hook();held++;let done=false;return{query:(sql,args)=>query(sql,args,true),release(discard){assert(!done);done=true;held--;released.push(Boolean(discard));unlock();}};}};
function load(relative){if(cache.has(relative))return cache.get(relative).exports;const filename=path.join(root,'src',relative),module={exports:{}};cache.set(relative,module);const js=ts.transpileModule(fs.readFileSync(filename,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText;
  const scopedRequire=spec=>{if(spec.endsWith('/config/database'))return{pool};if(spec.endsWith('/services/socketAuthorization'))return{emitAuthorizedRoom(){emissions++;}};if(spec.endsWith('/services/chatStorage'))return new Proxy({}, {get:()=>()=>{throw Error('Provider forbidden');}});if(spec==='cloudinary')return{v2:{}};if(spec.startsWith('.'))return load(path.relative(path.join(root,'src'),path.resolve(path.dirname(filename),spec+'.ts')));return require(spec);};
  vm.runInThisContext(`(function(require,module,exports){${js}\n})`,{filename})(scopedRequire,module,module.exports);return module.exports;}
const token=(id=alice,claims={companyId:company})=>jwt.sign({id,...claims},process.env.JWT_SECRET,{expiresIn:'1h'});
async function request(route,body,access=token()){const r=await fetch(url+'/api/chat'+route,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+access,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});return{status:r.status,data:await r.json(),cache:r.headers.get('cache-control')};}
const counts=(access=token(),c=company,a=alice)=>request(`/views?expectedActorId=${a}&expectedCompanyId=${c}`,undefined,access);
const history=(room='direct',query='views=1&limit=200',access=token())=>request(`/room/${room}?${query}`,undefined,access);
async function insert(id=20,sender=bob,room='direct',c=company,date='2020-01-01'){await db.query('INSERT INTO chat_messages(id,sender_id,company_id,room_id,message,created_at) VALUES($1,$2,$3,$4,$5,$6)',[uid(id),sender,c,room,'message '+id,date]);return(await db.query('SELECT * FROM chat_messages WHERE id=$1',[uid(id)])).rows[0];}
async function input(messages,room='direct',actor=alice,c=company){const member=(await db.query('SELECT membership_instance_id FROM chat_room_members WHERE room_id=$1 AND user_id=$2',[room,actor])).rows[0];return{expectedActorId:actor,expectedCompanyId:c,membershipInstanceId:member.membership_instance_id,messages:messages.map(m=>({id:m.id,viewVersion:m.view_version}))};}
const post=(body,access=token(),room='direct')=>request(`/room/${room}/views`,body,access);
const roomCount=result=>result.data.viewState.rooms.find(r=>r.roomId==='direct');
const countRows=async()=>Number((await db.query('SELECT count(*) AS n FROM chat_message_views')).rows[0].n);
before(async()=>{db=new PGlite();const originalQuery=db.query.bind(db);db.query=(sql,args,options)=>sql.startsWith('-- Viewer-private exact')?db.exec(sql).then(results=>results.at(-1)):originalQuery(sql,args,options);cache=new Map();await db.exec(`CREATE TABLE companies(id uuid PRIMARY KEY,is_active boolean DEFAULT true,subscription_status text DEFAULT 'active',subscription_tier text DEFAULT 'pro',subscription_provider text,subscription_current_period_end timestamptz,subscription_expires_at timestamptz);
CREATE TABLE users(id uuid PRIMARY KEY,company_id uuid REFERENCES companies(id),role text DEFAULT 'employee',first_name text DEFAULT 'Synthetic',last_name text DEFAULT 'Viewer',is_active boolean DEFAULT true,must_change_password boolean DEFAULT false,profile_pic text);
CREATE TABLE chat_rooms(id text PRIMARY KEY,company_id uuid REFERENCES companies(id),is_group boolean DEFAULT false,updated_at timestamptz DEFAULT now());
CREATE TABLE chat_room_members(room_id text REFERENCES chat_rooms(id) ON DELETE CASCADE,user_id uuid REFERENCES users(id),PRIMARY KEY(room_id,user_id));
CREATE TABLE chat_attachments(id uuid PRIMARY KEY,room_id text,filename text,mime_type text,size_bytes integer,storage_public_id text,created_at timestamptz);
CREATE TABLE chat_messages(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),sender_id uuid REFERENCES users(id),company_id uuid REFERENCES companies(id),message text,room_id text,attachment_id uuid,created_at timestamptz DEFAULT now());
CREATE TABLE support_tickets(id text PRIMARY KEY,company_id uuid,user_id uuid);`);await require('../scripts/migrate-private-chat-views.cjs').migrate(db);await require('../scripts/migrate-chat-text-requests.cjs').migrate(db);await db.exec(fs.readFileSync(path.join(root,'migrations/20261204_direct_chat_delivery.sql'),'utf8'));const viewedMigration=fs.readFileSync(path.join(root,'migrations/20261205_direct_chat_viewed.sql'),'utf8');await db.exec(viewedMigration);await db.exec(viewedMigration);service=load('services/chatViews.ts');const app=express();app.use(express.json());app.use('/api',load('middleware/trialMiddleware.ts').subscriptionGate);app.use('/api/chat',load('routes/chatRoutes.ts').default);server=http.createServer(app);await new Promise(r=>server.listen(0,'127.0.0.1',r));url=`http://127.0.0.1:${server.address().port}`;});
beforeEach(async()=>{await queue;afterQuery=beforeConnect=fault=undefined;trace=[];released=[];emissions=0;delete process.env.CHAT_DIRECT_DELIVERY_PREVIEW;delete process.env.CHAT_DIRECT_VIEWED_PREVIEW;delete process.env.CHAT_DIRECT_VIEWED_PAUSED;process.env.COMPLIMENTARY_TESTER_IDENTITY='';await db.exec(`TRUNCATE chat_text_requests,chat_message_views,chat_messages,chat_attachments,chat_room_members,chat_rooms,support_tickets,users,companies CASCADE;
INSERT INTO companies(id) VALUES('${company}'),('${other}');
INSERT INTO users(id,company_id) VALUES('${alice}','${company}'),('${bob}','${company}'),('${eve}','${company}'),('${mallory}','${other}'),('${sponsor}','${company}');
INSERT INTO chat_rooms(id,company_id) VALUES('direct','${company}'),('group','${company}'),('foreign','${other}'),('empty','${company}');
INSERT INTO chat_room_members(room_id,user_id) VALUES('direct','${alice}'),('direct','${bob}'),('group','${alice}'),('group','${bob}'),('empty','${alice}'),('foreign','${mallory}');
INSERT INTO support_tickets VALUES('one','${company}','${alice}');`);});
after(async()=>{if(server)await new Promise(r=>server.close(r));if(db)await db.close();});

test('history opt-in returns exact context, legacy shape stays unchanged and read alone never acknowledges',async()=>{const m=await insert();const h=await history();assert.equal(h.status,200);assert.equal(h.cache,'no-store');assert.deepEqual(h.data.viewContext,{actorId:alice,companyId:company,roomId:'direct',membershipInstanceId:(await input([m])).membershipInstanceId});assert.equal(h.data.messages[0].view_version,m.view_version);assert.equal(await countRows(),0);const old=await history('direct','limit=200');assert.equal(old.data.viewContext,undefined);assert.equal(old.data.messages[0].view_version,undefined);assert.equal((await history('direct','views=1')).data.hasMore,undefined);assert.equal((await counts()).cache,'no-store');assert.equal(roomCount(await counts()).unviewedCount,1);});
test('strict route/body validation rejects duplicates, bad versions, support, huge lists, unknown fields and altered scope',async()=>{const m=await insert(),b=await input([m]);for(const patch of [{messages:[]},{messages:[...b.messages,...b.messages]},{messages:Array(101).fill(b.messages[0])},{messages:[{id:m.id,viewVersion:'wrong'}]},{messages:[{...b.messages[0],viewedAt:'now'}]},{membershipInstanceId:'wrong'},{expectedActorId:alice.toUpperCase()},{lastReadAt:'today'}]){assert.equal((await post({...b,...patch})).status,400,JSON.stringify(patch));}assert.equal((await post(b,token(),'support-ticket-one')).status,400);for(const q of ['views=0','views=true','views=1&views=1','views[]=1'])assert.equal((await history('direct',q)).status,400);assert.equal((await request(`/views?expectedActorId=${alice}&expectedCompanyId=${company}&roomId=direct`)).status,400);assert.equal((await post(b,token(bob))).status,403);assert.equal((await counts(token(bob))).status,403);assert.equal(await countRows(),0);});
test('exact idempotent batch, two devices and unobserved pages cannot clear unseen messages',async()=>{const all=[];for(let i=20;i<24;i++)all.push(await insert(i));const h=await history('direct','views=1&limit=2');assert.equal(h.data.hasMore,true);const body=await input(h.data.messages);const results=await Promise.all([post(body),post(body),post(body)]);assert(results.every(r=>r.status===200));assert.deepEqual(results[0].data.acknowledged,body.messages);assert.equal(await countRows(),2);assert.equal(roomCount(await counts()).unviewedCount,2);const older=await history('direct','views=1&limit=2&before='+h.data.nextCursor);assert.equal((await post(await input(older.data.messages))).status,200);assert.equal(roomCount(await counts()).unviewedCount,0);assert.equal(emissions,0);assert(trace.filter(q=>/INSERT INTO chat_message_views/.test(q.sql)).every(q=>q.client));});
test('only own ordinary memberships and incoming messages count; inactive or former senders remain history-visible',async()=>{await insert();await insert(21,alice);await insert(22,mallory,'foreign',other);await insert(23,bob,'support-ticket-one');await db.exec(`DELETE FROM chat_room_members WHERE user_id='${bob}';UPDATE users SET is_active=false,company_id='${other}' WHERE id='${bob}'`);const result=await counts();assert.equal(result.status,200);assert.deepEqual(result.data.viewState.rooms.map(r=>r.roomId),['direct','empty','group']);assert.equal(roomCount(result).unviewedCount,1);const h=await history();assert.equal(h.data.messages.length,2);assert.equal((await post(await input(h.data.messages.filter(m=>m.sender_id!==alice)))).status,200);assert.equal(roomCount(await counts()).unviewedCount,0);});
test('cap probes 100 and unknown/failure never returns a successful zero',async()=>{await db.query(`INSERT INTO chat_messages(id,sender_id,company_id,room_id,message) SELECT gen_random_uuid(),$1,$2,'direct','bulk' FROM generate_series(1,100)`,[bob,company]);let r=roomCount(await counts());assert.equal(r.unviewedCount,99);assert.equal(r.unviewedCountCapped,true);const m=(await history()).data.messages[0];assert.equal((await post(await input([m]))).status,200);r=roomCount(await counts());assert.equal(r.unviewedCount,99);assert.equal(r.unviewedCountCapped,false);fault=sql=>sql.includes('WITH actor AS');const fail=await counts();assert.equal(fail.status,503);assert.equal(fail.data.viewState,undefined);});
test('membership remove/re-add clears old acknowledgements and cannot reuse old incarnation',async()=>{const m=await insert(),old=await input([m]);assert.equal((await post(old)).status,200);await db.query('DELETE FROM chat_room_members WHERE room_id=$1 AND user_id=$2',['direct',alice]);assert.equal(await countRows(),0);await db.query('INSERT INTO chat_room_members(room_id,user_id,membership_instance_id) VALUES($1,$2,$3)',['direct',alice,old.membershipInstanceId]);const current=await input([m]);assert.notEqual(current.membershipInstanceId,old.membershipInstanceId);assert.equal(roomCount(await counts()).unviewedCount,1);const stale=await post(old);assert.equal(stale.status,409);assert.equal(stale.data.refreshRequired,true);assert.equal((await post(current)).status,200);});
test('same generic all-or-nothing response for self-sent, foreign, edited, deleted and fabricated IDs',async()=>{const good=await insert(),self=await insert(21,alice),foreign=await insert(22,mallory,'foreign',other),changed=await insert(23),deleted=await insert(24);await db.query("UPDATE chat_messages SET message='changed' WHERE id=$1",[changed.id]);await db.query('DELETE FROM chat_messages WHERE id=$1',[deleted.id]);let response;for(const bad of [self,foreign,changed,deleted,{id:uid(999),view_version:uid(998)}]){const result=await post(await input([good,bad]));assert.equal(result.status,409);if(response)assert.deepEqual(result.data,response);response=result.data;assert.equal(await countRows(),0);assert(!JSON.stringify(result.data).includes(bad.id));}});
test('content edits unmark but old/null/late insertion and date repair never use a high-water mark',async()=>{const m=await insert(20,bob,'direct',company,null),b=await input([m]);assert.equal((await post(b)).status,200);await db.query("UPDATE chat_messages SET created_at='1900-01-01' WHERE id=$1",[m.id]);assert.equal(roomCount(await counts()).unviewedCount,0);await insert(21,bob,'direct',company,'1800-01-01');await insert(22,bob,'direct',company,null);assert.equal(roomCount(await counts()).unviewedCount,2);await db.query("UPDATE chat_messages SET message='edited' WHERE id=$1",[m.id]);assert.equal(roomCount(await counts()).unviewedCount,3);assert.equal((await post(b)).status,409);assert.equal(await countRows(),1);const newest=(await db.query('SELECT * FROM chat_messages WHERE id=$1',[m.id])).rows[0];assert.equal((await post(await input([newest]))).status,200);await db.query('DELETE FROM chat_messages WHERE id=$1',[m.id]);assert.equal(await countRows(),0);});
for(const [name,sql,status] of [
 ['actor inactive',`UPDATE users SET is_active=false WHERE id='${alice}'`,401],['company inactive',`UPDATE companies SET is_active=false WHERE id='${company}'`,401],
 ['transferred actor',`UPDATE users SET company_id='${other}' WHERE id='${alice}'`,401],['password required',`UPDATE users SET must_change_password=true WHERE id='${alice}'`,403],
 ['subscription revoked',`UPDATE companies SET subscription_status='inactive' WHERE id='${company}'`,402],['sponsor-role unrelated',`UPDATE users SET role='manager' WHERE id='${alice}';DELETE FROM chat_room_members WHERE user_id='${alice}'`,409],
 ['room moved',`UPDATE chat_rooms SET company_id='${other}' WHERE id='direct'`,403],
])test(name+' between gate and transaction fails closed',async()=>{const b=await input([await insert()]);beforeConnect=()=>db.exec(sql);const result=await post(b);assert.equal(result.status,status);assert.equal(await countRows(),0);assert.equal(result.data.viewContext,undefined);});
test('current policy and counts share the same statement snapshot after the request gate',async()=>{await insert();afterQuery=async sql=>{if(sql.includes("LOWER(COALESCE(c.subscription_status, 'inactive'))")){afterQuery=undefined;await db.exec(`UPDATE users SET company_id='${other}' WHERE id='${alice}'`);}};assert.equal((await counts()).status,401);assert.equal(trace.filter(q=>q.sql.includes('WITH actor AS')).length,1);});
test('independent expected/JWT/request-start company constraints and no privileged membership bypass',async()=>{const b=await input([await insert()]);assert.equal((await post({...b,expectedCompanyId:other})).status,401);assert.equal((await post(b,token(alice,{companyId:other}))).status,401);assert.equal((await counts(token(alice,{companyId:other}))).status,401);await db.exec(`UPDATE users SET role='admin' WHERE id='${eve}'`);assert.equal((await post({...b,expectedActorId:eve},token(eve))).status,409);assert.deepEqual((await counts(token(eve),company,eve)).data.viewState.rooms,[]);assert.equal((await post(b,token(alice,{}))).status,200);});
test('complimentary sponsor must remain active owner and expiration parity rejects nonfinite dates',async()=>{const b=await input([await insert()]);process.env.COMPLIMENTARY_TESTER_IDENTITY=`${sponsor}:${company}`;await db.exec(`UPDATE users SET role='boss' WHERE id='${sponsor}';UPDATE companies SET subscription_status='inactive' WHERE id='${company}'`);assert.equal((await counts()).status,200);assert.equal((await post(b)).status,200);beforeConnect=()=>db.exec(`UPDATE users SET role='employee' WHERE id='${sponsor}'`);assert.equal((await post(b)).status,402);process.env.COMPLIMENTARY_TESTER_IDENTITY='';for(const value of ["'infinity'","'-infinity'","'275761-01-01'","now()-interval '1 second'"]){await db.exec(`UPDATE companies SET subscription_status='active',subscription_current_period_end=${value} WHERE id='${company}'`);assert([401,402].includes((await counts()).status));await assert.rejects(service.readChatViewState({userId:alice,requestCompanyId:company,claimedCompanyId:company},{expectedActorId:alice,expectedCompanyId:company}),error=>error.status===402);}});
test('token and entitlement deadlines after message locks are rechecked before committing',async()=>{const b=await input([await insert()]);const expiry=Math.floor(Date.now()/1000)+2;const access=jwt.sign({id:alice,companyId:company,exp:expiry},process.env.JWT_SECRET);afterQuery=async sql=>{if(sql.includes('ORDER BY cm.id FOR SHARE')){afterQuery=undefined;await sleep(Math.max(0,expiry*1000-Date.now()+15));}};assert.equal((await post(b,access)).status,401);assert.equal(await countRows(),0);await db.exec(`UPDATE companies SET subscription_current_period_end=now()+interval '0.2 second' WHERE id='${company}'`);afterQuery=async sql=>{if(sql.includes('ORDER BY cm.id FOR SHARE')){afterQuery=undefined;await sleep(250);}};assert.equal((await post(b)).status,402);assert.equal(await countRows(),0);});
test('lost COMMIT acknowledgement preserves private state and exact retry is safe',async()=>{const b=await input([await insert()]);afterQuery=async sql=>{if(sql==='COMMIT'){afterQuery=undefined;throw Error('Lost COMMIT acknowledgement');}};const uncertain=await post(b);assert.equal(uncertain.status,503);assert.equal(uncertain.data.code,'CHAT_VIEW_UNCERTAIN');assert.equal(released.at(-1),true);assert.equal(await countRows(),1);assert(!trace.some(q=>q.sql==='ROLLBACK'));assert.equal((await post(b)).status,200);assert.equal(await countRows(),1);assert.equal(emissions,0);});
test('failed write rolls back and no receipt or peer-facing telemetry is emitted',async()=>{const b=await input([await insert()]);fault=sql=>sql.includes('INSERT INTO chat_message_views');const result=await post(b);assert.equal(result.status,503);assert.equal(await countRows(),0);assert(trace.some(q=>q.sql==='ROLLBACK'));assert.equal(emissions,0);assert.equal((await db.query('SELECT count(*)::int n FROM chat_text_requests')).rows[0].n,0);});
test('support history stays unchanged and sender save responses include opaque version only',async()=>{await insert(20,bob,'support-ticket-one');const s=await history('support-ticket-one');assert.equal(s.status,200);assert.equal(s.data.viewContext,undefined);assert.equal(s.data.messages[0].view_version,undefined);const result=await request('/message-requests',{expectedActorId:alice,expectedCompanyId:company,requestKey:'private-view-save',roomId:'direct',message:'saved'});assert.equal(result.status,200);assert.match(result.data.message.view_version,/^[0-9a-f-]{36}$/);assert.equal(result.data.message.membership_instance_id,undefined);assert.equal(result.data.message.viewedAt,undefined);assert.equal(await countRows(),0);});

const deliveryPost=(body,access=token(),room='direct')=>request(`/room/${room}/delivery-receipts`,body,access);
async function deliveryLookup(messages, actor=bob, room='direct', overrides={}) {
  const {expectedActorId,expectedCompanyId,membershipInstanceId}=await input(messages,room,actor);
  return request(`/room/${room}/delivery-receipts?`+new URLSearchParams({expectedActorId,expectedCompanyId,membershipInstanceId,
    messages:messages.map(m=>m.id+':'+m.view_version).join(','),...overrides}),undefined,token(actor));
}
const deliveryCount=async()=>Number((await db.query('SELECT count(*) AS n FROM chat_direct_delivery_receipts')).rows[0].n);

test('delivery preview defaults off even after additive migration; sender and private history stay unchanged',async()=>{
 const message=await insert(), body=await input([message]);
 assert.equal((await deliveryPost(body)).status,404);
 assert.equal((await deliveryLookup([message])).status,404);
 assert.equal((await history()).status,200);
 assert.equal(await countRows(),0);assert.equal(await deliveryCount(),0);
 assert(!trace.some(op=>op.sql.includes('chat_direct_delivery_receipts')));
});

test('private read and GET history are not delivery; exact positive recipient ack is only visible to the sender',async()=>{
 process.env.CHAT_DIRECT_DELIVERY_PREVIEW='true';
 const message=await insert(), opposite=await insert(21,alice);
 await history();await post(await input([message]));assert.equal(await countRows(),1);
 const negative=await deliveryLookup([message]);assert.equal(negative.status,200);assert.deepEqual(negative.data.deliveredIds,[]);
 const body=await input([message]);const first=await deliveryPost(body);
 assert.equal(first.status,200);assert.equal(first.cache,'private, no-store');
 assert.deepEqual(first.data.acknowledgedIds,[message.id]);assert.equal(first.data.viewContext,undefined);
 assert.equal((await deliveryPost(body)).status,200);assert.equal(await deliveryCount(),1);
 assert.equal(await countRows(),1);
 const result=await deliveryLookup([message,opposite]);
 assert.equal(result.cache,'private, no-store');assert.deepEqual(Object.keys(result.data),['success','scope','deliveredIds']);
 assert.deepEqual(result.data.deliveredIds,[message.id]);assert.deepEqual((await deliveryLookup([{...message,view_version:uid(950)}])).data.deliveredIds,[]);assert.deepEqual((await deliveryLookup([message],alice)).data.deliveredIds,[]);
 assert.equal(emissions,0);
});

test('invalid content, actor, duplicates, groups, support and legacy ambiguous direct memberships never write delivery',async()=>{
 process.env.CHAT_DIRECT_DELIVERY_PREVIEW='true';
 const message=await insert(), self=await insert(21,alice), body=await input([message]);
 for(const otherMessage of [self,{...message,id:uid(988)},{...message,id:uid(989)}]) {
   assert.equal((await deliveryPost(await input([message,otherMessage]))).status,409);
 }
 assert.equal((await deliveryPost({...body,messages:[body.messages[0],body.messages[0]]})).status,400);
 assert.equal((await deliveryPost(body,token(bob))).status,403);
 assert.equal((await deliveryPost(body,token(),'support-ticket-one')).status,400);
 assert.equal((await deliveryLookup([message,message])).status,400);
 await db.exec("UPDATE chat_rooms SET is_group=TRUE WHERE id='group'");
 const groupMessage=await insert(23,bob,'group');
 assert.equal((await deliveryPost(await input([groupMessage],'group'),token(),'group')).status,409);
 await db.query("INSERT INTO chat_room_members(room_id,user_id) VALUES('direct',$1)",[eve]);
 assert.equal((await deliveryPost(body)).status,409);
 assert.equal((await deliveryLookup([message])).status,409);
 assert.equal(await countRows(),0);assert.equal(await deliveryCount(),0);
});

test('content edit, delete and either membership replacement retire old delivery evidence',async()=>{
 process.env.CHAT_DIRECT_DELIVERY_PREVIEW='true';
 const prior=await insert(), body=await input([prior]);
 assert.equal((await deliveryPost(body)).status,200);
 await db.query("UPDATE chat_messages SET message='edited proof' WHERE id=$1",[prior.id]);
 assert.deepEqual((await deliveryLookup([prior])).data.deliveredIds,[]);
 assert.equal((await deliveryPost(body)).status,409);
 const updated=(await db.query('SELECT * FROM chat_messages WHERE id=$1',[prior.id])).rows[0];
 assert.equal((await deliveryPost(await input([updated]))).status,200);
 for(const id of [bob,alice]) {
   await db.query("DELETE FROM chat_room_members WHERE room_id='direct' AND user_id=$1",[id]);
   await db.query("INSERT INTO chat_room_members(room_id,user_id) VALUES('direct',$1)",[id]);
   assert.deepEqual((await deliveryLookup([updated])).data.deliveredIds,[]);
   assert.equal(await deliveryCount(),0);
   assert.equal((await deliveryPost(await input([updated]))).status,200);
 }
 assert.equal((await deliveryPost(body)).status,409);
 await db.query("DELETE FROM chat_messages WHERE id=$1",[updated.id]);
 assert.equal(await deliveryCount(),0);
});

test('direct text capability needs opt-in history, migration and an exact two-member topology; media metadata cannot be confirmed',async()=>{
 process.env.CHAT_DIRECT_DELIVERY_PREVIEW='true';
 const message=await insert();
 assert.equal((await history()).data.directTextDeliveryAvailable,true);
 assert.equal((await history('direct','limit=200')).data.directTextDeliveryAvailable,undefined);
 await db.exec("UPDATE chat_rooms SET is_group=TRUE WHERE id='group'");
 assert.equal((await history('group')).data.directTextDeliveryAvailable,undefined);
 assert.equal((await history('empty')).data.directTextDeliveryAvailable,undefined);
 const attachment=uid(387);
 await db.query("INSERT INTO chat_attachments(id,room_id) VALUES($1,'direct')",[attachment]);
 await db.query("UPDATE chat_messages SET attachment_id=$1 WHERE id=$2",[attachment,message.id]);
 const current=(await db.query('SELECT * FROM chat_messages WHERE id=$1',[message.id])).rows[0];
 assert.equal((await deliveryPost(await input([current]))).status,409);
 assert.equal(await deliveryCount(),0);
 await db.exec('ALTER TABLE chat_direct_delivery_receipts RENAME TO delivery_migration_missing');
 try { assert.equal((await history()).data.directTextDeliveryAvailable,undefined); }
 finally { await db.exec('ALTER TABLE delivery_migration_missing RENAME TO chat_direct_delivery_receipts'); }
});
test('delivery write rolls back on a database failure and exact retry is safe after ambiguous commit',async()=>{
 process.env.CHAT_DIRECT_DELIVERY_PREVIEW='true';
 const message=await insert(),body=await input([message]);
 fault=sql=>sql.includes('INSERT INTO chat_direct_delivery_receipts');
 assert.equal((await deliveryPost(body)).status,503);assert.equal(await deliveryCount(),0);
 fault=null;
 afterQuery=async sql=>{if(sql==='COMMIT'){afterQuery=undefined;throw Error('Lost COMMIT acknowledgement');}};
 const uncertain=await deliveryPost(body);assert.equal(uncertain.status,503);assert.equal(uncertain.data.code,'CHAT_DELIVERY_UNCERTAIN');
 assert.equal(released.at(-1),true);
 assert.equal((await deliveryPost(body)).status,200);assert.equal(await deliveryCount(),1);
 assert.equal(emissions,0);
});

async function keyedViewedMessage(n,sender=bob) {
 const r=await request('/message-requests',{expectedActorId:sender,expectedCompanyId:company,
  requestKey:'viewed-test-key-'+n,roomId:'direct',message:'Synthetic keyed text '+n},token(sender));
 assert.equal(r.status,200,JSON.stringify(r.data));
 return r.data.message;
}
const identity=(userId=alice)=>({userId,requestCompanyId:company,claimedCompanyId:company});
async function sharingScope(actor=alice,room='direct'){
 const {messages,...value}=await input([],room,actor);
 return service.parseViewedConsentRead(room,value);
}
const sharingFields=({roomId,...value})=>value;
const sharedBody=async(records,grantId)=>service.parseSharedViewedWrite('direct',{...await input(records),grantId});
const share=async(scope,enabled,expectedGrantId)=>service.changeViewedConsent(identity(scope.expectedActorId),
 service.parseViewedConsentWrite(scope.roomId,{...sharingFields(scope),enabled,expectedGrantId}));
const sharedLookup=async(records,actor=bob)=>service.readSharedViewed(identity(actor),service.parseViewRequest('direct',await input(records,'direct',actor)));
test('shared Viewed defaults off; optional tables are not touched even when delivery is enabled',async()=>{
 process.env.CHAT_DIRECT_DELIVERY_PREVIEW='true';
 const scope=await sharingScope(), message=await insert();
 for(const run of [()=>service.readViewedConsent(identity(),scope),()=>share(scope,true,null),()=>sharedLookup([message]),async()=>service.acknowledgeSharedViewed(identity(),await sharedBody([message],uid(90)))]){
  await assert.rejects(run(),{code:'CHAT_VIEWED_DISABLED'});
 }
 assert.equal(trace.some(op=>/chat_direct_viewed/.test(op.sql)),false);
});
test('shared Viewed is prospective, private evidence is never exposed, and revoking removes only shared evidence',async()=>{
 process.env.CHAT_DIRECT_VIEWED_PREVIEW='true';
 const before=await insert(), scope=await sharingScope();
 await post(await input([before]));assert.equal(await countRows(),1);
 assert.deepEqual((await sharedLookup([before])).viewedIds,[]);
 assert.equal((await service.readViewedConsent(identity(),scope)).grantId,null);
 const grant=await share(scope,true,null);assert.match(grant.grantId,/^[0-9a-f-]{36}$/);assert(grant.enabledAt);
 await assert.rejects(share(scope,true,null),{code:'CHAT_VIEWED_STALE'});
 await assert.rejects(service.acknowledgeSharedViewed(identity(),await sharedBody([before],grant.grantId)),{code:'CHAT_VIEWED_STALE'});
 const future=await keyedViewedMessage(21);
 const outgoing=await keyedViewedMessage(22,alice);
 const request=await sharedBody([future],grant.grantId);
 assert.deepEqual((await service.acknowledgeSharedViewed(identity(),request)).acknowledgedIds,[future.id]);
 await service.acknowledgeSharedViewed(identity(),request);
 const result=await sharedLookup([before,future,outgoing]);
 assert.deepEqual(Object.keys(result),['success','scope','viewedIds']);assert.deepEqual(result.viewedIds,[future.id]);
 assert.deepEqual((await sharedLookup([future],alice)).viewedIds,[]);
 assert.equal((await service.readViewedConsent(identity(bob),await sharingScope(bob))).grantId,null);
 await assert.rejects(share(scope,false,uid(900)),{code:'CHAT_VIEWED_STALE'});
 assert.equal((await share(scope,false,grant.grantId)).enabledAt,null);
 assert.deepEqual((await sharedLookup([future])).viewedIds,[]);
 assert.equal(await countRows(),1);
 assert.equal((await db.query('SELECT count(*)::int n FROM chat_direct_viewed_receipts')).rows[0].n,0);
 const replacement=await share(scope,true,null);assert.notEqual(replacement.grantId,grant.grantId);
 await assert.rejects(service.acknowledgeSharedViewed(identity(),request),{code:'CHAT_VIEWED_STALE'});
 assert.equal(emissions,2,"only the original keyed texts emitted events");
});
test('shared Viewed rejects foreign, old, edited, attached and null-date text and never survives peer rejoin',async()=>{
 process.env.CHAT_DIRECT_VIEWED_PREVIEW='true';
 const scope=await sharingScope();
 const g=await share(scope,true,null), now=new Date(Date.now()+10000).toISOString();
 const m=await keyedViewedMessage(21),attached=await insert(22,bob,'direct',company,now),nullDate=await insert(23,bob,'direct',company,null);
 const self=await insert(24,alice,'direct',company,now);
 await db.query('UPDATE chat_messages SET attachment_id=$1 WHERE id=$2',[uid(910),attached.id]);
 for(const invalidRow of [attached,nullDate,self,{...m,id:uid(777)},{...m,view_version:uid(888)}]){
  const body=await sharedBody([invalidRow],g.grantId);
  await assert.rejects(service.acknowledgeSharedViewed(identity(),body),{code:'CHAT_VIEWED_STALE'});
 }
 const good=await sharedBody([m],g.grantId);
 await assert.rejects(service.acknowledgeSharedViewed(identity(bob),good),{code:'CHAT_VIEW_SCOPE_MISMATCH'});
 await service.acknowledgeSharedViewed(identity(),good);
 await db.query("UPDATE chat_messages SET message='a newer version' WHERE id=$1",[m.id]);
 assert.deepEqual((await sharedLookup([m])).viewedIds,[]);
 await db.query("DELETE FROM chat_room_members WHERE room_id='direct' AND user_id=$1",[bob]);
 await db.query("INSERT INTO chat_room_members(room_id,user_id) VALUES('direct',$1)",[bob]);
 assert.equal((await service.readViewedConsent(identity(),scope)).grantId,null);
 assert.deepEqual((await sharedLookup([m])).viewedIds,[]);
 await assert.rejects(service.acknowledgeSharedViewed(identity(),good),{code:'CHAT_VIEWED_STALE'});
 await db.exec("UPDATE chat_rooms SET is_group=TRUE WHERE id='direct'");
 await assert.rejects(share(scope,true,null),{code:'CHAT_VIEWED_STALE'});
});
test('shared Viewed consent and acknowledgement parsers reject implicit consent, unknown scope and invalid grants',async()=>{
 const scope=sharingFields(await sharingScope());
 for(const value of [
  {...scope,enabled:true},{...scope,enabled:'true',expectedGrantId:null},
  {...scope,enabled:false,expectedGrantId:null},{...scope,enabled:true,expectedGrantId:uid(93)},
  {...scope,enabled:true,expectedGrantId:null,viewerId:bob},{...scope,enabled:false,expectedGrantId:'fake'},
 ])assert.throws(()=>service.parseViewedConsentWrite('direct',value),{code:'CHAT_VIEW_INVALID'});
 assert.throws(()=>service.parseViewedConsentRead('support-ticket-one',scope),{code:'CHAT_VIEW_INVALID'});
 const m=await insert(), request=await input([m]);
 for(const value of [{...request,grantId:null},{...request,grantId:uid(93),viewedAt:new Date().toISOString()},
  {...request,grantId:uid(93),messages:[...request.messages,...request.messages]},
 ])assert.throws(()=>service.parseSharedViewedWrite('direct',value),{code:'CHAT_VIEW_INVALID'});
});

test('HTTP shared Viewed cannot reveal repaired old keyed dates, legacy imports or private views',async()=>{
 const scope=sharingFields(await sharingScope());
 const consent='/room/direct/viewed-consent', receipt='/room/direct/viewed-receipts';
 const selfQuery=new URLSearchParams(scope).toString();
 assert.equal((await request(consent+'?'+selfQuery)).status,404);
 assert.equal((await request(receipt,{...scope,grantId:uid(999),messages:[]})).status,404);
 const oldKeyed=await keyedViewedMessage(41);
 await post(await input([oldKeyed]));
 process.env.CHAT_DIRECT_VIEWED_PREVIEW='true';
 const before=await request(consent+'?'+selfQuery);
 assert.equal(before.status,200);assert.equal(before.cache,'private, no-store');assert.equal(before.data.grantId,null);
 const wrongActor=await request(consent+'?'+selfQuery,undefined,token(bob));assert.equal(wrongActor.status,403);
 const optIn=await request(consent,{...scope,enabled:true,expectedGrantId:null});
 assert.equal(optIn.status,200);const grant=optIn.data.grantId;
 await db.query("UPDATE chat_messages SET created_at=clock_timestamp()+interval '1 second' WHERE id=$1",[oldKeyed.id]);
 const legacy=await insert(42,bob,'direct',company,new Date(Date.now()+10000).toISOString());
 const fresh=await keyedViewedMessage(43);
 const write=async rows=>request(receipt,{...await input(rows),grantId:grant});
 for(const bad of [oldKeyed,legacy]) {
  const rejected=await write([fresh,bad]);assert.equal(rejected.status,409);assert.equal(rejected.data.code,'CHAT_VIEWED_STALE');
 }
 const lookup=async rows=>{
  const fields=sharingFields(await sharingScope(bob));
  const query=new URLSearchParams({...fields,messages:rows.map(m=>m.id+':'+m.view_version).join(',')});
  return request(receipt+'?'+query,undefined,token(bob));
 };
 assert.deepEqual((await lookup([oldKeyed,legacy,fresh])).data.viewedIds,[]);
 const ack=await write([fresh]);assert.equal(ack.status,200);assert.equal(ack.cache,'private, no-store');
 const positive=await lookup([oldKeyed,legacy,fresh]);assert.equal(positive.status,200);
 assert.deepEqual(Object.keys(positive.data),['success','scope','viewedIds']);assert.deepEqual(positive.data.viewedIds,[fresh.id]);
 assert.equal((await request(consent,{...scope,enabled:false,expectedGrantId:grant})).status,200);
 assert.deepEqual((await lookup([fresh])).data.viewedIds,[]);
 assert.equal(await countRows(),1,'private evidence unchanged');
 assert.equal(emissions,2,'only the two original keyed sends emitted events');
});

test('recipient eligibility returns exact positive pairs without writing or reporting a shared view',async()=>{
 const route='/room/direct/viewed-eligibility';
 const old=await keyedViewedMessage(51);
 const scope=await sharingScope();
 const disabled=await request(route,{...await input([old]),grantId:uid(91)});
 assert.equal(disabled.status,404);assert.equal(disabled.cache,'private, no-store');
 process.env.CHAT_DIRECT_VIEWED_PREVIEW='true';
 const grant=(await share(scope,true,null)).grantId;
 await db.query("UPDATE chat_messages SET created_at=clock_timestamp()+interval '1 second' WHERE id=$1",[old.id]);
 const imported=await insert(52,bob,'direct',company,new Date(Date.now()+10000).toISOString());
 const eligible=await keyedViewedMessage(53), own=await keyedViewedMessage(54,alice), wrongVersion=await keyedViewedMessage(55);
 const foreign=await insert(56,mallory,'foreign',other);
 const rows=[old,imported,eligible,own,{...wrongVersion,view_version:uid(92)},foreign];
 const body={...await input(rows),grantId:grant};
 const mixed=await request(route,body);
 assert.equal(mixed.status,200);assert.equal(mixed.cache,'private, no-store');
 assert.deepEqual(Object.keys(mixed.data),['success','scope','eligibleIds']);
 assert.deepEqual(mixed.data.scope,{actorId:alice,companyId:company,roomId:'direct',membershipInstanceId:scope.membershipInstanceId});
 assert.deepEqual(mixed.data.eligibleIds,[eligible.id]);
 assert.equal((await request(route,body,token(bob))).status,403);
 const ownPeerBody={...await input([eligible],'direct',bob),grantId:grant};
 assert.equal((await request(route,ownPeerBody,token(bob))).status,409);
 assert.deepEqual((await sharedLookup([eligible])).viewedIds,[]);
 assert.equal(await countRows(),0);
 assert.equal((await db.query('SELECT count(*)::int n FROM chat_direct_viewed_receipts')).rows[0].n,0);
 const pairs=Array.from({length:51},(_,i)=>({id:uid(100+i),viewVersion:uid(95)}));
 assert.deepEqual((await request(route,{...body,messages:pairs.slice(0,50)})).data.eligibleIds,[]);
 assert.equal((await request(route,{...body,messages:pairs})).status,400);
 assert.equal((await request(route,{...body,messages:[pairs[0],pairs[0]]})).status,400);
 assert.equal((await request(route,{...body,consent:true})).status,400);
 await db.query("UPDATE chat_messages SET message='edited after eligibility' WHERE id=$1",[eligible.id]);
 assert.deepEqual((await request(route,body)).data.eligibleIds,[]);
 const receipt='/room/direct/viewed-receipts';
 assert.equal((await request(receipt,{...await input([eligible]),grantId:grant})).status,409);
 await share(scope,false,grant);
 const revoked=await request(route,body);
 assert.equal(revoked.status,409);assert.equal(revoked.data.eligibleIds,undefined);
 const renewed=(await share(scope,true,null)).grantId;
 assert.equal((await request(route,body)).status,409);
 assert.deepEqual((await request(route,{...body,grantId:renewed})).data.eligibleIds,[]);
 assert.equal(emissions,4,'discovery did not broadcast');
});

test('history advertises shared Viewed independently, without disclosing any grant',async()=>{
 const m=await insert();
 assert.equal((await history()).data.directTextViewedAvailable,undefined);
 process.env.CHAT_DIRECT_VIEWED_PREVIEW='true';
 const eligible=(await history()).data;
 assert.equal(eligible.directTextViewedAvailable,true);
 assert.equal(eligible.directTextDeliveryAvailable,undefined);
 assert.equal(eligible.messages[0].id,m.id);
 assert.equal(eligible.messages[0].__direct_viewed,undefined);
 assert.equal((await history('direct','limit=200')).data.directTextViewedAvailable,undefined);
 await share(await sharingScope(),true,null);
 assert.deepEqual((await history()).data,eligible,'history capability does not change with consent');
 await db.exec("UPDATE chat_rooms SET is_group=TRUE WHERE id='group'");
 assert.equal((await history('group')).data.directTextViewedAvailable,undefined);
 assert.equal((await history('empty')).data.directTextViewedAvailable,undefined);
 const support=await history('support-ticket-one','limit=200');
 assert.equal(support.status,200);assert.equal(support.data.directTextViewedAvailable,undefined);
 await db.exec('ALTER TABLE chat_direct_viewed_receipts RENAME TO held_viewed_receipts');
 try {assert.equal((await history()).data.directTextViewedAvailable,undefined);}
 finally {await db.exec('ALTER TABLE held_viewed_receipts RENAME TO chat_direct_viewed_receipts');}
});

test('operational pause blocks all new and sender sharing but allows exact authenticated revocation',async()=>{
 const consent='/room/direct/viewed-consent', receipts='/room/direct/viewed-receipts', eligibility='/room/direct/viewed-eligibility';
 const own=sharingFields(await sharingScope()), peer=sharingFields(await sharingScope(bob));
 const asSender=rows=>receipts+'?'+new URLSearchParams({...peer,messages:rows.map(m=>m.id+':'+m.view_version).join(',')});
 process.env.CHAT_DIRECT_VIEWED_PREVIEW='true';
 process.env.CHAT_DIRECT_DELIVERY_PREVIEW='true';
 const optIn=await request(consent,{...own,enabled:true,expectedGrantId:null}), grantId=optIn.data.grantId;
 assert.equal(optIn.status,200);assert.equal(optIn.data.paused,false);
 const msg=await keyedViewedMessage(61), body=await input([msg]);
 assert.equal((await request(receipts,{...body,grantId})).status,200);
 assert.equal((await deliveryPost(body)).status,200);
 assert.equal((await post(body)).status,200);
 assert.deepEqual((await request(asSender([msg]),undefined,token(bob))).data.viewedIds,[msg.id]);
 process.env.CHAT_DIRECT_VIEWED_PAUSED='true';
 const cap=(await history()).data;
 assert.equal(cap.directTextViewedSettingsAvailable,true);
 assert.equal(cap.directTextViewedAvailable,undefined);
 assert.equal(cap.directTextDeliveryAvailable,true);
 for(const result of [await request(eligibility,{...body,grantId}),await request(receipts,{...body,grantId}),
   await request(asSender([msg]),undefined,token(bob)),await request(consent,{...peer,enabled:true,expectedGrantId:null},token(bob))]){
  assert.equal(result.status,409);assert.equal(result.data.code,'CHAT_VIEWED_PAUSED');assert.equal(result.cache,'private, no-store');
 }
 const settings=await request(consent+'?'+new URLSearchParams(own));
 assert.equal(settings.data.grantId,grantId);assert.equal(settings.data.paused,true);
 assert.equal((await request(consent,{...own,enabled:false,expectedGrantId:grantId},token(bob))).status,403);
 assert.equal((await request(consent,{...own,enabled:false,expectedGrantId:uid(99)})).status,409);
 const revoked=await request(consent,{...own,enabled:false,expectedGrantId:grantId});
 assert.equal(revoked.status,200);assert.equal(revoked.data.grantId,null);assert.equal(revoked.data.paused,true);
 assert.deepEqual((await deliveryLookup([msg])).data.deliveredIds,[msg.id]);assert.equal(await countRows(),1);
 const during=await keyedViewedMessage(62);assert.equal((await history()).data.messages.at(-1).id,during.id);
 delete process.env.CHAT_DIRECT_VIEWED_PAUSED;
 const resumed=await request(consent+'?'+new URLSearchParams(own));
 assert.equal(resumed.data.grantId,null);assert.equal(resumed.data.paused,false);
 assert.deepEqual((await request(asSender([msg,during]),undefined,token(bob))).data.viewedIds,[]);
 assert.equal((await request(receipts,{...body,grantId})).status,409);
 assert.equal((await db.query('SELECT count(*)::int n FROM chat_direct_viewed_receipts')).rows[0].n,0);
});
