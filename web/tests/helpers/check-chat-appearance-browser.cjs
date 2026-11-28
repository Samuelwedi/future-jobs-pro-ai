// Run from web after a default local Vite build: WEB_CHAT_CHROMIUM=<local binary> node tests/helpers/check-chat-appearance-browser.cjs
// Loopback fixtures only. Refuses external requests and uses neither Expo nor the hosted API.
const assert=require('node:assert/strict'),http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(require.resolve('playwright',{paths:[process.cwd()]}));
const dist=path.join(process.cwd(),'dist');
const owner={id:'10000000-0000-4000-a000-000000000001',companyId:'20000000-0000-4000-a000-000000000001',role:'employee',firstName:'Tester'};
let current=owner;
const room='theme-test';
const row=()=>({id:'synthetic',room_id:room,company_id:current.companyId,sender_id:current.id,message:'Synthetic theme message',created_at:'2026-11-28T22:00:00Z'});
const server=http.createServer((req,res)=>{
 const p=new URL(req.url,'http://127.0.0.1').pathname;
 const json=body=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(body));};
 if(p==='/api/auth/session')return json({user:current});
 if(p==='/api/chat/room/'+room)return json({success:true,messages:[row()],hasMore:false,nextCursor:null});
 if(p==='/api/chat/room/'+room+'/details')return json({success:true,room:{id:room}});
 if(p.startsWith('/socket.io')){res.statusCode=404;return res.end();}
 if(p.startsWith('/api/'))return json({success:true,notifications:[]});
 const file=path.resolve(dist,'.'+p);
 const found=file.startsWith(dist+path.sep)&&fs.existsSync(file)&&fs.statSync(file).isFile();
 const name=found?file:path.join(dist,'index.html');
 res.setHeader('Content-Type',{'.js':'application/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml'}[path.extname(name)]||'application/octet-stream');
 res.end(fs.readFileSync(name));
});
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const origin='http://127.0.0.1:'+server.address().port;
 const browser=await chromium.launch({headless:true,executablePath:process.env.WEB_CHAT_CHROMIUM,args:['--no-sandbox']});
 try{
  const context=await browser.newContext({viewport:{width:390,height:770},serviceWorkers:'block'});
  await context.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
  await context.routeWebSocket('**/*',socket=>socket.close());
  await context.addInitScript(u=>{
    Object.defineProperty(document,'hasFocus',{value:()=>true});
    if(!localStorage.getItem('token')) {
      localStorage.setItem('token','fixture-token');
      localStorage.setItem('user',JSON.stringify(u));
    }
  },owner);
  const first=await context.newPage(), url=origin+'/chat/'+room;
  const open=async p=>{await p.getByRole('button',{name:'Chat appearance (this browser)',exact:true}).click({timeout:12000});};
  const selected=(p,label)=>p.getByRole('button',{name:label,exact:true}).getAttribute('aria-pressed');
  async function bubble(p){
    return p.getByText('Synthetic theme message',{exact:true}).evaluate(el=>getComputedStyle(el.parentElement).backgroundColor);
  }
  await first.goto(url); await open(first);
  assert.equal(await selected(first,'Default'),'true');
  assert.equal(await bubble(first),'rgb(0, 212, 255)');
  await first.getByRole('button',{name:'Ocean',exact:true}).click();
  assert.equal(await selected(first,'Ocean'),'true');
  assert.equal(await bubble(first),'rgb(186, 230, 253)');
  await first.reload(); await open(first);
  assert.equal(await selected(first,'Ocean'),'true');
  const next=await context.newPage(); await next.goto(url); await open(next);
  await next.getByRole('button',{name:'Forest',exact:true}).click();
  await first.getByRole('button',{name:'Forest',exact:true,pressed:true}).waitFor({timeout:6000});
  assert.equal(await bubble(first),'rgb(187, 247, 208)');
  current={...owner,companyId:'20000000-0000-4000-a000-000000000002'};
  await first.evaluate(u=>{
    localStorage.setItem('token','other-fixture-token');localStorage.setItem('user',JSON.stringify(u));
    window.dispatchEvent(new Event('auth-session-changed'));
  },current);
  await open(first); assert.equal(await selected(first,'Default'),'true');
  assert.equal(await bubble(first),'rgb(0, 212, 255)');
  assert.equal(await first.evaluate(u=>localStorage.getItem('futureJobs.chatAppearance.v1:'+JSON.stringify([u.companyId,u.id])),owner),'forest');
  console.log('BROWSER_UI_PASS: actual built Future Jobs chat, accessible pressed state and rendered palette, reload, tab update, and account isolation');
 }finally{await browser.close();await new Promise(r=>server.close(r));}
})().catch(e=>{console.error(e);server.close();process.exitCode=1;});
