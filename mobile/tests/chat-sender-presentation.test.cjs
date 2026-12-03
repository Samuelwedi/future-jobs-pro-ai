const { test } = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { deferred, settle, fixture, message } = require('./helpers/chat-lifecycle.cjs');

function load(name, requireFn, globals = {}) {
  const code = fs.readFileSync(path.join(__dirname, '../src/', name + '.ts'), 'utf8');
  const compiled = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, require: requireFn, ...globals });
  return exports;
}
const views = load('utils/chatViews', () => {});
const utils = load('utils/chatSenderPresentation', () => views);
const id = n => '00000000-0000-4000-a000-' + String(n).padStart(12, '0');
const [actorId,companyId,membershipInstanceId,senderId] = [1,2,3,4].map(id);
const scope = { actorId, companyId, membershipInstanceId, roomId: 'room' };
const response = (name, avatarUrl = null, actual = scope) => ({ success: true, scope: actual, presentations: [{ senderId, displayName: name, avatarUrl }] });

test('ordinary history must explicitly advertise the preview in the exact company/room/membership', () => {
  const owner = { id: actorId, companyId };
  const valid = { success: true, senderPresentationAvailable: true, viewContext: scope };
  assert.equal(utils.senderPresentationScope(valid, owner, 'room').membershipInstanceId, membershipInstanceId);
  for (const data of [null, { ...valid, senderPresentationAvailable: false },
    { ...valid, viewContext: { ...scope, companyId: id(9) } }, { ...valid, viewContext: { ...scope, membershipInstanceId: '' } }]) {
    assert.equal(utils.senderPresentationScope(data, owner, 'room'), null);
  }
  const roomId = 'support-ticket-test';
  assert.equal(utils.senderPresentationScope({ ...valid, viewContext: { ...scope, roomId } }, owner, roomId), null);
});

test('request prioritizes visible loaded senders without exceeding 100 or fetching the viewer', () => {
  const loaded = Array.from({length: 155}, (_, i) => ({sender_id: id(i + 1)}));
  const ids = utils.senderPresentationIds(loaded, [senderId, senderId, id(922), {}, actorId], actorId);
  assert.equal(ids.length, 100);
  assert.ok(ids.includes(senderId));
  assert.equal(ids.includes(id(922)), false);
  assert.equal(ids.includes(actorId), false);
});

test('decoder distinguishes explicit clear from missing member and rejects mismatched scope or foreign rows', () => {
  const decoded = utils.decodeSenderPresentations(response(null), scope, [senderId, id(8)]);
  assert.equal(decoded.get(senderId).displayName, null);
  assert.equal(decoded.get(senderId).avatarUrl, null);
  assert.equal(decoded.has(id(8)), false);
  assert.equal(utils.decodeSenderPresentations(response('wrong', null, { ...scope, membershipInstanceId: id(6) }), scope, [senderId]), null);
  assert.equal(utils.decodeSenderPresentations(response('wrong'), scope, [id(8)]), null);
  const duplicate = response('duplicate');
  duplicate.presentations.push(duplicate.presentations[0]);
  assert.equal(utils.decodeSenderPresentations(duplicate, scope, [senderId,id(8)]), null);
});

