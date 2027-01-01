import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import {isolatedFilm} from "./managed-fixture.mjs";

const over={context:298224,rounds:437,state:"completed"};
async function setup(t,opts={}){
  const f=await isolatedFilm({managed:false,legacy:true,reading:{},gate:false,...opts});
  t.after(()=>f.close());
  f.post=(route,body={})=>f.req(route,{eventId:randomUUID(),...body});
  f.event=(j,action)=>f.post("work/event",{id:j.id,sessionId:j.session||j.previous,receiptId:j.receiptId,action,result:"核对原回执"});
  f.resume=j=>f.post("session/retry",{resumeOf:j.id,prompt:"继续"});
  return f;
}
for(const oldFirst of [true,false]) test("一 同会话两条指令一次等待，核实一次只能恢复一次 "+(oldFirst?"先旧":"先新"),async t=>{
  const f=await setup(t,{gate:!oldFirst});
  assert.ok((oldFirst?await f.post("message",{text:"第一条"}):await f.post("gates/decide",{...f.approval,action:"approve"})).ok);
  assert.ok((await f.post("session/message",{text:"追加"})).ok);
  const [a,b]=f.jobs();
  const cycle=async status=>{
    const state=f.get();
    state.tracks.main.status=status;
    f.put(state);
    f.readings.set(f.pm,{state:"completed",ended:Date.now()});
    await f.start();
    const {usage}=await f.req("work/usage");
    assert.equal(usage.operations.filter(o=>o.status==="render").length,1);
    state.tracks.main.status="running";f.put(state);
    await f.start();
  };
  await cycle("waiting_render");
  const [first,other]=oldFirst?[a,b]:[b,a];
  assert.ok((await f.event(first,"ready")).ok);
  await f.start();
  const results=await Promise.all([f.resume(other),f.resume(first)]);
  assert.deepEqual(results.map(r=>r.code).sort(),[200,409]);
  assert.equal(f.calls().length,3);
  const next=f.jobs().find(j=>j.kind==="retry" && j.session);
  await f.start();
  const late=await f.event(other,"ready");
  assert.equal(late.code,200);
  if(oldFirst){
    // 模拟旧版原单已经恢复，仍有同周期的第二条 ready 留在库中。
    f.app.db.updateLedger(l=>{
      const stale=l.jobs.find(x=>x.id===a.id);
      stale.status="ready";
      delete stale.waitOwner;
      delete stale.next;
    });
    await f.start();
  }
  for(const j of [b,a])assert.equal((await f.resume(j)).code,409);
  assert.equal(f.calls().length,3);
  await cycle("waiting_render");
  assert.ok((await f.event(next,"ready")).ok);
  assert.ok((await f.resume(next)).ok);
  assert.equal(f.calls().length,4);
});
for(const fault of ["foreignSend","refused","splitId","waitOnly","waitId","waitTarget"])test("二 矛盾或证据不足禁止补签 "+fault,async t=>{
  const f=await setup(t,{fault,gate:true});
  const body={...f.approval,action:"approve"};
  const first=await f.post("gates/decide",body);
  assert.equal(first.code,502);
  await f.start();
  const [j]=f.jobs();
  assert.equal((await f.event(j,"confirmed")).code,409);
  await f.start();
  assert.equal((await f.post("gates/decide",body)).code,409);
  assert.equal(f.calls().length,1);
  assert.deepEqual(f.get().pendingGate,f.approval);
  assert.equal(f.get().orca.sessionId,f.pm);
  assert.ok(!fs.existsSync(f.dir+"/reviews/cover-user.json"));
  const frozen=f.jobs()[0];
  assert.equal(frozen.status,"unknown");
  assert.equal(frozen.sendEvidence.expected,f.pm);
  if(fault!=="waitOnly")assert.ok(frozen.sendEvidence.conflict || frozen.waitEvidence?.conflict);
  assert.equal((await f.event(j,"confirmed")).code,409);
  assert.equal(f.calls().length,1);
});
test("三 数据库和磁盘存在双主控，所有交互零调用",async t=>{
  const f=await setup(t);
  const s=f.get();
  s.orca.pmSessionId="orca_session_id:"+randomUUID();
  f.put(s);
  const results=[];
  for(const route of ["message","session/message","session/retry","session/switch-model"])
    results.push((await f.post(route,{text:"追加",hostId:"codex"})).code);
  s.pendingGate=f.approval;f.put(s);
  results.push((await f.post("gates/decide",{...f.approval,action:"approve"})).code);
  f.readings.set(f.pm,over);
  results.push((await f.post("work/handoff",{sessionId:f.pm})).code);
  assert.deepEqual(results,Array(6).fill(409));
  assert.equal(f.calls().length,0);
  assert.deepEqual(f.get(),s);
  assert.ok((await f.req("work/usage")).usage.conflict);
  assert.ok(!f.jobs().some(j=>j.status==="unknown"));
});
for(const fault of ["foreignTree","mappedTree","parent","missingId"])test("四 空聊工作区核对 "+fault,async t=>{
  const f=await setup(t,{fault,reading:{...over,...(fault==="mappedTree"?{workspaceId:"mirror"}:fault==="missingId"?{workspaceId:"unmatched"}:{})}});
  const r=await f.post("work/handoff",{sessionId:f.pm});
  if(fault==="foreignTree" || fault==="missingId"){
    assert.equal(r.code,409);
    assert.equal(f.calls().length,0);
    assert.equal(f.get().orca.sessionId,f.pm);
    assert.ok(!f.jobs().some(j=>j.status==="unknown"));
  }else{
    assert.equal(r.code,200,JSON.stringify(r));
    const args=f.calls()[0].args;
    assert.equal(args[args.indexOf("--worktree")+1],fault==="mappedTree"?"mirror":"original");
    assert.ok(!args.includes("--prompt"));
  }
});
test("二 断连后原请求和接收会话一致，只补签一次",async t=>{
  const f=await setup(t,{fault:"uncertain",gate:true});
  assert.equal((await f.post("gates/decide",{...f.approval,action:"approve"})).code,502);
  await f.start();
  const [j]=f.jobs();
  assert.equal((await f.event({...j,receiptId:randomUUID()},"confirmed")).code,409);
  const results=await Promise.all([f.event(j,"confirmed"),f.event(j,"confirmed")]);
  assert.deepEqual(results.map(r=>r.code).sort(),[200,409]);
  await f.start();
  assert.equal((await f.event(j,"confirmed")).code,409);
  assert.equal(JSON.parse(fs.readFileSync(f.dir+"/reviews/cover-user.json")).reference,j.receiptId);
  assert.equal(f.get().pendingGate,null);
  assert.equal(f.calls().length,1);
});

