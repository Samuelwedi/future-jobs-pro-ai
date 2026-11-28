process.env.TS_NODE_PROJECT=require('node:path').join(__dirname,'../tsconfig.json');require('ts-node/register/transpile-only');
const {test,before,beforeEach,after}=require('node:test'),assert=require('node:assert/strict'),express=require('express'),{PGlite}=require('@electric-sql/pglite');
const {pool}=require('../src/config/database'),auth=require('../src/utils/auth');
const actor='00000000-0000-4000-8000-000000000001',company='00000000-0000-4000-8000-000000000002',project='00000000-0000-4000-8000-000000000003',foreign='00000000-0000-4000-8000-000000000004';
let db,server,base,expired=false,mutation='',expireFinal=false;
auth.verifyToken=()=>{if(expired)throw Error('expiry');return{id:actor,role:'boss',companyId:company};};
pool.query=async(sql,args)=>{const r=await db.query(sql,args);if(sql.includes('unnest(')){if(expireFinal)expired=true;}else if(sql.includes('LIMIT 101')&&mutation){const change=mutation;mutation='';if(change==='EXPIRE')expired=true;else await db.exec(change);}return{...r,rowCount:r.rows.length};};
before(async()=>{db=new PGlite();await db.exec('CREATE TABLE users(id UUID,company_id UUID,role TEXT,is_active BOOLEAN);CREATE TABLE projects(id UUID,company_id UUID,archived_at TIMESTAMPTZ);CREATE TABLE shifts(id UUID,project_id UUID,name TEXT,date DATE,start_time TIME,end_time TIME,attachment_url TEXT,user_id UUID,notes TEXT);');const app=express();app.get('/schedule/projects/:projectId/shifts',require('../src/routes/projectScheduleRead').projectScheduleRead);app.use('/projects',require('../src/routes/projectRoutes').default);server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));base=`http://127.0.0.1:${server.address().port}`;});
beforeEach(async()=>{expired=false;mutation='';expireFinal=false;await db.exec(`TRUNCATE users,projects,shifts;INSERT INTO users VALUES('${actor}','${company}','worker',TRUE);INSERT INTO projects(id,company_id,archived_at) VALUES('${project}','${company}',NULL),('${foreign}','${foreign}',NULL);INSERT INTO shifts VALUES('${actor}','${project}','Morning','2026-11-12','09:00','10:00','secret','${actor}','private');`);});
after(async()=>{await new Promise(r=>server.close(r));await pool.end();await db.close();});
async function get(overrides={},id=project){const q=new URLSearchParams({start:'2026-11-01',end:'2026-11-30',expectedActorId:actor,expectedCompanyId:company,...overrides});const response=await fetch(base+`/schedule/projects/${id}/shifts?`+q);return{status:response.status,body:await response.json()};}
test('ordinary worker reads exact scalar project facts and scope only',async()=>{const r=await get();assert.equal(r.status,200);assert.deepEqual(r.body,{success:true,context:{actorId:actor,companyId:company,projectId:project},dateRange:{start:'2026-11-01',end:'2026-11-30'},shifts:[{id:actor,projectId:project,name:'Morning',date:'2026-11-12',startTime:'09:00:00',endTime:'10:00:00'}],hasMore:false,limit:100});});
test('archived projects remain read-only visible and no writes occur',async()=>{await db.exec('UPDATE projects SET archived_at=now()');assert.equal((await get()).status,200);assert.equal((await db.query('SELECT count(*)::int n FROM shifts')).rows[0].n,1);});
for(const role of ['employee','boss','manager','admin','owner'])test('existing company read policy role '+role,async()=>{await db.query('UPDATE users SET role=$1',[role]);assert.equal((await get()).status,200);});
for(const [start,end] of [['2026-02-29','2026-03-01'],['2026-04-31','2026-05-01'],['0000-01-01','0000-01-02'],['2026-11-01','2026-12-02'],['2026-12-01','2026-11-01'],['2026-1-01','2026-01-01']])test('reject invalid/range '+start+end,async()=>assert.equal((await get({start,end})).status,400));
test('leap date and 31-day inclusive range accepted',async()=>{assert.equal((await get({start:'2024-02-29',end:'2024-03-30'})).status,200);});
test('expected identity and company plus foreign project fail closed',async()=>{assert.equal((await get({expectedActorId:foreign})).status,403);assert.equal((await get({expectedCompanyId:foreign})).status,403);assert.equal((await get({},foreign)).status,403);});
test('inactive and expired actor denied',async()=>{expired=true;assert.equal((await get()).status,401);expired=false;await db.exec('UPDATE users SET is_active=FALSE');assert.equal((await get()).status,401);});
for(const [name,change] of Object.entries({inactive:'UPDATE users SET is_active=FALSE',tenant:`UPDATE users SET company_id='${foreign}'`,project:`UPDATE projects SET company_id='${foreign}' WHERE id='${project}'`,shift:`UPDATE shifts SET project_id='${foreign}'`,deleted:'DELETE FROM shifts',expired:'EXPIRE'}))test('final '+name+' change suppresses snapshot',async()=>{mutation=change;assert.deepEqual(await get(),{status:403,body:{success:false,message:'Access unavailable'}});});
test('token expires during final DB check',async()=>{expireFinal=true;assert.equal((await get()).status,403);});
test('empty result still verifies project and active actor',async()=>{await db.exec('DELETE FROM shifts');assert.deepEqual((await get()).body.shifts,[]);mutation='UPDATE users SET is_active=FALSE';assert.equal((await get()).status,403);});
test('100 rows and explicit overflow, never unbounded output',async()=>{await db.exec(`DELETE FROM shifts;INSERT INTO shifts(id,project_id,name,date,start_time,end_time) SELECT ('10000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'${project}','Shift','2026-11-12','09:00','10:00' FROM generate_series(1,102) n`);const r=await get();assert.equal(r.body.shifts.length,100);assert.equal(r.body.hasMore,true);assert.equal(r.body.shifts[99].id,'10000000-0000-4000-8000-000000000100');});
test('malformed or duplicate scope/range inputs rejected',async()=>{assert.equal((await get({},'not-a-uuid')).status,400);const r=await fetch(base+`/schedule/projects/${project}/shifts?start=2026-11-01&start=2026-11-02&end=2026-11-30&expectedActorId=${actor}&expectedCompanyId=${company}`);assert.equal(r.status,400);});

test('hub context route returns only scoped ID/name/archive and rejects a foreign actor or project',async()=>{
 const url=base+'/projects/'+project+'/hub-overview';
 const read=(id=actor,companyId=company,override=url)=>fetch(override,{headers:{'X-Project-Actor':id,'X-Project-Company':companyId}});
 await db.exec("ALTER TABLE projects ADD COLUMN IF NOT EXISTS name text");
 await db.query("UPDATE projects SET name='Authorized Hub' WHERE id=$1",[project]);
 const good=await read();
 assert.equal(good.status,200);assert.equal(good.headers.get('cache-control'),'no-store');
 assert.deepEqual(await good.json(),{success:true,context:{actorId:actor,companyId:company,projectId:project},project:{id:project,name:'Authorized Hub',archived:false}});
 assert.equal((await read(foreign)).status,403);
 assert.equal((await read(actor,foreign)).status,403);
 assert.equal((await read(actor,company,base+'/projects/'+foreign+'/hub-overview')).status,403);
 await db.exec('UPDATE users SET is_active=false');
 assert.equal((await read()).status,403);
});
