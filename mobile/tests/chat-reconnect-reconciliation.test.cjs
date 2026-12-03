const { test } = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const { fixture, message, settle, ast, evaluate } = require('./helpers/chat-lifecycle.cjs');

test('a successful reconnect fetches missed history without reopening the conversation', async () => {
  const f = fixture(); await f.start(); await f.join(); await f.resolveReads([message('before')]);
  const before = f.reads.length;
  f.fire('disconnect'); f.fire('connect'); f.joins.at(-1)({ success: true }); await settle();
  assert.equal(f.reads.length, before + 1, 'rejoin must request existing room history again');
  f.reads.at(-1).resolve({ messages: [message('before'), message('missed')] }); await settle();
  assert.deepEqual(Array.from(f.c.messages, row => row.id), ['before', 'missed']);
  assert.equal(f.maxInFlight, 1);
  f.cleanup();
});

test('initial HTTP history still loads when the socket has not connected', async () => {
  const f = fixture(); await f.start(); assert.equal(f.reads.length, 1);
  f.reads[0].resolve({ messages: [message('http')] }); await settle();
  assert.equal(f.c.messages[0].id, 'http'); assert.equal(f.c.connected, false); f.cleanup();
});

test('initial HTTP fallback survives a connection error before its response resolves', async () => {
  const f = fixture(); await f.start(); f.fire('connect_error', Error('socket unavailable'));
  f.reads[0].resolve({ messages: [message('http-fallback')] }); await settle();
  assert.deepEqual(Array.from(f.c.messages, row => row.id), ['http-fallback']);
  assert.equal(f.c.connected, false); assert.match(f.c.error, /connection failed/);
  assert.equal(f.reads.length, 1); f.cleanup();
});

test('initial HTTP fallback survives a rejected socket join before its response resolves', async () => {
  const f = fixture(); await f.start(); f.fire('connect'); f.joins.at(-1)({ success: false });
  f.reads[0].resolve({ messages: [message('http-fallback')] }); await settle();
  assert.deepEqual(Array.from(f.c.messages, row => row.id), ['http-fallback']);
  assert.equal(f.c.connected, false); assert.match(f.c.error, /Could not join/);
  assert.equal(f.reads.length, 1); f.cleanup();
});

test('first room join catches the gap after initial HTTP history', async () => {
  const f = fixture(); await f.start(); await f.resolveReads([message('old')]);
  await f.join(); assert.equal(f.reads.length, 2);
  f.reads[1].resolve({ messages: [message('old'), message('gap')] }); await settle();
  assert.deepEqual(Array.from(f.c.messages, row => row.id), ['gap', 'old']); f.cleanup();
});

test('pending initial history and many reconnects coalesce to one latest-generation follow-up', async () => {
  const f = fixture(); await f.start(); await f.join();
  for (let i = 0; i < 12; i++) { f.fire('disconnect'); await f.join(); }
  assert.equal(f.reads.length, 1); assert.equal(f.maxInFlight, 1);
  f.reads[0].resolve({ messages: [message('http-fallback')] }); await settle();
  assert.deepEqual(Array.from(f.c.messages, row => row.id), ['http-fallback']); assert.equal(f.reads.length, 2);
  f.reads[1].resolve({ messages: [message('latest')] }); await settle();
  assert.deepEqual(Array.from(f.c.messages, row => row.id), ['http-fallback', 'latest']);
  assert.equal(f.maxInFlight, 1); assert.equal(f.reads.length, 2); f.cleanup();
});

test('duplicate connect events and duplicate join acknowledgements do not queue extra fetches', async () => {
  const f = fixture(); await f.start(); await f.resolveReads(); await f.join();
  const count = f.reads.length, joins = f.joins.length;
  for (let i = 0; i < 12; i++) { f.fire('connect'); f.joins.at(-1)({ success: true }); }
  assert.equal(f.joins.length, joins); assert.equal(f.reads.length, count);
  f.joins.at(-1)({ success: false }); assert.equal(f.c.error, '');
  await f.resolveReads(); assert.equal(f.reads.length, count); f.cleanup();
});

test('rejected or malformed join acknowledgements do not authorize history reconciliation', async () => {
  for (const result of [undefined, {}, { success: false }, { success: 'true' }]) {
    const f = fixture(); await f.start(); await f.resolveReads();
    f.fire('connect'); const count = f.reads.length; f.joins.at(-1)(result);
    f.joins.at(-1)({ success: true }); await settle();
    assert.equal(f.reads.length, count); assert.equal(f.c.connected, false);
    assert.match(f.c.error, /Could not join/); f.cleanup();
  }
});

