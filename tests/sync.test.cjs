// 実行：node tests/sync.test.cjs app.js
// app.js の同期部分だけを取り出し、Code.gs と同じ規則のモックシートで動かす
const fs=require("fs"), vm=require("vm"), assert=require("assert");
const src=fs.readFileSync(process.argv[2],"utf8");
const pick=(a,b)=>{const i=src.indexOf(a), j=src.indexOf(b,i); if(i<0||j<0) throw a; return src.slice(i,j);};
let code = pick("function touch(o)","function putFrost")
  + pick("let flushTimer = null","window.addEventListener(\"online\"");
code = code.replace(/const SYNC_TIMEOUT = \d+;/,"const SYNC_TIMEOUT = 200;");
function makeServer(){
  const sh={plantings:[],logs:[],frost:[],settings:[]}; let seq=0;
  return { sh,
    apply(ops){ return ops.map(o=>{ const t=sh[o.table], i=t.findIndex(r=>r.id===o.id), cur=i<0?null:t[i], cv=cur?cur.version:0;
      if((o.baseVersion||0)!==cv) return {table:o.table,id:o.id,status:"conflict",current:cur?{...cur}:null};
      const row={...o.row,id:o.id,version:cv+1,changeSeq:++seq}; if(i<0) t.push(row); else t[i]=row;
      return {table:o.table,id:o.id,status:"ok",version:row.version}; }); },
    dump(){ return {ok:true,changeSeq:seq,schema:5,plantings:sh.plantings.map(r=>({...r})),logs:sh.logs.map(r=>({...r})),frost:[],settings:sh.settings.map(r=>({...r}))}; } };
}
function setup(opts={}){
  const srv=makeServer(); const calls=[]; let hook=opts.hook||null;
  const ctx={ console, setTimeout, clearTimeout, Promise, JSON, Date, Math, Number, String, Object, Array, Set, Error,
    AbortController: opts.noAbort?undefined:AbortController, navigator:{onLine:true}, PREVIEW:false,
    state:{ plantings:[], logs:[], frost:[], unknown:[], settings:{_v:0}, sync:{url:"https://script.google.com/x",outbox:[],lastOk:0,lastPull:0,lastErr:"",changeSeq:0,conflicts:0}, sample:false },
    cropById:()=>({name:"トマト",unit:"個",tasks:[]}), slotBed:()=>"b1", parseSpots:()=>({}), spotsText:()=>"",
    save(){}, renderAll(){}, renderSyncDot(){}, toast(){}, };
  ctx.fetch=(url,o)=>{ const isPost=o&&o.method==="POST"; const body=isPost?JSON.parse(o.body):null; const c={isPost,body}; calls.push(c);
    const respond=()=>{ const j=isPost?{ok:true,results:srv.apply(body.ops)}:srv.dump(); const t=JSON.stringify(j); return {status:200,text:async()=>t}; };
    if(hook) return hook(c,respond,o); return Promise.resolve(respond()); };
  vm.createContext(ctx); vm.runInContext(code+"\nthis.__={sync,push,pull,putLog,queueOp,get busy(){return busy}};",ctx);
  return {ctx,srv,calls,api:ctx.__,setHook:h=>hook=h};
}
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const tests=[];
const T=(n,f)=>tests.push([n,f]);

