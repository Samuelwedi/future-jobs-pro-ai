const {test}=require('node:test');
const assert=require('node:assert/strict');
process.env.JWT_SECRET='isolated-chat-media-test';process.env.DATABASE_URL='postgres://unused:unused@127.0.0.1:1/test';

test('private chat attachments, room photos, and effective profile rates',async()=>{
 const {PGlite}=require('@electric-sql/pglite');const db=new PGlite();
 const {pool}=require('../dist/config/database');const oldQuery=pool.query,oldConnect=pool.connect;
 const query=async(sql,args)=>{const r=await db.query(sql,args);return {rows:r.rows,rowCount:r.rows.length||r.affectedRows||0};};
 const ids=Array.from({length:7},(_,i)=>`00000000-0000-4000-a000-${String(i+1).padStart(12,'0')}`);
 const [company,other,boss,worker,foreign,outside,inactive]=ids;
 const storage=require('../dist/services/chatStorage'),oldUpload=storage.uploadPrivateChatFile,oldRead=storage.readPrivateChatFile,oldRemove=storage.removePrivateChatFile;const files=new Map();
 storage.uploadPrivateChatFile=async(bytes,name)=>{files.set(name,bytes);return name;};storage.readPrivateChatFile=async(name)=>require('stream').Readable.from(files.get(name));storage.removePrivateChatFile=async(name)=>{files.delete(name);};
 let server;
 try {
  await db.exec(`CREATE TABLE companies(id uuid PRIMARY KEY,timezone text,subscription_status text DEFAULT 'active',
    subscription_tier text DEFAULT 'pro',subscription_provider text,subscription_current_period_end timestamptz,subscription_expires_at timestamptz);
   CREATE TABLE support_tickets(id uuid PRIMARY KEY,company_id uuid,user_id uuid);
   CREATE TABLE users(id uuid PRIMARY KEY,company_id uuid,role text,is_active boolean DEFAULT true,first_name text,last_name text,email text,full_name text,profile_pic text,sin text,date_of_birth date);
   CREATE TABLE chat_rooms(id text PRIMARY KEY,company_id uuid,is_group boolean,name text,created_by uuid,updated_at timestamptz DEFAULT now());
   CREATE TABLE chat_room_members(room_id text,user_id uuid);
   CREATE TABLE chat_messages(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),company_id uuid,sender_id uuid,room_id text,message text NOT NULL,created_at timestamptz DEFAULT now());
   CREATE TABLE compensation_history(user_id uuid,hourly_rate numeric,effective_date date,created_at timestamptz DEFAULT now(),created_by uuid);`);
  await db.exec(require('fs').readFileSync(require('path').join(__dirname,'../migrations/20261012_chat_media.sql'),'utf8'));
  await db.exec(require('fs').readFileSync(require('path').join(__dirname,'../migrations/20261111_private_chat_views.sql'),'utf8'));
  for(const c of [company,other])await query("INSERT INTO companies(id,timezone,subscription_status,subscription_tier) VALUES($1,$2,'active','pro')",[c,'America/Edmonton']);
  for(const [id,c,role] of [[boss,company,'boss'],[worker,company,'employee'],[foreign,other,'employee'],[outside,company,'employee'],[inactive,company,'employee']])await query('INSERT INTO users(id,company_id,role,first_name,last_name,profile_pic) VALUES($1,$2,$3,$4,$5,$6)',[id,c,role,'Test','User','https://example.invalid/avatar.jpg']);
  await query('UPDATE users SET is_active=false WHERE id=$1',[inactive]);
  await query("INSERT INTO chat_rooms(id,company_id,is_group,name,created_by) VALUES('group-test',$1,true,'Crew',$2)",[company,boss]);
  for(const u of [boss,worker,inactive])await query("INSERT INTO chat_room_members VALUES('group-test',$1)",[u]);
  await query("INSERT INTO compensation_history(user_id,hourly_rate,effective_date,created_at) VALUES($1,22.5,'2020-01-01','2020-01-01'),($1,25,'2020-01-01','2020-01-02'),($1,30,'2099-01-01','2021-01-01')",[worker]);
  pool.query=query;pool.connect=async()=>({query,release(){}});
  const express=require('express'),jwt=require('jsonwebtoken');const app=express();app.use(express.json());app.use('/api/chat',require('../dist/routes/chatRoutes').default);app.use('/api/users',require('../dist/routes/userRoutes').default);app.use('/api/payroll',require('../dist/routes/payrollRouter').default);
  server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});const base=`http://127.0.0.1:${server.address().port}`;
  const request=(path,id,method='GET',body)=>fetch(base+path,{method,headers:{...(id?{Authorization:'Bearer '+jwt.sign({id},process.env.JWT_SECRET)}:{}),...(body&&!(body instanceof FormData)?{'Content-Type':'application/json'}:{})},...(body?{body:body instanceof FormData?body:JSON.stringify(body)}:{})});
  const upload=(id,name='proof.pdf',bytes='%PDF-1.4\nTest')=>{const form=new FormData();form.append('file',new Blob([bytes],{type:'application/pdf'}),name);return request('/api/chat/room/group-test/attachments',id,'POST',form);};
  assert.equal((await upload(null)).status,401);
  for(const id of [foreign,outside,inactive])assert.equal((await upload(id)).status,403);
  assert.equal((await upload(worker,'malware.exe')).status,400);
  assert.equal((await upload(worker,'fake.pdf','<script>bad</script>')).status,400);
  assert.equal((await upload(worker,'big.pdf',new Uint8Array(26*1024*1024))).status,400);
  const result=await upload(worker);assert.equal(result.status,201);const sent=(await result.json()).message;
  assert.equal(sent.attachment_name,'proof.pdf');assert.equal(sent.attachment_type,'application/pdf');assert.equal(sent.sender_avatar,'https://example.invalid/avatar.jpg');
  const path='/api/chat/attachments/'+sent.attachment_id+'/content';
  for(const id of [foreign,outside,inactive])assert.equal((await request(path,id)).status,403);
  const download=await request(path,boss);assert.equal(download.status,200);assert.equal(download.headers.get('cache-control'),'private, no-store');assert.equal(await download.text(),'%PDF-1.4\nTest');
  const history=(await (await request('/api/chat/messages/group-test',boss)).json()).messages;assert.equal(history[0].attachment_id,sent.attachment_id);assert.equal(history[0].attachment_name,'proof.pdf');
  for(const [original,expected] of [
    ['Plan d’été 📦.pdf','Plan d’été 📦.pdf'],
    ['Literal %20.pdf','Literal %20.pdf'],
    ['a'.repeat(190)+'.pdf','a'.repeat(190)+'.pdf'],
    ['証'.repeat(110)+'.pdf','証'.repeat(78)+'.pdf'],
  ]){
   const result=await upload(worker,original);
   assert.equal(result.status,201,original);
   const {message}=await result.json();
   assert.equal(message.attachment_name,expected);
   const response=await request('/api/chat/attachments/'+message.attachment_id+'/content',boss);
   assert.equal(response.status,200);
   assert.equal(response.headers.get('content-disposition'),"attachment; filename*=UTF-8''"+encodeURIComponent(expected));
   assert.equal(response.headers.get('content-type'),'application/pdf');
   assert.equal(await response.text(),'%PDF-1.4\nTest');
  }
  // React Native percent-encodes the multipart filename, but sends strings as raw UTF-8.
  const uploadNative=(name,metadata)=>{
   const bound='future-chat-native-fixture';
   const values=metadata.map(value=>'--'+bound+'\r\nContent-Disposition: form-data; name="originalFileName"\r\n\r\n'+value+'\r\n');
   const file='--'+bound+'\r\nContent-Disposition: form-data; name="file"; filename="'+encodeURIComponent(name.replace(/\//g,'_'))+'"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4\nTest\r\n';
   return fetch(base+'/api/chat/room/group-test/attachments',{method:'POST',headers:{Authorization:'Bearer '+jwt.sign({id:worker},process.env.JWT_SECRET),'Content-Type':'multipart/form-data; boundary='+bound},body:file+values.join('')+'--'+bound+'--\r\n'});
  };
  for(const [wire,metadata,expected] of [
   ['Delivery proof.pdf',['Delivery proof.pdf'],'Delivery proof.pdf'],
   ['Plan d’été 📦.pdf',['Plan d’été 📦.pdf'],'Plan d’été 📦.pdf'],
   ['100% complete.pdf',['100% complete.pdf'],'100% complete.pdf'],
   ['Literal %20.pdf',['Literal %20.pdf'],'Literal %20.pdf'],
   ['証'.repeat(110)+'.pdf',['証'.repeat(110)+'.pdf'],'証'.repeat(78)+'.pdf'],
   ['proof.pdf',['renamed.png'],'proof.pdf'],
   ['proof.pdf',['unrelated.pdf'],'proof.pdf'],
   ['proof.pdf',['first.pdf','second.pdf'],'proof.pdf'],
   ['Legacy proof.pdf',[],'Legacy%20proof.pdf'],
  ]){
   const result=await uploadNative(wire,metadata);assert.equal(result.status,201);
   const {message}=await result.json();assert.equal(message.attachment_name,expected);
   const response=await request('/api/chat/attachments/'+message.attachment_id+'/content',boss);
   assert.equal(response.status,200);
   assert.equal(response.headers.get('content-disposition'),"attachment; filename*=UTF-8''"+encodeURIComponent(expected));
   assert.equal(response.headers.get('content-type'),'application/pdf');
   assert.deepEqual(Buffer.from(await response.arrayBuffer()),Buffer.from('%PDF-1.4\nTest'));
  }
  assert.equal((await uploadNative('unapproved.exe',['friendly.pdf'])).status,400);
  const detail=(await (await request('/api/chat/room/group-test/details',boss)).json()).room;assert.equal(detail.can_edit_photo,true);
  assert.equal((await (await request('/api/chat/room/group-test/details',worker)).json()).room.can_edit_photo,false);
  // The current sender projection is independent of message age and media.
  const membership=(await query("SELECT membership_instance_id FROM chat_room_members WHERE room_id='group-test' AND user_id=$1",[boss])).rows[0].membership_instance_id;
  const identityUrl=(extras={})=>'/api/chat/room/group-test/sender-presentations?'+new URLSearchParams({
    expectedActorId:boss,expectedCompanyId:company,membershipInstanceId:membership,
    senderIds:[boss,worker,foreign,outside,inactive].join(','),...extras,
  });
  const rosterUrl=(room='group-test',extras={})=>'/api/chat/room/'+room+'/member-presentations?'+new URLSearchParams({
    expectedActorId:boss,expectedCompanyId:company,membershipInstanceId:membership,...extras,
  });
  await query("INSERT INTO chat_rooms(id,company_id,is_group,name,created_by) VALUES('empty-direct',$1,false,'Legacy stored label',$2)",[company,boss]);
  for(const u of [boss,worker,foreign]) await query("INSERT INTO chat_room_members(room_id,user_id) VALUES('empty-direct',$1)",[u]);
  const roomPresentations=async()=>{
    const read=await request('/api/chat/rooms/'+boss,boss);assert.equal(read.status,200);
    assert.equal(read.headers.get('cache-control'),'private, no-store');
    const rows=(await read.json()).rooms, row=rows.find(room=>room.id==='empty-direct');
    const title=await request('/api/chat/room/empty-direct/details',boss);assert.equal(title.status,200);
    const current=(await title.json()).room;
    assert.equal(row.last_message,null);assert.equal(current.is_group,false);
    assert.equal(row.other_user_name,current.other_user_name);assert.equal(row.other_user_avatar,current.other_user_avatar);
    assert.equal(rows.find(room=>room.id==='group-test').name,'Crew');
    return [current.other_user_name,current.other_user_avatar];
  };
  const readSenderCapability=async(path='/api/chat/messages/group-test?limit=2&views=1')=>(await request(path,boss)).json();
  const oldDisplay=process.env.DISPLAY_PROFILE_ENABLED,oldChat=process.env.DISPLAY_PROFILE_CHAT_ENABLED;
  try {
    delete process.env.DISPLAY_PROFILE_ENABLED;delete process.env.DISPLAY_PROFILE_CHAT_ENABLED;
    assert.equal((await request(rosterUrl(),boss)).status,404);
    assert.deepEqual(await roomPresentations(),['Test User','https://example.invalid/avatar.jpg']);
    assert.equal((await request(identityUrl(),boss)).status,404);
    assert.equal((await readSenderCapability()).senderPresentationAvailable,undefined);
    assert.equal((await readSenderCapability()).groupMemberPresentationAvailable,undefined);
    process.env.DISPLAY_PROFILE_ENABLED='true';
    assert.equal((await request(identityUrl(),boss)).status,404);
    assert.equal((await readSenderCapability()).senderPresentationAvailable,undefined);
    process.env.DISPLAY_PROFILE_CHAT_ENABLED='true';
    assert.equal((await request(rosterUrl(),boss)).status,503);
    assert.equal((await request(identityUrl(),boss)).status,503,'enabled endpoint cannot pretend missing migration works');
    assert.deepEqual(await roomPresentations(),['Test User','https://example.invalid/avatar.jpg']);
    await db.exec(require('fs').readFileSync(require('path').join(__dirname,'../migrations/20261202_display_identity.sql'),'utf8'));
    await query("INSERT INTO user_display_profiles VALUES($1,$2,'Current name',gen_random_uuid())",[worker,company]);
    await query("UPDATE users SET profile_pic='https://example.invalid/current.jpg' WHERE id=$1",[worker]);
    await query("INSERT INTO chat_room_members(room_id,user_id) VALUES('group-test',$1)",[foreign]);
    await query("INSERT INTO user_display_profiles VALUES($1,$2,'Wrong company',gen_random_uuid())",[worker,other]);
    const getPeople=async(query='')=>{const r=await request('/api/users/company'+query,boss);assert.equal(r.status,200);return r.json();};
    const picker=await getPeople('?chatPresentation=1');
    assert.equal(picker.chatPresentation,true);
    assert.equal(picker.users.find(u=>u.id===worker).display_name,'Current name');
    assert.equal(picker.users.find(u=>u.id===worker).profile_pic,'https://example.invalid/current.jpg');
    assert.equal(picker.users.find(u=>u.id===worker).email,undefined);
    assert.equal(picker.users.some(u=>u.id===foreign||u.id===inactive),false);
    const regular=await getPeople();
    assert.equal(regular.chatPresentation,undefined);
    assert.equal(regular.users.find(u=>u.id===worker).display_name,undefined);

    assert.deepEqual(await roomPresentations(),['Current name','https://example.invalid/current.jpg']);
    assert.equal((await request('/api/chat/room/empty-direct/details',outside)).status,403);
    assert.equal((await request('/api/chat/room/empty-direct/details',foreign)).status,403);
    assert.equal((await (await request('/api/users/me',worker)).json()).user.first_name,'Test');
    delete process.env.DISPLAY_PROFILE_CHAT_ENABLED;
    assert.equal((await getPeople('?chatPresentation=1')).chatPresentation,undefined);
    assert.deepEqual(await roomPresentations(),['Test User','https://example.invalid/current.jpg']);
    process.env.DISPLAY_PROFILE_CHAT_ENABLED='true';
    const response=await request(identityUrl(),boss);assert.equal(response.status,200);
    // A member who has never posted still belongs in the roster.
    const silent='00000000-0000-4000-a000-000000000010';
    await query("INSERT INTO users(id,company_id,role,first_name,email) VALUES($1,$2,'employee','Never Posted','hidden@example.invalid')",[silent,company]);
    await query("INSERT INTO chat_room_members(room_id,user_id) VALUES('group-test',$1)",[silent]);
    const roster=await request(rosterUrl(),boss);
    assert.equal(roster.status,200); assert.equal(roster.headers.get('cache-control'),'private, no-store');
    assert.deepEqual(await roster.json(),{success:true,scope:{actorId:boss,companyId:company,roomId:'group-test',membershipInstanceId:membership},
      members:[{userId:boss,displayName:'Test User',avatarUrl:'https://example.invalid/avatar.jpg'},
        {userId:worker,displayName:'Current name',avatarUrl:'https://example.invalid/current.jpg'},
        {userId:silent,displayName:'Never Posted',avatarUrl:null}],capped:false});
    assert.equal((await request(rosterUrl('support-ticket-test'),boss)).status,404);
    const directMember=(await query("SELECT membership_instance_id FROM chat_room_members WHERE room_id='empty-direct' AND user_id=$1",[boss])).rows[0].membership_instance_id;
    assert.equal((await request(rosterUrl('empty-direct',{membershipInstanceId:directMember}),boss)).status,404);
    assert.equal((await request(rosterUrl('group-test',{expectedActorId:outside}),outside)).status,403);
    assert.equal((await request(rosterUrl('group-test',{extra:'true'}),boss)).status,400);
    const capability=await readSenderCapability();
    assert.equal(capability.senderPresentationAvailable,true);
    assert.equal(capability.groupMemberPresentationAvailable,true);
    assert.equal(capability.viewContext.membershipInstanceId,membership);
    assert.equal((await readSenderCapability('/api/chat/messages/group-test?limit=2')).senderPresentationAvailable,undefined);
    await query("DELETE FROM chat_room_members WHERE room_id='group-test' AND user_id=$1",[foreign]);
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    assert.deepEqual(await response.json(),{success:true,scope:{actorId:boss,companyId:company,roomId:'group-test',membershipInstanceId:membership},
      presentations:[{senderId:boss,displayName:'Test User',avatarUrl:'https://example.invalid/avatar.jpg'},
        {senderId:worker,displayName:'Current name',avatarUrl:'https://example.invalid/current.jpg'}]});
    await query("UPDATE user_display_profiles SET display_name=NULL WHERE user_id=$1 AND company_id=$2",[worker,company]);
    await query("UPDATE users SET profile_pic=NULL WHERE id=$1",[worker]);
    assert.deepEqual(await roomPresentations(),['Test User',null]);
    const refreshed=await (await request(rosterUrl(),boss)).json();
    assert.deepEqual(refreshed.members.find(member=>member.userId===worker),{userId:worker,displayName:'Test User',avatarUrl:null});
    const cleared=await (await request(identityUrl(),boss)).json();
    assert.deepEqual(cleared.presentations.at(-1),{senderId:worker,displayName:'Test User',avatarUrl:null});
    assert.equal((await request(identityUrl(),worker)).status,403);
    assert.equal((await request(identityUrl({membershipInstanceId:foreign}),boss)).status,403);
    assert.equal((await request(identityUrl({expectedCompanyId:other}),boss)).status,403);
    assert.equal((await request(identityUrl({senderIds:worker+','+worker}),boss)).status,400);
    assert.equal((await request(identityUrl({senderIds:'x'.repeat(3700)}),boss)).status,400);
    assert.equal((await request(identityUrl().replace('group-test','support-ticket-test'),boss)).status,404);
    // The creator plus 100 invitees is a complete valid group, not a truncation.
    await query(`INSERT INTO users(id,company_id,role,first_name)
      SELECT ('00000000-0000-4000-a000-' || lpad(n::text,12,'0'))::uuid,$1,'employee','Member'
      FROM generate_series(100,197) AS n`,[company]);
    await query("INSERT INTO chat_room_members(room_id,user_id) SELECT 'group-test',id FROM users WHERE id BETWEEN '00000000-0000-4000-a000-000000000100' AND '00000000-0000-4000-a000-000000000197'");
    const boundary=await (await request(rosterUrl(),boss)).json();
    assert.equal(boundary.members.length,101);assert.equal(boundary.capped,false);
    await query("INSERT INTO chat_room_members(room_id,user_id) VALUES('group-test',$1)",[outside]);
    const oversize=await (await request(rosterUrl(),boss)).json();
    assert.equal(oversize.members.length,101);assert.equal(oversize.capped,true);
    await query("DELETE FROM chat_room_members WHERE room_id='group-test' AND user_id=$1",[boss]);
    await query("INSERT INTO chat_room_members(room_id,user_id) VALUES('group-test',$1)",[boss]);
    assert.equal((await request(identityUrl(),boss)).status,403,'rejoin invalidates old member instance');
    assert.equal((await request(rosterUrl(),boss)).status,403,'rejoin also invalidates old roster scope');
  } finally {
    if(oldDisplay===undefined)delete process.env.DISPLAY_PROFILE_ENABLED;else process.env.DISPLAY_PROFILE_ENABLED=oldDisplay;
    if(oldChat===undefined)delete process.env.DISPLAY_PROFILE_CHAT_ENABLED;else process.env.DISPLAY_PROFILE_CHAT_ENABLED=oldChat;
  }
  const photo=new FormData();photo.append('photo',new Blob(['fake']),'photo.jpg');assert.equal((await request('/api/chat/room/group-test/photo',worker,'POST',photo)).status,403);
  const profile=(await (await request('/api/users/me',worker)).json()).user;assert.equal(profile.current_rate,25);assert.equal(profile.scheduled_rates[0].hourly_rate,30);assert.equal(profile.id,worker);
  const noRate=(await (await request('/api/users/me',outside)).json()).user;assert.equal(noRate.current_rate,null);
  assert.equal((await request('/api/payroll/employees/rate',worker,'POST',{employeeId:worker,hourlyRate:50})).status,403);
  assert.equal((await request('/api/payroll/employees/rate',boss,'POST',{employeeId:foreign,hourlyRate:50})).status,403);
  for(const body of [{employeeId:worker,hourlyRate:'bad'},{employeeId:worker,hourlyRate:26,effectiveDate:'2026-02-30'}])assert.equal((await request('/api/payroll/employees/rate',boss,'POST',body)).status,400);
  assert.equal((await request('/api/payroll/employees/compensation',boss,'POST',{employeeIds:[worker,worker],raiseType:'fixed',raiseValue:2,effectiveDate:'2020-01-03'})).status,200);
  assert.equal((await (await request('/api/users/me',worker)).json()).user.current_rate,27);
  const message=await request('/api/chat/message',worker,'POST',{roomId:'group-test',message:'Text still works'});assert.equal(message.status,200);
  await query("DELETE FROM chat_room_members WHERE user_id=$1",[worker]);assert.equal((await request(path,worker)).status,403);
 }finally{if(server)await new Promise(resolve=>server.close(resolve));pool.query=oldQuery;pool.connect=oldConnect;storage.uploadPrivateChatFile=oldUpload;storage.readPrivateChatFile=oldRead;storage.removePrivateChatFile=oldRemove;await db.close();}
});

