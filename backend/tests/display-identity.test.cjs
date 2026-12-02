'use strict';
const {before,after,test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),jwt=require('jsonwebtoken'),express=require('express');
const {PGlite}=require('@electric-sql/pglite');
process.env.JWT_SECRET='disposable-display-profile-fixture';
process.env.DATABASE_URL='postgres://unused:unused@127.0.0.1:1/unused';
delete process.env.DISPLAY_PROFILE_ENABLED;
const {pool}=require('../dist/config/database');
const original={query:pool.query,connect:pool.connect};
const {readDisplayChange}=require('../dist/services/displayIdentity');
const fixtureId=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const [owner,peer,company,other]=[1,2,11,12].map(fixtureId);
const scope={expectedActorId:owner,expectedCompanyId:company};
let db,server,origin,profileQueries=0, failCommit=false, providerDiscard=false;
const query=async(sql,args)=>{
  if (sql.includes('user_display_profiles')) profileQueries++;
  const result=await db.query(sql,args);
  if(sql==='COMMIT' && failCommit){failCommit=false;throw Error('synthetic lost acknowledgement');}
  return {rows:result.rows,rowCount:result.rows.length||result.affectedRows||0};
};
async function call(method,{body,params=scope,actor=owner,claims={},gated=false}={}) {
  const token=actor?jwt.sign({id:actor,...claims},process.env.JWT_SECRET,{expiresIn:'5m'}):null;
  const url=origin+(gated?'/gated':'/api')+'/users/me/display-profile'+(method==='GET'?'?'+new URLSearchParams(params):'');
  const result=await fetch(url,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  return {status:result.status,cache:result.headers.get('cache-control'),...(await result.json())};
}
const put=(displayName,expectedRevision,extra={})=>call('PUT',{body:{...scope,displayName,expectedRevision},...extra});
before(async()=>{
  db=new PGlite();
  await db.exec(`CREATE TABLE companies(id uuid PRIMARY KEY,is_active boolean NOT NULL DEFAULT true,subscription_status text DEFAULT 'active',
    subscription_tier text,subscription_provider text,subscription_current_period_end timestamptz,subscription_expires_at timestamptz);
    CREATE TABLE users(id uuid PRIMARY KEY,company_id uuid NOT NULL REFERENCES companies(id),is_active bool DEFAULT true,
      first_name text,last_name text,full_name text,profile_pic text,role text,must_change_password bool DEFAULT false);`);
  for (const id of [company,other]) await db.query('INSERT INTO companies(id) VALUES($1)',[id]);
  for (const id of [owner,peer]) await db.query("INSERT INTO users(id,company_id,first_name,last_name,full_name,profile_pic) VALUES($1,$2,'Legal','Example','Legal Example','existing-avatar')",[id,company]);
  pool.query=query;
  pool.connect=async()=>({query,release:discard=>{providerDiscard=discard;}});
  const app=express();app.use(express.json());
  const users=require('../dist/routes/userRoutes').default;
  app.use('/api/users',users);
  app.use('/gated',require('../dist/middleware/trialMiddleware').subscriptionGate);
  app.use('/gated/users',users);
  server=await new Promise(resolve=>{const bound=app.listen(0,'127.0.0.1',()=>resolve(bound));});
  origin='http://127.0.0.1:'+server.address().port;
});
after(async()=>{
  await new Promise(resolve=>server?.close(resolve));
  pool.query=original.query;pool.connect=original.connect;
  await db?.close();
});
test('mounted default-off endpoints never query a missing preview schema',async()=>{
  assert.equal((await call('GET')).status,404);assert.equal((await put('Name',null)).status,404);
  assert.equal(profileQueries,0);
  process.env.DISPLAY_PROFILE_ENABLED='true';
  assert.equal((await call('GET')).status,503);
  const sql=fs.readFileSync(path.join(__dirname,'../migrations/20261202_display_identity.sql'),'utf8');
  await db.exec(sql);await db.exec(sql);
  assert.deepEqual((await call('GET')).profile,{displayName:null,revision:null});
});
test('alias persists with exact Unicode normalization, and legal name and avatar remain unchanged',async()=>{
 const result=await put('  Jose\u0301\u00a0🧰  ',null);
 assert.equal(result.status,200);assert.equal(result.cache,'private, no-store');
 assert.equal(result.profile.displayName,'José 🧰');assert.match(result.profile.revision,/^[0-9a-f-]+$/);
 assert.deepEqual((await call('GET')).profile,result.profile);
 assert.deepEqual((await db.query('SELECT first_name,last_name,full_name,profile_pic FROM users WHERE id=$1',[owner])).rows[0],
  {first_name:'Legal',last_name:'Example',full_name:'Legal Example',profile_pic:'existing-avatar'});
 const peerResult=await call('GET',{actor:peer,params:{...scope,expectedActorId:peer}});
 assert.deepEqual(peerResult.profile,{displayName:null,revision:null});
});
test('no-op preserves revision, stale edits and ABA after clear do not overwrite',async()=>{
 const old=(await call('GET')).profile;
 assert.deepEqual((await put(old.displayName,old.revision)).profile,old);
 assert.equal((await put('Stale',null)).status,409);
 const cleared=(await put(null,old.revision)).profile;
 assert.equal(cleared.displayName,null);assert.notEqual(cleared.revision,old.revision);
 assert.equal((await put('Stale',old.revision)).status,409);
 assert.equal((await put('Stale',null)).status,409);
 assert.equal((await put('Back',cleared.revision)).profile.displayName,'Back');
});
test('untrusted scope, stale claimed company, inactive or temporary-password accounts fail closed',async()=>{
 assert.equal((await call('GET',{actor:null})).status,401);
 assert.equal((await call('GET',{actor:peer})).status,403);
 assert.equal((await call('GET',{claims:{companyId:other}})).status,403);
 assert.equal((await call('GET',{params:{...scope,expectedCompanyId:other}})).status,403);
 await db.query('UPDATE users SET must_change_password=TRUE WHERE id=$1',[owner]);
 assert.equal((await call('GET')).status,403);assert.equal((await put('Denied',null)).status,403);
 await db.query('UPDATE users SET must_change_password=FALSE,is_active=FALSE WHERE id=$1',[owner]);
 assert.equal((await call('GET')).status,401);
 await db.query('UPDATE users SET is_active=TRUE WHERE id=$1',[owner]);
 await db.query('UPDATE companies SET is_active=FALSE WHERE id=$1',[company]);
 assert.equal((await call('GET')).status,403);
 await db.query('UPDATE companies SET is_active=TRUE WHERE id=$1',[company]);
});
test('company changes do not carry aliases across tenant boundaries',async()=>{
 await db.query('UPDATE users SET company_id=$1 WHERE id=$2',[other,owner]);
 assert.equal((await call('GET')).status,403);
 assert.deepEqual((await call('GET',{params:{...scope,expectedCompanyId:other},claims:{companyId:other}})).profile,{displayName:null,revision:null});
 await db.query('UPDATE users SET company_id=$1 WHERE id=$2',[company,owner]);
});
test('malformed shape, identifiers, lengths, control codes and invisible names fail',async()=>{
 for (const displayName of ['', '\u200d', '\u202eABC', '\nName', '\ud800', 'A'.repeat(61), 17, {x:'Name'}])
   assert.throws(()=>readDisplayChange({...scope,displayName,expectedRevision:null}),{code:'DISPLAY_PROFILE_INVALID'});
 for (const body of [{...scope,displayName:'Name',expectedRevision:'wrong'}, {...scope,displayName:'Name',expectedRevision:null,firstName:'forbidden'}])
   assert.equal((await call('PUT',{body})).status,400);
 for (const displayName of ['مرحبا', 'ዮሐንስ','👩🏽‍💻','𐐀'.repeat(60)])
   assert.equal(readDisplayChange({...scope,displayName,expectedRevision:null}).displayName,displayName);
});
test('ambiguous commit must be reconciled by read, never by automatic replacement',async()=>{
 const old=(await call('GET')).profile;failCommit=true;
 const lost=await put('Read back',old.revision);
 assert.equal(lost.status,503);assert.equal(lost.code,'DISPLAY_PROFILE_READ_BACK');assert.equal(providerDiscard,true);
 const read=await call('GET');assert.equal(read.profile.displayName,'Read back');
 assert.equal((await put('Stale retry',old.revision)).status,409);
});

test('existing subscription gate admits entitled owner and denies lapsed accounts before mutation',async()=>{
 const old=(await call('GET',{gated:true})).profile;
 assert.equal(old.displayName,'Read back');
 await db.query("UPDATE companies SET subscription_status='inactive' WHERE id=$1",[company]);
 assert.equal((await put('Not allowed',old.revision,{gated:true})).status,402);
 await db.query("UPDATE companies SET subscription_status='active' WHERE id=$1",[company]);
 assert.deepEqual((await call('GET',{gated:true})).profile,old);
});