test('old join acknowledgements cannot connect, error, or fetch after a later connection', async () => {
  for (const success of [false, true]) {
    const f = fixture(); await f.start(); await f.resolveReads(); f.fire('connect'); const old = f.joins.at(-1);
    f.fire('disconnect'); f.fire('connect'); const before = f.events.length, reads = f.reads.length;
    old({ success }); await settle(); assert.equal(f.events.length, before); assert.equal(f.reads.length, reads);
    f.joins.at(-1)({ success: true }); await settle(); assert.equal(f.reads.length, reads + 1); f.cleanup();
  }
});

test('socket and HTTP messages received during reconciliation survive deduped, ordered history', async () => {
  const f = fixture(); await f.start(); await f.resolveReads(); await f.join();
  f.fire('new-message', message('socket', { message: 'newer socket copy', created_at: '2026-11-11T12:02:00Z' }));
  f.c.setMessages(previous => f.c.mergeMessages(previous, [message('http', { created_at: '2026-11-11T12:01:00Z' })]));
  f.reads.at(-1).resolve({ messages: [message('socket', { message: 'older snapshot' }), message('older'), message('older')] });
  await settle(); assert.deepEqual(Array.from(f.c.messages, row => row.id), ['older', 'http', 'socket']);
  assert.equal(f.c.messages.at(-1).message, 'newer socket copy'); f.cleanup();
});

test('disconnect fences late history success and failure and cancels queued reconciliation', async () => {
  for (const fail of [false, true]) {
    const f = fixture(); await f.start(); await f.resolveReads(); await f.join();
    const pending = f.reads.at(-1); f.fire('disconnect'); await f.join(); f.fire('disconnect');
    const before = f.events.length;
    fail ? pending.reject(Error('late failure')) : pending.resolve({ messages: [message('stale')] });
    await settle(); assert.deepEqual(f.events.slice(before).map(event => event[0]), ['history']);
    assert.equal(f.c.history.busy, false); assert.equal(f.reads.length, 2); f.cleanup();
  }
});

test('reconnect fences late history success and failure from the previous connection', async () => {
  for (const fail of [false, true]) {
    const f = fixture(); await f.start(); await f.resolveReads(); await f.join(); const old = f.reads.at(-1);
    f.fire('disconnect'); await f.join(); const before = f.events.length;
    fail ? old.reject(Error('late failure')) : old.resolve({ messages: [message('stale')] });
    await settle(); assert.equal(f.events.length, before); assert.equal(f.c.messages.length, 0);
    assert.equal(f.reads.length, 3); assert.equal(f.maxInFlight, 1); f.cleanup();
  }
});

test('focus, owner, session, and unmount changes fence queued reads and retained callbacks', async () => {
  for (const change of ['scope', 'auth', 'sessionCurrent', 'unmount']) for (const fail of [false, true]) {
    const f = fixture(); await f.start(); await f.join();
    const retained = Object.fromEntries(f.listeners), ack = f.joins.at(-1);
    if (change === 'unmount') f.cleanup(); else f.c[change] = false;
    const before = f.events.length;
    ack({ success: true }); retained['new-message'](message('stale')); retained.disconnect(); retained.connect_error(Error('stale'));
    fail ? f.reads[0].reject(Error('late')) : f.reads[0].resolve({ messages: [message('stale')] });
    f.room.resolve({ room: { avatar_url: 'stale.jpg' } }); await settle();
    assert.equal(f.events.length, before); assert.equal(f.reads.length, 1);
    if (change !== 'unmount') f.cleanup();
  }
});

test('current invalid or cross-scope history is rejected without replacing existing messages', async () => {
  for (const messages of [null, [message('foreign', { company_id: 'other' })], [message('foreign', { room_id: 'other' })], [{}]]) {
    const f = fixture(); await f.start(); await f.resolveReads([message('kept')]); await f.join();
    f.reads.at(-1).resolve({ messages }); await settle();
    assert.deepEqual(Array.from(f.c.messages, row => row.id), ['kept']); assert.match(f.c.error, /could not be loaded/); f.cleanup();
  }
});

