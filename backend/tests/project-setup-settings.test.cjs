const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const express = require('express');
const jwt = require('jsonwebtoken');
process.env.TS_NODE_PROJECT = path.join(__dirname, '../tsconfig.json');
process.env.JWT_SECRET = 'isolated-project-setup-fixture';
require('ts-node/register/transpile-only');
const { pool } = require('../src/config/database');
const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const blank = {deadline_date:null,work_expectations:null};
// Loads the held mobile and web transport source, substitutes only platform
// I/O, and sends both over localhost to the same Express/PostgreSQL fixture.
const vm = require('node:vm');
const ts = require('typescript');
const fromSource = (file, context) => {
  const ctx = {...context,exports:{}};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'), {
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},
  }).outputText,ctx);
  return ctx.exports;
};
const pairedTransports = (origin) => {
  const limitedFetch = (url, init) => {
    const u = new URL(url);
    if (u.origin !== origin || !/^\/(api\/)?projects\//.test(u.pathname)) throw Error('Fixture only allows local project requests');
    return fetch(origin+u.pathname.replace(/^\/api(?=\/)/,'')+u.search,init);
  };
  const user = role => ({id:role,companyId:a,role,token:jwt.sign({id:role,companyId:a,role},process.env.JWT_SECRET)});
  const webOwner=user('manager'), mobileOwner=user('boss');
  const web = fromSource(path.resolve(__dirname,'../../web/src/services/projectSession.ts'),{
    AbortController,navigator:{onLine:true},window:{setTimeout,clearTimeout},fetch:limitedFetch,
    require(n){ if(n==='./api') return {API_BASE:origin};
      if(n==='./authSession') return {captureAuthSession:()=>({isCurrent:()=>true})};
      if(n==='./chatSession') return {chatOwnerKey:x=>JSON.stringify(x),readChatOwner:()=>webOwner};
      throw Error(n); },
  }).openProjectSession(webOwner,()=>true);
  let requestHook;
  const request = async(method,url,body,cfg) => {
    const config = await requestHook({...cfg,headers:{...cfg.headers}});
    const resp = await limitedFetch(origin+url,{method,headers:{...config.headers,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
    if (!resp.ok) throw Object.assign(new Error('HTTP failure'),{response:{status:resp.status}});
    return {data:await resp.json()};
  };
  const native = fromSource(path.resolve(__dirname,'../../mobile/src/services/api.ts'),{
    __DEV__:false,process:{env:{EXPO_PUBLIC_API_URL:origin}},console,
    require(n){
      if(n==='axios') return {__esModule:true,default:{create:()=>({
        interceptors:{request:{use(fn){requestHook=fn;}},response:{use(){}}},
        get:(url,cfg)=>request('GET',url,null,cfg),patch:(url,body,cfg)=>request('PATCH',url,body,cfg),
      })}};
      if(n==='expo-secure-store') return {getItemAsync:async()=>JSON.stringify(mobileOwner)};
      if(n==='react-native') return {Platform:{OS:'ios'}};
      if(n==='./offlineService') return {checkOnlineStatus:async()=>true,queueAction:()=>{throw Error('Unexpected queue');}};
      if(['../utils/uploadMetadata','expo-file-system/legacy'].includes(n)) return {};
      throw Error(n);
    },
  }).api;
  native.token=mobileOwner.token;
  return {web,native:native.openProjectSetup(id,mobileOwner,()=>true)};
};

const crossSurface = async server => {
  const {web,native:p}=pairedTransports('http://127.0.0.1:'+server.address().port);
  const native=await p;
  const fromWeb=await web.loadSetup(id), fromMobile=await native.read();
  assert.equal(fromWeb.work_expectations,null);
  assert.equal(fromMobile.deadline_date,null);
  const spoken='إصلاح\nኣገልግሎት';
  const w=await web.saveSetup(id,fromWeb,{...fromWeb,work_expectations:spoken});
  assert.equal(w.work_expectations,spoken);
  const m=await native.save(fromMobile,{...fromMobile,deadline_date:'2028-02-29'});
  assert.equal(m.work_expectations,spoken);
  assert.equal(m.deadline_date,'2028-02-29');
  await assert.rejects(web.saveSetup(id,w,{...w,deadline_date:'2032-02-29'}),{code:'PROJECT_SETUP_CONFLICT'});
  const current=await web.loadSetup(id);
  assert.equal(current.deadline_date,'2028-02-29');
  await web.saveSetup(id,current,{deadline_date:null,work_expectations:null});
  await assert.rejects(native.save(m,{...m,deadline_date:'2032-02-29'}),{code:'PROJECT_SETUP_CONFLICT'});
  const latest=await native.read();
  assert.equal(latest.deadline_date,null);assert.equal(latest.work_expectations,null);
};

test('held manager-only project setup: save, conflict, preserve, clear, scope, legacy and schema absence', async () => {
  const db = new PGlite();
  let server;
  const statements = [];
  let onBegin;
  const query = async (sql, args) => {
    statements.push(sql);
    if (sql.startsWith('BEGIN') && onBegin) { const change = onBegin; onBegin = undefined; await db.exec(change); }
    const r = await db.query(sql, args);
    return { ...r, rowCount: r.rows.length || r.affectedRows || 0 };
  };
  pool.query = query;
  pool.connect = async () => ({ query, release() {} });
  try {
    await db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, company_id UUID, role TEXT, is_active BOOLEAN);
    CREATE TABLE companies(id UUID PRIMARY KEY); INSERT INTO companies VALUES ('${a}'),('${b}');
    CREATE TABLE projects(id UUID PRIMARY KEY, company_id UUID, name TEXT, client_name TEXT, address TEXT,
      latitude NUMERIC, longitude NUMERIC, geofence_radius INTEGER, archived_at TIMESTAMPTZ, status TEXT);
    INSERT INTO users VALUES ('manager','${a}','manager',TRUE),('boss','${a}','boss',TRUE),
       ('worker','${a}','worker',TRUE),('foreign','${b}','manager',TRUE),('inactive','${a}','manager',FALSE);
    INSERT INTO projects(id,company_id,name,status) VALUES ('${id}','${a}','Sample','active');`);
    const app = express(); app.use(express.json()); app.use('/projects',require('../src/routes/projectRoutes').default);
    server = app.listen(0,'127.0.0.1'); await new Promise(resolve => server.once('listening',resolve));
    const call = async (method, route, user, body, expectedCompany=user==='foreign'?b:a) => {
      const token = user && jwt.sign({id:user, companyId:a,role:'boss'},process.env.JWT_SECRET);
      const r = await fetch('http://127.0.0.1:' + server.address().port + '/projects' + route,{method,
        headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token,'X-Project-Actor':user,'X-Project-Company':expectedCompany}:{})},
        ...(body?{body:JSON.stringify(body)}:{})});
      return {status:r.status,body:await r.json(),cache:r.headers.get('cache-control')};
    };
    const read = user => call('GET','/'+id+'/setup',user);
    const patch = (changes, expected, user='manager') => call('PATCH','/'+id+'/setup',user,{changes,expected});
    const neither = await read('manager'); assert.equal(neither.status,503); assert.equal(neither.cache,'private, no-store');
    const migration = fs.readFileSync(path.join(__dirname,'../migrations/20261125_project_setup_settings.sql'),'utf8');
    await db.exec(migration); await db.exec(migration);
    assert.deepEqual((await read('manager')).body.settings,blank);
    for (const [who,code] of [['worker',403],['foreign',404],['inactive',401],[null,401]]) {
      assert.equal((await read(who)).status,code);
      assert.equal((await patch({deadline_date:'2028-02-29'},{deadline_date:null},who)).status,code);
    }
    assert.equal((await call('GET','/invalid/setup','manager')).status,404);
    for (const bad of ['2027-02-29','2028-02-29\n','2028-13-01',42]) {
      assert.equal((await patch({deadline_date:bad,work_expectations:'not saved'},blank)).status,400);
    }
    assert.equal((await patch({work_expectations:'x'.repeat(2001)},{work_expectations:null})).status,400);
    assert.equal((await patch({work_expectations:'missing previous'},{deadline_date:null})).status,400);
    assert.deepEqual((await read('manager')).body.settings,blank);
    await db.exec("SET DateStyle TO 'SQL, DMY'; SET TIME ZONE 'Pacific/Kiritimati';");
    statements.length = 0;
    const saved = await patch({deadline_date:'2028-02-29',work_expectations:'  إصلاح\nኣገልግሎት  '},blank);
    assert.equal(saved.status,200);
    assert.match(statements[1], /FROM users.*FOR UPDATE/);
    assert.match(statements[2], /FROM projects.*FOR UPDATE/);
    assert.match(statements[3], /LEFT JOIN project_setup_settings/);
    const initial = {deadline_date:'2028-02-29',work_expectations:'إصلاح\nኣገልግሎት'};
    assert.deepEqual(saved.body.settings,initial);
    assert.deepEqual((await read('boss')).body.settings,initial);
    assert.equal((await patch({deadline_date:'2028-03-01'},{deadline_date:null},'boss')).status,409);
    assert.equal((await patch({deadline_date:'2028-03-01',work_expectations:'should not persist'},{deadline_date:null,work_expectations:initial.work_expectations},'boss')).status,409);
    assert.deepEqual((await read('manager')).body.settings,initial);
    assert.ok(statements.includes('ROLLBACK'));
    const legacy = await call('PUT','/'+id,'manager',{name:'Renamed'});
    assert.equal(legacy.status,200);
    assert.equal(Object.hasOwn(legacy.body.project,'work_expectations'),false);
    const list = await call('GET','','worker'); assert.equal(list.status,200);
    assert.equal(Object.hasOwn(list.body.projects[0],'deadline_date'),false);
    // Administrative reassignment does not expose old values or block new-company edits.
    await db.query('UPDATE projects SET company_id=$1 WHERE id=$2',[b,id]);
    assert.equal((await read('manager')).status,404);
    assert.equal((await call('GET','/'+id+'/setup','foreign',undefined,a)).status,403);
    assert.deepEqual((await read('foreign')).body.settings,blank);
    assert.equal((await patch({work_expectations:'New tenant only'},{work_expectations:null},'foreign')).status,200);
    await db.query('UPDATE projects SET company_id=$1 WHERE id=$2',[a,id]);
    assert.equal((await read('foreign')).status,404);
    assert.deepEqual((await read('manager')).body.settings,initial);
    assert.equal((await call('DELETE','/'+id,'manager')).status,200);
    assert.equal((await read('manager')).status,404);
    assert.equal((await patch({deadline_date:null},{deadline_date:initial.deadline_date})).status,404);
    assert.equal((await call('POST','/'+id+'/restore','manager')).status,200);
    onBegin = "UPDATE users SET role='worker' WHERE id='boss'";
    assert.equal((await patch({deadline_date:null},{deadline_date:initial.deadline_date},'boss')).status,403);
    await db.exec("SET TIME ZONE 'America/Edmonton';");
    assert.deepEqual((await patch({deadline_date:null},{deadline_date:initial.deadline_date})).body.settings,
      {deadline_date:null,work_expectations:initial.work_expectations});
    assert.deepEqual((await patch({work_expectations:''},{work_expectations:initial.work_expectations})).body.settings,blank);
    assert.equal((await db.query('SELECT * FROM project_setup_settings WHERE company_id=$1',[a])).rows.length,0);
    assert.ok(statements.some(s=>/FROM users.*FOR UPDATE/.test(s)));
    await db.exec("UPDATE users SET role='boss' WHERE id='boss'");
    await crossSurface(server);
  } finally {
    if (server) await new Promise(resolve=>server.close(resolve));
    await db.close(); await pool.end();
  }
});
