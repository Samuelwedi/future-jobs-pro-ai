const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), ts = require('typescript');

const owner = { id: 'worker-1', companyId: 'company-1', role: 'manager' };
const initial = { deadline_date: '2028-02-29', work_expectations: 'Keep this' };
const edited = { ...initial, deadline_date: null };
const success = settings => ({ data: { success: true, settings } });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise, resolve}; };
const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/services/api.ts'), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function fixture() {
  const f = { owner: { ...owner }, active: true, online: async () => true, read: async () => success(initial), write: async () => success(edited), calls: [], queue: [] };
  let interceptor;
  const dispatch = async (method, url, body, config) => {
    const outgoing = await interceptor({ ...config, headers: { ...config.headers } });
    f.calls.push({method, url, body, config: outgoing});
    return method === 'get' ? f.read() : f.write();
  };
  const client = {
    interceptors: { request: {use(fn){ interceptor = fn; }}, response: {use(){}} },
    get: (url, cfg) => dispatch('get', url, null, cfg),
    patch: (url, body, cfg) => dispatch('patch', url, body, cfg),
  };
  const context = { exports: {}, __DEV__: false, process: {env:{}}, console, require(name) {
    if (name === 'axios') return {default:{create:() => client}};
    if (name === 'expo-secure-store') return {getItemAsync: async () => JSON.stringify(f.owner)};
    if (name === 'react-native') return { Platform: {OS:'ios'} };
    if (name === './offlineService') return {checkOnlineStatus: () => f.online(), queueAction: data => f.queue.push(data)};
    if (['../utils/uploadMetadata','expo-file-system/legacy'].includes(name)) return {};
    throw new Error(name);
  }};
  vm.runInNewContext(source, context);
  f.api = context.exports.api; f.api.token = 'first-token';
  f.open = (id = 'project /encoded', role = owner.role) => f.api.openProjectSetup(id, { ...owner, role }, () => f.active);
  return f;
}

test('manager can read then save only changed fields, with explicit clear and owner-bound no-store headers', async () => {
  const f = fixture(), p = await f.open();
  await assert.rejects(p.save(initial, edited), {code:'PROJECT_SETUP_NOT_SENT'});
  const old = await p.read();
  await assert.rejects(p.save(old, old), {code:'PROJECT_SETUP_NOT_SENT'});
  const saved = await p.save(old, edited);
  assert.equal(saved.deadline_date, null);
  assert.equal(saved.work_expectations, 'Keep this');
  assert.equal(f.calls[1].url, '/projects/project%20%2Fencoded/setup');
  assert.equal(JSON.stringify(f.calls[1].body), JSON.stringify({changes:{deadline_date:null},expected:{deadline_date:'2028-02-29'}}));
  assert.equal(f.calls[1].config.headers.Authorization, 'Bearer first-token');
  assert.equal(f.calls[0].config.headers['Cache-Control'], 'no-store');
  assert.equal(f.calls[1].config.fenceUnauthorizedToCurrent, true);
});

test('offline saves are not sent or queued; an unresolved same-turn save cannot dispatch twice', async () => {
  const f = fixture(), p = await f.open(), old = await p.read();
  f.online = async () => false;
  await assert.rejects(p.save(old, edited), {code:'PROJECT_SETUP_NOT_SENT'});
  assert.equal(f.calls.length, 1); assert.equal(f.queue.length, 0);
  const gate = deferred(); f.online = () => gate.promise;
  const saving = p.save(old, edited);
  await assert.rejects(p.save(old, edited), {code:'PROJECT_SETUP_NOT_SENT'});
  await assert.rejects(p.read(), {code:'PROJECT_SETUP_NOT_SENT'});
  gate.resolve(true); await saving;
  assert.equal(f.calls.filter(c => c.method === 'patch').length, 1);
});

test('manager role, account and company are verified; switching context suppresses dispatch and late display', async () => {
  const f = fixture();
  await assert.rejects(f.open('project', 'employee'), {code:'PROJECT_SETUP_ACCESS'});
  const p = await f.open(), old = await p.read();
  f.online = async () => {f.owner.companyId = 'company-2'; return true;};
  await assert.rejects(p.save(old, edited), {code:'PROJECT_SETUP_STALE'});
  assert.equal(f.calls.length, 1);
  const g = fixture(), q = await g.open(), baseline = await q.read();
  g.write = async () => {g.active = false; return success(edited);};
  await assert.rejects(q.save(baseline, edited), {code:'PROJECT_SETUP_STALE'});
  assert.equal(g.calls.length, 2);
});

test('conflict, timeout or mismatched readback requires explicit valid reload before another save', async () => {
  for (const [write, code] of [
    [async () => {throw {response:{status:409}}}, 'PROJECT_SETUP_CONFLICT'],
    [async () => {throw new Error('timeout')}, 'PROJECT_SETUP_UNCERTAIN'],
    [async () => success(initial), 'PROJECT_SETUP_UNCERTAIN'],
    [async () => success({deadline_date:null}), 'PROJECT_SETUP_UNCERTAIN'],
  ]) {
    const f = fixture(), p = await f.open(), old = await p.read(); f.write = write;
    await assert.rejects(p.save(old, edited), {code});
    await assert.rejects(p.save(old, edited), {code:'PROJECT_SETUP_NOT_SENT'});
    const count = f.calls.length;
    f.read = async () => ({data:{success:true}});
    await assert.rejects(p.read(), {code:'PROJECT_SETUP_UNCERTAIN'});
    await assert.rejects(p.save(old, edited), {code:'PROJECT_SETUP_NOT_SENT'});
    assert.equal(f.calls.length, count+1);
    f.read = async () => success(initial); f.write = async () => success(edited);
    assert.equal((await p.save(await p.read(), edited)).deadline_date, null);
    assert.equal(f.queue.length, 0);
  }
});

test('a slower earlier read cannot replace a newer confirmed settings snapshot', async () => {
  const f = fixture(), p = await f.open(), gate = deferred();
  f.read = () => gate.promise;
  const first = p.read(), stale = assert.rejects(first, {code:'PROJECT_SETUP_STALE'});
  while (!f.calls.length) await new Promise(resolve => setImmediate(resolve));
  const latest = {...initial, work_expectations:'Changed by another manager'};
  f.read = async () => success(latest);
  const baseline = await p.read();
  gate.resolve(success(initial)); await stale;
  await assert.rejects(p.save(initial, edited), {code:'PROJECT_SETUP_NOT_SENT'});
  f.write = async () => success({...latest, deadline_date:null});
  assert.equal((await p.save(baseline, {...baseline,deadline_date:null})).work_expectations, latest.work_expectations);
});