test('current history failures do not loop and the next successful join can recover', async () => {
  const f = fixture(); await f.start(); await f.resolveReads([message('kept')]); await f.join();
  f.reads.at(-1).reject(Error('offline')); await settle(); const count = f.reads.length;
  assert.match(f.c.error, /could not be loaded/); await settle(); assert.equal(f.reads.length, count);
  f.fire('disconnect'); await f.join(); f.reads.at(-1).resolve({ messages: [message('new')] }); await settle();
  assert.equal(f.c.error, ''); assert.deepEqual(Array.from(f.c.messages, row => row.id), ['kept', 'new']); f.cleanup();
});

test('successful reconciliation does not erase unrelated send or upload errors', async () => {
  const f = fixture(); await f.start(); await f.resolveReads(); await f.join();
  f.c.setError('Upload not confirmed. Check the conversation before uploading again.');
  f.reads.at(-1).resolve({ messages: [] }); await settle(); assert.match(f.c.error, /Upload not confirmed/); f.cleanup();
});

test('failed reconciliation or connection cannot hide an uncertain upload warning', async () => {
  for (const failure of ['history', 'connection', 'join']) {
    const f = fixture(); await f.start(); await f.resolveReads();
    if (failure !== 'join') await f.join(); else f.fire('connect');
    f.c.setError('Upload not confirmed. Check the conversation before uploading again.');
    if (failure === 'history') f.reads.at(-1).reject(Error('offline'));
    if (failure === 'connection') f.fire('connect_error', Error('offline'));
    if (failure === 'join') f.joins.at(-1)({ success: false });
    await settle(); assert.match(f.c.error, /Upload not confirmed/); f.cleanup();
  }
});

test('connection errors invalidate pending joins and reads, with later successful joins recovering', async () => {
  const f = fixture(); await f.start(); await f.resolveReads(); f.fire('connect'); const ack = f.joins.at(-1);
  f.fire('connect_error', Error('failure')); ack({ success: true }); await settle();
  assert.equal(f.c.connected, false); assert.equal(f.reads.length, 1); assert.match(f.c.error, /connection failed/);
  await f.join(); await f.resolveReads(); assert.equal(f.c.connected, true); assert.equal(f.c.error, ''); f.cleanup();
});

test('cleanup removes only its listeners, leaves its room, disconnects, and clears its socket reference', async () => {
  const f = fixture(); await f.start(); await f.join();
  assert.equal(f.listeners.size, 4); f.cleanup();
  assert.equal(f.listeners.size, 0); assert.equal(f.disconnects, 1);
  assert.equal(f.c.sessionRef.current, null); assert.equal(f.c.socketRef.current, null);
  assert.ok(f.events.some(event => event[0] === 'emit' && event[1] === 'leave-room' && event[2] === 'room'));
});

test('startup results after unmount create neither a socket nor a history read', async () => {
  const f = fixture(); f.cleanup(); await f.start(); assert.equal(f.sockets, 0); assert.equal(f.reads.length, 0);
});

test('native details ignore another room and publish the authorized room metadata', async () => {
  const wrong = fixture(); await wrong.start();
  wrong.room.resolve({ success: true, room: { id: 'different-room' } }); await settle();
  assert.equal(wrong.c.room, null); wrong.cleanup();
  const current = fixture(); await current.start();
  const room = { id: 'room', other_user_name: 'Current peer', other_user_avatar: 'synthetic.jpg' };
  current.room.resolve({ success: true, room }); await settle();
  assert.equal(current.c.room, room); current.cleanup();
});

test('native header does not reuse stale route names or confuse group and peer photos', () => {
  const declarations = {};
  const visit = n => {
    if (ts.isVariableDeclaration(n) && n.initializer && ['isSupportRoom','headerTitle','headerAvatar'].includes(n.name?.getText(ast))) declarations[n.name.getText(ast)] = n.getText(ast);
    n.forEachChild(visit);
  };
  ast.forEachChild(visit);
  const render = (roomId,room) => Array.from(evaluate(
    `const ${declarations.isSupportRoom}; const ${declarations.headerTitle}; const ${declarations.headerAvatar}; [headerTitle,headerAvatar]`,
    {roomId,room,roomName:'Stale route name',t:v=>v}));
  assert.deepEqual(render('room', null), ['Chat',undefined]);
  assert.deepEqual(render('room', {other_user_name:'Current peer',other_user_avatar:'peer.jpg',avatar_url:'wrong.jpg'}), ['Current peer','peer.jpg']);
  assert.deepEqual(render('room', {is_group:true,name:'Group',other_user_avatar:'peer.jpg'}), ['Group',undefined]);
  assert.deepEqual(render('support-ticket-1', null), ['Stale route name',undefined]);
});

