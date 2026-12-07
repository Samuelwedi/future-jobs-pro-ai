const {test}=require('node:test');
const assert=require('node:assert/strict');
const {fixture,settle,source}=require('./helpers/chat-lifecycle.cjs');
const membership=n=>'00000000-0000-4000-a000-'+String(n).padStart(12,'0');
const context=(n=3)=>({actorId:'owner',companyId:'company',roomId:'room',membershipInstanceId:membership(n)});
const history=(overrides={})=>({success:true,hasMore:false,nextCursor:null,messages:[],
  directTextViewedSettingsAvailable:true,directTextViewedAvailable:true,viewContext:context(),...overrides});
const answer=(call,grantId,paused=false)=>call.resolve({success:true,scope:call.scope,grantId,paused,
  enabledAt:grantId===null?null:'2026-12-01T00:00:00Z'});
test('the actual lifecycle waits for current, exact, complete history and never auto opts in',async()=>{
  const f=fixture(); await f.start();
  assert.equal(f.c.consentAccess,null); assert.equal(f.consentRequests.length,0);
  f.reads[0].resolve(history({hasMore:undefined}));await settle();assert.equal(f.c.consentAccess,null);
  f.c.historyRef.current.refresh();f.reads.at(-1).resolve(history({viewContext:{...context(),companyId:'wrong'}}));
  await settle();assert.equal(f.c.consentAccess,null);
  f.c.historyRef.current.refresh();f.reads.at(-1).resolve(history());await settle();
  assert.equal(f.c.consentAccess,f.session);assert.equal(f.consentRequests.length,0);
  f.c.consentRef.current.open();assert.equal(f.consentRequests[0].change,null);
  answer(f.consentRequests[0],null);await settle();assert.equal(f.c.consentPanel.state.enabled,false);
  f.cleanup();
});
test('foreground loss and replacement membership retire already issued setting work',async()=>{
  const f=fixture(); await f.start();f.reads[0].resolve(history());await settle();
  f.c.consentRef.current.open();const old=f.consentRequests[0];
  f.foreground('background');assert.equal(old.current(),false);assert.equal(f.c.consentAccess,null);
  f.foreground('active');await settle();f.reads.at(-1).resolve(history({viewContext:context(4)}));await settle();
  f.c.consentRef.current.open();const replacement=f.consentRequests[1];assert.equal(replacement.scope.membershipInstanceId,membership(4));
  answer(old,membership(99));await settle();assert.equal(f.c.consentPanel.state.kind,'loading');
  answer(replacement,null);await settle();assert.equal(f.c.consentPanel.state.enabled,false);
  f.cleanup();assert.equal(replacement.current(),false);
});
test('a pause allows scoped revoke, not opt-in; an invalidated mutation is never replayed',async()=>{
  const f=fixture();await f.start();
  f.reads[0].resolve(history({directTextViewedAvailable:false}));await settle();
  f.c.consentRef.current.open();answer(f.consentRequests[0],membership(7),true);await settle();
  f.c.consentRef.current.change(false);const revoke=f.consentRequests[1];assert.equal(revoke.change.expectedGrantId,membership(7));
  f.c.historyRef.current.refresh();f.reads.at(-1).resolve(history({directTextViewedSettingsAvailable:false}));await settle();
  assert.equal(f.c.consentAccess,null);assert.equal(revoke.current(),false);
  answer(revoke,null,true);await settle();assert.equal(f.consentRequests.length,2);assert.equal(f.c.consentPanel,null);
  f.cleanup();
});
test('the native screen uses an explicit control in direct chat only and describes withdrawal',()=>{
  assert.match(source,/room\?\.is_group === false && AppState\.currentState === 'active'/);
  assert.match(source,/onPress=\{\(\) => consentRef\.current\?\.change\(!viewedConsent\.enabled\)\}/);
  assert.match(source,/Turning it off removes the read receipts/);
});
test('the real chat lifecycle admits only current history to recipient measurement and clears on background',async()=>{
  const f=fixture();await f.start();
  assert.equal(f.c.recipientHistory.current,false);
  f.reads[0].resolve(history({directTextViewedAvailable:false}));await settle();
  assert.equal(f.c.recipientHistory.current,false);
  f.c.historyRef.current.refresh();f.reads.at(-1).resolve(history());await settle();
  assert.equal(f.c.recipientHistory.current,true);
  f.c.viewedRecipientRef.current.refreshGrant();
  const old=f.consentRequests.at(-1);assert.equal(old.change,null);
  f.foreground('background');assert.equal(f.c.recipientHistory.current,false);assert.equal(old.current(),false);
  f.foreground('active');await settle();assert.equal(f.c.recipientHistory.current,false);
  f.reads.at(-1).resolve(history());await settle();
  assert.equal(f.c.recipientHistory.current,true);
  f.cleanup();
  assert.equal(f.c.viewedRecipientRef.current,null);
});