T("同期中の2本目は busy で、通信を増やさない（時間が経っても）", async()=>{
  const e=setup(); let release; e.setHook((c,respond)=>c.isPost&&!release? new Promise(r=>release=()=>r(respond())) : Promise.resolve(respond()));
  e.api.putLog({id:"l1",plantingId:"p",taskId:"t",date:"2026-12-01",type:"harvest",qty:3});
  const a=e.api.sync(true); await wait(5);
  assert.equal(await e.api.sync(false),"busy"); assert.equal(await e.api.sync(true),"busy");
  assert.equal(e.calls.length,1); release(); await a; assert.equal(e.api.busy,false);
});
T("各通信が時間内でも合計が長い同期の最中に、2本目が通らない（v5.15の135秒問題）", async()=>{
  const e=setup(); e.setHook((c,respond)=>c.isPost? wait(150).then(respond) : Promise.resolve(respond()));
  for(let i=0;i<801;i++) e.ctx.state.logs.push({id:"l"+i,plantingId:"p",taskId:"t",date:"2026-12-01",type:"work",_v:0});
  e.ctx.state.logs.forEach(l=>e.api.queueOp("logs",l));
  const a=e.api.sync(false); await wait(650);
  const n=e.calls.length; assert.equal(await e.api.sync(false),"busy"); await a;
  const ids=e.calls.filter(c=>c.isPost).flatMap(c=>c.body.ops.map(o=>o.id));
  assert.equal(ids.length,new Set(ids).size,"重複送信なし"); assert.equal(e.srv.sh.logs.length,801);
});
T("先発が一覧を取得中に追加した収穫は、端末から消えず、終了後に送られる", async()=>{
  const e=setup(); 
  e.api.putLog({id:"l1",plantingId:"p",taskId:"t",date:"2026-12-01",type:"work"});
  let releaseGet; e.setHook((c,respond)=>!c.isPost && !releaseGet ? new Promise(r=>releaseGet=()=>r(respond())) : Promise.resolve(respond()));
  const a=e.api.sync(true); await wait(5); assert.ok(releaseGet,"GET待ち");
  e.api.putLog({id:"h7",plantingId:"p",taskId:"t",date:"2026-12-05",type:"harvest",qty:7});   // 取得中に追加
  assert.equal(await e.api.sync(false),"busy");
  releaseGet(); await a;
  assert.ok(e.ctx.state.logs.find(l=>l.id==="h7"),"端末に残る");
  await wait(500);  // 終了後の送り直し（300ms後）
  assert.ok(e.srv.sh.logs.find(r=>r.id==="h7"),"シートに届く"); assert.equal(e.ctx.state.sync.outbox.length,0);
});
T("送信中に収穫数を直した：古い ok 応答で戻らず、両方 7 になる", async()=>{
  const e=setup(); const l={id:"h",plantingId:"p",taskId:"t",date:"2026-12-01",type:"harvest",qty:2};
  e.api.putLog(l); let rel; e.setHook((c,respond)=>c.isPost&&!rel? new Promise(r=>rel=()=>r(respond())):Promise.resolve(respond()));
  const a=e.api.sync(true); await wait(5);
  e.api.putLog({...e.ctx.state.logs[0],qty:7}); rel(); await a;
  assert.equal(e.ctx.state.logs[0].qty,7); assert.equal(e.srv.sh.logs[0].qty,7); assert.equal(e.ctx.state.sync.outbox.length,0);
  assert.equal(e.ctx.state.logs[0]._v, e.srv.sh.logs[0].version);
});
T("送信中に直した＋別端末の古い変更と競合：端末の新しい編集が残り、シートも同じ", async()=>{
  const e=setup(); e.srv.sh.logs.push({id:"h",plantingId:"p",taskId:"t",date:"2026-12-01",type:"harvest",qty:4,updatedAt:1,version:2});
  e.ctx.state.logs.push({id:"h",plantingId:"p",taskId:"t",date:"2026-12-01",type:"harvest",qty:1,_v:1,updatedAt:0});
  e.api.putLog({...e.ctx.state.logs[0],qty:2});
  let rel; e.setHook((c,respond)=>c.isPost&&!rel? new Promise(r=>rel=()=>r(respond())):Promise.resolve(respond()));
  const a=e.api.sync(true); await wait(5);
  e.api.putLog({...e.ctx.state.logs[0],qty:7}); rel(); await a;
  assert.equal(e.ctx.state.logs[0].qty,7); assert.equal(e.srv.sh.logs[0].qty,7); assert.equal(e.ctx.state.sync.outbox.length,0);
  assert.equal(e.ctx.state.logs[0]._v, e.srv.sh.logs[0].version);
});
T("送信中に2→7と直し、その間の別端末の変更(4)が2より新しく7より古い：端末が4に戻らない", async()=>{
  const e=setup(); e.ctx.state.logs.push({id:"h",plantingId:"p",taskId:"t",date:"2026-12-01",type:"harvest",qty:1,_v:1,updatedAt:0});
  e.api.putLog({...e.ctx.state.logs[0],qty:2}); const t2=e.ctx.state.logs[0].updatedAt;
  e.srv.sh.logs.push({id:"h",plantingId:"p",taskId:"t",date:"2026-12-01",type:"harvest",qty:4,updatedAt:t2+1,version:2});
  let rel; e.setHook((c,respond)=>c.isPost&&!rel? new Promise(r=>rel=()=>r(respond())):Promise.resolve(respond()));
  const a=e.api.sync(true); await wait(10);
  e.api.putLog({...e.ctx.state.logs[0],qty:7}); rel(); await a;
  assert.equal(e.srv.sh.logs[0].qty,7,"シート"); assert.equal(e.ctx.state.logs[0].qty,7,"端末");
});
T("自動送信中に「今すぐ同期」：先発の送信後、未送信0件でも受信(GET)が1回行われる", async()=>{
  const e=setup(); let rel; e.setHook((c,respond)=>c.isPost&&!rel? new Promise(r=>rel=()=>r(respond())):Promise.resolve(respond()));
  e.api.putLog({id:"l1",plantingId:"p",taskId:"t",date:"2026-12-01",type:"work"});
  e.srv.sh.logs.push({id:"x",plantingId:"p",taskId:"t",date:"2026-12-02",type:"work",updatedAt:1,version:1});   // 別端末の記録
  const a=e.api.sync(false); await wait(5);
  assert.equal(await e.api.sync(true),"busy");
  rel(); await a; assert.equal(e.ctx.state.sync.outbox.length,0);
  await wait(500);
  assert.ok(e.calls.some(c=>!c.isPost),"GETが発生"); assert.ok(e.ctx.state.logs.find(l=>l.id==="x"),"別端末の記録を取り込む");
});
T("受信の予約は、待機中の編集で送信タイマーが掛け直されても消えない", async()=>{
  const e=setup(); let rel; e.setHook((c,respond)=>c.isPost&&!rel? new Promise(r=>rel=()=>r(respond())):Promise.resolve(respond()));
  e.api.putLog({id:"l1",plantingId:"p",taskId:"t",date:"2026-12-01",type:"work"});
  e.srv.sh.logs.push({id:"x",plantingId:"p",taskId:"t",date:"2026-12-02",type:"work",updatedAt:1,version:1});
  const a=e.api.sync(false); await wait(5);
  assert.equal(await e.api.sync(true),"busy");
  rel(); await a; await wait(100);
  e.api.putLog({id:"l2",plantingId:"p",taskId:"t",date:"2026-12-03",type:"work"});   // 300ms の予約を 1500ms に掛け直す
  await wait(1700);
  assert.ok(e.ctx.state.logs.find(l=>l.id==="x"),"取り込む"); assert.ok(e.srv.sh.logs.find(r=>r.id==="l2"),"送る");
});
T("別端末の方が新しければ、従来どおりシートを採用", async()=>{
  const e=setup(); e.ctx.state.logs.push({id:"h",plantingId:"p",taskId:"t",date:"2026-12-01",type:"harvest",qty:1,_v:1,updatedAt:0});
  e.api.putLog({...e.ctx.state.logs[0],qty:2});
  e.srv.sh.logs.push({id:"h",plantingId:"p",taskId:"t",date:"2026-12-01",type:"harvest",qty:9,updatedAt:Date.now()+60000,version:2});
  await e.api.sync(true); assert.equal(e.ctx.state.logs[0].qty,9); assert.equal(e.srv.sh.logs[0].qty,9);
});
T("同じミリ秒の連続編集でも updatedAt が進む", async()=>{
  const e=setup(); const o={updatedAt:Date.now()+5000}; const b=o.updatedAt; e.ctx.touch? 0:0;
  vm.runInContext("1",e.ctx); e.api.putLog(Object.assign(o,{id:"x",plantingId:"p",taskId:"t",date:"2026-12-01",type:"work"}));
  assert.ok(e.ctx.state.logs[0].updatedAt>b);
});
T("AbortController なし＋応答が来ない：時間切れで終わり、busy が解ける。遅れた応答は反映しない", async()=>{
  const e=setup({noAbort:true}); let late; e.setHook((c,respond)=>new Promise(r=>late=()=>r(respond())));
  e.api.putLog({id:"l1",plantingId:"p",taskId:"t",date:"2026-12-01",type:"work"});
  const t0=Date.now(); await e.api.sync(true); assert.ok(Date.now()-t0<1000);
  assert.equal(e.api.busy,false); assert.match(e.ctx.state.sync.lastErr,/時間内/);
  late(); await wait(20); assert.equal(e.ctx.state.sync.outbox.length,1,"未確認の編集は残す");
  e.setHook(null); await e.api.sync(true); assert.equal(e.ctx.state.sync.outbox.length,0); assert.equal(e.srv.sh.logs.length,1);
});
T("中断を無視する fetch でも時間切れで終わる", async()=>{
  const e=setup(); e.setHook(()=>new Promise(()=>{}));
  e.api.putLog({id:"l1",plantingId:"p",taskId:"t",date:"2026-12-01",type:"work"});
  await e.api.sync(false); assert.equal(e.api.busy,false); assert.match(e.ctx.state.sync.lastErr,/時間内/);
});
(async()=>{ let ok=0; for(const [n,f] of tests){ try{ await Promise.race([f(), new Promise((_,j)=>setTimeout(()=>j(new Error("3秒以内に終わらない（同期が待ち続けた）")),3000))]); ok++; console.log("✔",n);}catch(err){ console.log("✘",n,"\n   ",err.message);} }
  console.log(`${ok}/${tests.length}`); process.exit(ok===tests.length?0:1); })();