test('filenames and MIME checks reject active files',()=>{
 const {chatFileType,safeFilename}=require('../dist/services/chatFiles');
 assert.equal(safeFilename('../../secret.pdf'),'secret.pdf');assert.equal(safeFilename('C:\\temp\\report.pdf'),'report.pdf');
 assert.throws(()=>chatFileType('bad.svg',Buffer.from('<svg/>')));assert.throws(()=>chatFileType('bad.html',Buffer.from('html')));
 assert.equal(chatFileType('notes.docx',Buffer.from('PK\x03\x04test')),'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
});

test('cloud uploads are authenticated raw assets and preserve original bytes',async()=>{
 const {v2:cloudinary}=require('cloudinary');const old=cloudinary.uploader.upload_stream;
 let options,received;
 cloudinary.uploader.upload_stream=(opts,done)=>{options=opts;const {Writable}=require('stream');return new Writable({write(chunk,encoding,next){received=Buffer.concat([received||Buffer.alloc(0),chunk]);next();},final(next){done(null,{});next();}});};
 try {const bytes=Buffer.from('%PDF-1.4 original');const id=await require('../dist/services/chatStorage').uploadPrivateChatFile(bytes,'report.pdf');assert.equal(options.type,'authenticated');assert.equal(options.resource_type,'raw');assert.equal(options.overwrite,false);assert.ok(id.endsWith('.pdf'));assert.deepEqual(received,bytes);}finally{cloudinary.uploader.upload_stream=old;}
});