test('native refreshes direct identity on foreground return and ignores older responses', async () => {
  const f=fixture(); await f.start();
  f.foreground('background');
  assert.equal(f.room.current(),false);
  f.foreground('active');
  assert.equal(f.roomReads.length,2);
  const direct={id:'room',is_group:false,other_user_name:'Current',other_user_avatar:'one.jpg'};
  f.roomReads[1].resolve({success:true,room:direct}); await settle();
  f.room.resolve({success:true,room:{...direct,other_user_name:'Old'}}); await settle();
  assert.equal(f.c.room.other_user_name,'Current');
  f.foreground('background'); f.foreground('active');
  f.roomReads[2].resolve({success:true,room:{...direct,other_user_name:'Next',other_user_avatar:null,can_edit_photo:true}}); await settle();
  assert.equal(f.c.room.other_user_name,'Next');
  assert.equal(f.c.room.other_user_avatar,null);
  assert.equal(f.c.room.can_edit_photo,undefined);
  f.cleanup();
});
test('native reconnect does not overwrite group presentation', async () => {
  const f=fixture(); await f.start();
  f.room.resolve({success:true,room:{id:'room',is_group:true,avatar_url:'group.jpg'}}); await settle();
  await f.join(); f.fire('disconnect'); await f.join();
  f.foreground('background'); f.foreground('active'); await settle();
  assert.equal(f.roomReads.length,1);
  assert.equal(f.c.room.avatar_url,'group.jpg'); f.cleanup();
});
test('native rejoin refreshes a direct room with one pending read, then guards account changes', async () => {
  const f=fixture(); await f.start();
  const direct={id:'room',is_group:false,other_user_name:'First',other_user_avatar:'first.jpg'};
  f.room.resolve({success:true,room:direct}); await settle();
  await f.join(); assert.equal(f.roomReads.length,1);
  for (let i=0;i<3;i++) { f.fire('disconnect'); await f.join(); }
  assert.equal(f.roomReads.length,2);
  f.roomReads[1].resolve({success:true,room:{...direct,other_user_name:'Current'}}); await settle();
  assert.equal(f.c.room.other_user_name,'Current');
  f.fire('disconnect'); await f.join(); assert.equal(f.roomReads.length,3);
  f.c.auth=false; assert.equal(f.roomReads[2].current(),false);
  f.roomReads[2].resolve({success:true,room:{...direct,other_user_name:'Stale'}}); await settle();
  assert.equal(f.c.room.other_user_name,'Current');
  f.cleanup();
});

test('authorized history updates same-message sender fields but keeps live attachment, body and receipt', async()=>{
  const f=fixture();await f.start();await f.join();
  const old=message('one',{sender_id:'peer',sender_name:'Before',sender_avatar:'old.jpg',
    message:'live text',attachment_id:'live-file',view_version:'current-view',receipt:'observed'});
  f.fire('new-message',old);
  f.reads[0].resolve({messages:[message('one',{sender_id:'peer',sender_name:'After',sender_avatar:null,
    message:'stale text',attachment_id:null,view_version:'old-view',receipt:'not-observed'})]});await settle();
  assert.equal(f.c.messages[0].sender_name,'After');
  assert.equal(f.c.messages[0].sender_avatar,null);
  assert.equal(f.c.messages[0].message,'live text');
  assert.equal(f.c.messages[0].attachment_id,'live-file');
  assert.equal(f.c.messages[0].view_version,'current-view');
  assert.equal(f.c.messages[0].receipt,'observed');
  f.cleanup();
});
test('history may not project missing, malformed or other sender/room/company fields onto a matching id',()=>{
  const f=fixture(), old=message('one',{sender_name:'Before',sender_avatar:'old.jpg'});
  for (const altered of [{sender_id:'other'},{room_id:'other'},{company_id:'other'}]) {
    const results=f.c.mergeMessages([message('one',{sender_name:'Wrong',sender_avatar:'wrong.jpg',...altered})],[old],true);
    assert.equal(results[0],old);
  }
  const results=f.c.mergeMessages([message('one',{sender_name:undefined,sender_avatar:{}})],[old],true);
  assert.equal(results[0].sender_name,'Before');assert.equal(results[0].sender_avatar,'old.jpg');
  f.cleanup();
});
test('legacy/support merge does not apply presentation refresh',()=>{
  const f=fixture(), old=message('one',{sender_name:'Before',sender_avatar:'old.jpg'});
  assert.equal(f.c.mergeMessages([message('one',{sender_name:'After',sender_avatar:'new.jpg'})],[old])[0],old);
  f.cleanup();
});