function harness() {
  let index, listener, timerId = 0, active = true;
  const slots = [], updates = [], timers = new Map(), requests = [];
  const react = {
    useMemo(fn) { index++; return fn(); },
    useRef(current) { return slots[index++] ??= { current }; },
    useState(initial) {
      const slot = slots[index++] ??= { value: initial };
      return [slot.value, value => { slot.value = typeof value === 'function' ? value(slot.value) : value; }];
    },
    useEffect(fn, deps) {
      const slot = slots[index++] ??= {};
      if (!slot.deps || deps.some((value, i) => !Object.is(value, slot.deps[i]))) {
        updates.push(() => { slot.dispose?.(); slot.dispose = fn(); slot.deps = deps; });
      }
    },
  };
  const AppState = { currentState: 'active', addEventListener(_, fn) { listener = fn; return { remove() {} }; } };
  const start = (fn, repeat) => { timers.set(++timerId, {fn,repeat}); return timerId; };
  const native = load('hooks/useChatSenderPresentation', name => name === 'react' ? react : name === 'react-native' ? {AppState} : utils, {
    setTimeout: fn => start(fn, false), setInterval: fn => start(fn, true),
    clearTimeout: key => timers.delete(key), clearInterval: key => timers.delete(key),
  });
  const session = { isCurrent: () => active, readSenderPresentations(scope, ids, current) {
    const request = { scope, ids: [...ids], current, ...deferred() }; requests.push(request); return request.promise;
  }};
  const f = { requests, rows: [message('old',{sender_id:senderId,sender_name:'Old'})],
    render() { index = 0; f.view = native.useChatSenderPresentation(f.rows, actorId, () => active, () => session); updates.splice(0).forEach(fn => fn()); return f.view; },
    tick(repeat = false) { for (const [key, timer] of [...timers]) if (timer.repeat === repeat) { if (!repeat) timers.delete(key); timer.fn(); } },
    app: state => listener(state), end: () => { active = false; },
  };
  return f;
}

test('canonical name/avatar apply to old and late media rows without mutating their stored fields', async () => {
  const f = harness(); f.render().accept(scope); f.render(); f.tick();
  f.requests[0].resolve(response('Current', 'https://example.invalid/new.jpg')); await settle();
  const late = message('later', { sender_id: senderId, sender_name: 'Stale', attachment_id: 'file' });
  f.rows = [...f.rows, late];
  assert.equal(f.render().rows.get(senderId).displayName, 'Current');
  assert.equal(late.sender_name, 'Stale');
  assert.equal(late.attachment_id, 'file');
  f.tick(true);
  f.requests[1].resolve(response('Fallback', null)); await settle();
  assert.equal(f.render().rows.get(senderId).displayName, 'Fallback');
  assert.equal(f.view.rows.get(senderId).avatarUrl, null);
  f.end(); assert.equal(f.render().rows.size, 0);
});

test('background, rejoin, and expired snapshots cannot publish stale profiles', async () => {
  const f = harness(); f.render().accept(scope); f.render(); f.tick();
  f.app('background'); assert.equal(f.requests[0].current(), false);
  f.app('active'); f.render(); f.tick();
  assert.equal(f.requests.length, 1);
  const newScope = { ...scope, membershipInstanceId: id(33) };
  f.view.accept(newScope); f.render(); f.tick();
  f.requests[0].resolve(response('Stale')); await settle();
  assert.equal(f.render().rows.size, 0);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].scope.membershipInstanceId, id(33));
  f.requests[1].resolve(response('New', null, newScope)); await settle();
  assert.equal(f.render().rows.get(senderId).displayName, 'New');
  f.tick(true); f.requests[2].reject(Error('no access')); await settle();
  assert.equal(f.render().rows.size, 0);
});

test('the actual mobile history lifecycle admits the capability only on a valid page', async () => {
  const f = fixture(); const accepted = [];
  f.c.senderPresentation.accept = value => accepted.push(value);
  f.c.senderPresentationScope = utils.senderPresentationScope;
  f.c.user = { id: actorId, companyId, role: 'employee' };
  await f.start();
  const row = message('current',{sender_id:senderId,company_id:companyId});
  f.reads[0].resolve({ success:true, messages:[row], hasMore:false, nextCursor:null, senderPresentationAvailable:true, viewContext:scope });
  await settle();
  assert.equal(accepted[0].membershipInstanceId,membershipInstanceId);
  f.c.historyRef.current.refresh('initial');
  f.reads[1].resolve({ success:true, messages:[row], senderPresentationAvailable:true, viewContext:scope });
  await settle();
  assert.equal(accepted[1],null);
  f.cleanup();
});