for(const [name,reply] of [
  ["同包成功与失败冲突",{receipt:{status:"failed"}}],
  ["失败后改报成功",{outcome:"failed"}],
  ["临时缺证后补全",{status:"pending",outcome:null}],
])test("终态核销 "+name,async t=>{
  const f=await setup(t,{gate:true,fault:"uncertain"});
  const before=f.get();
  const approve=()=>f.post("gates/decide",{...f.approval,action:"approve"});
  assert.equal((await approve()).code,502);
  f.waitResult(reply);
  await f.start();
  const [j]=f.jobs();
  const first=await f.event(j,"confirmed");
  f.waitResult({});
  await f.start();
  const second=await f.event(j,"confirmed");
  await f.start();
  const third=await f.event(j,"confirmed");
  const pending=reply.status==="pending";
  assert.deepEqual([first.code,second.code,third.code],[409,pending?200:409,409]);
  const file=f.dir+"/reviews/cover-user.json";
  if(pending){
    assert.equal(JSON.parse(fs.readFileSync(file)).reference,j.receiptId);
    assert.equal(f.get().pendingGate,null);
  }else{
    assert.equal((await approve()).code,409);
    assert.deepEqual(f.get(),before);
    assert.equal(f.app.db.getSession("film").sessionId,f.pm);
    assert.equal(fs.existsSync(file),false);
    assert.ok(f.jobs()[0].waitEvidence.statuses.includes("failed"));
    assert.equal(f.jobs()[0].waitEvidence.conflict,true);
  }
  assert.equal(f.calls().length,1);
});
for(const [fault,workspaceId] of [["foreignTree","unmatched"],["foreignTree",null],["parent",null],["mappedTree","mirror"]])
test("换模与空聊归属 "+fault+" "+(workspaceId||"无编号"),async t=>{
  const f=await setup(t,{fault,reading:{...over,workspaceId}});
  const before=f.get(),bound=f.app.db.getSession("film");
  const change=mode=>f.post("session/switch-model",{hostId:"codex",modelId:"model-a",effort:"high",mode});
  if(fault==="foreignTree"){
    assert.equal((await f.post("work/handoff",{sessionId:f.pm})).code,409);
    const direct=await change("direct");
    await f.start();
    const pm=await change("pm");
    assert.deepEqual([direct.code,pm.code],[409,409]);
    assert.equal(f.calls().length,0);
    assert.deepEqual(f.get(),before);
    assert.deepEqual(f.app.db.getSession("film"),bound);
    assert.ok(!f.jobs().some(j=>j.status==="unknown"));
  }else{
    const r=await change("direct");
    assert.equal(r.code,200,JSON.stringify(r));
    assert.equal(f.calls().length,1);
    const {args}=f.calls()[0];
    assert.equal(args[args.indexOf("--worktree")+1],workspaceId||"original");
    assert.ok(args.includes("--prompt"));
    assert.notEqual(r.sessionId,f.pm);
    assert.equal(f.app.db.getSession("film").sessionId,r.sessionId);
    assert.equal(f.get().orca.sessionId,r.sessionId);
  }
});
test("终态核销 旧台账未标记冲突的失败证据也须冻结",async t=>{
  const f=await setup(t,{gate:true,fault:"uncertain"});
  assert.equal((await f.post("gates/decide",{...f.approval,action:"approve"})).code,502);
  f.app.db.updateLedger(l=>{
    const j=l.jobs[0];
    j.waitEvidence={expected:f.pm,requests:[j.receiptId],targets:[f.pm],statuses:["done","failed"],ok:true,conflict:false};
  });
  await f.start();
  assert.equal((await f.event(f.jobs()[0],"confirmed")).code,409);
  assert.equal(f.jobs()[0].waitEvidence.conflict,true);
  assert.deepEqual(f.get().pendingGate,f.approval);
  assert.equal(fs.existsSync(f.dir+"/reviews/cover-user.json"),false);
  assert.equal(f.calls().length,1);
});
