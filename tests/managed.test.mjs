import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { isolatedFilm } from "./managed-fixture.mjs";

async function setup(t,options) {
  const f=await isolatedFilm(options);
  t.after(()=>f.close());
  return f;
}
const request=f=>({...f.approval,action:"approve",eventId:randomUUID()});
const task={taskId:"T1",role:"审核",stage:"核对",version:"v1",batch:"A",summary:"增量核对"};

for(const reading of [{context:120000},{rounds:80}])test("1 到限审批只投递一次，台账和签批使用同一消息号 "+JSON.stringify(reading),async t=>{
  const f=await setup(t,{reading});
  const decision=request(f);
  const responses=await Promise.all([f.req("gates/decide",decision),f.req("gates/decide",decision)]);
  assert.equal(responses.filter(r=>r.ok).length,1,JSON.stringify(responses));
  const receipt=responses.find(r=>r.ok).receipt;
  assert.equal(f.calls().length,1);
  const ref=f.calls()[0].requestId;
  assert.equal(receipt.ref,ref);
  assert.equal(f.jobs()[0].receiptId,ref);
  assert.equal(JSON.parse(fs.readFileSync(f.dir+"/reviews/cover-user.json")).reference,ref);
  assert.equal(f.get().pendingGate,null);
  assert.equal(f.get().orca.itemId,102);
  assert.equal(f.get().orca.sessionId,f.app.db.getSession("film").sessionId);
  assert.notEqual(f.get().orca.sessionId,f.pm);
  assert.equal(f.get().budgets.video.used,2);
  await f.start();
  assert.equal((await f.req("gates/decide",decision)).ok,false);
  assert.equal(f.calls().length,1);
});

test("1、4 缺回执冻结并按原投递核销，不再发件",async t=>{
  const f=await setup(t,{fault:"missing"});
  assert.equal((await f.req("gates/decide",request(f))).ok,false);
  const j=f.jobs()[0];
  assert.equal(j.status,"unknown");
  assert.equal(f.get().orca.sessionId,f.pm);
  assert.deepEqual(f.get().pendingGate,f.approval);
  await f.start();
  assert.equal((await f.req("gates/decide",request(f))).ok,false);
  const body={id:j.id,eventId:randomUUID(),action:"confirmed",sessionId:j.candidate,result:"已核对原单"};
  assert.equal((await f.req("work/event",{...body,receiptId:"another-request"})).ok,false);
  assert.equal((await f.req("work/event",{...body,action:"not_sent"})).ok,false);
  await f.start(false);
  const res=await f.req("work/event",{...body,receiptId:f.calls()[0].requestId});
  assert.equal(res.ok,true,JSON.stringify(res));
  assert.equal(f.calls().length,1);
  assert.equal(f.get().pendingGate,null);
  assert.equal(f.get().orca.sessionId,j.candidate);
});

test("2 错误动作、签名、版本、批次及审批等待零投递",async t=>{
  const f=await setup(t,{reading:{}});
  const prev=f.get();
  for(const patch of [{action:"resume_handoff"},{action:"select_option"},{signature:null},{signature:"b".repeat(64)},{version:"old"},{reviewId:"old"},{gateId:null}]){
    assert.equal((await f.req("gates/decide",{...request(f),...patch})).ok,false);
  }
  assert.deepEqual(f.get(),prev);
  prev.pendingGate=null;
  prev.tracks.main.status="waiting_approval";
  f.put(prev);
  for(const path of ["session/message","message","session/retry"]) assert.equal((await f.req(path,{text:"继续"})).ok,false);
  assert.equal(f.calls().length,0);
});

test("6 默认关闭未验证的自动派发、接力和恢复，仍提供读数",async t=>{
  const f=await setup(t,{managed:false});
  assert.equal((await f.req("work/usage")).usage.managed,false);
  assert.equal((await f.req("gates/decide",request(f))).ok,false);
  assert.equal((await f.req("work/dispatch",task)).ok,false);
  const boot=await (await fetch(f.base+"/api/bootstrap")).json();
  assert.equal(boot.recoverySettings.autoRetryBusy,false);
  assert.equal(f.calls().length,0);
});

for(const fault of ["home","foreign","wrongHost","item","targetHome","duplicateItem"])test("6 拒绝未核实归属 "+fault,async t=>{
  const f=await setup(t,{fault});
  assert.equal((await f.req("gates/decide",request(f))).ok,false);
  assert.equal(f.calls().length,["home","foreign","wrongHost"].includes(fault)?0:1);
  assert.deepEqual(f.get().pendingGate,f.approval);
  assert.equal(f.get().orca.sessionId,f.pm);
  assert.ok(!fs.existsSync(f.dir+"/reviews/cover-user.json"));
});

test("9 新一批同意见打回停机，重复事件只计一次",async t=>{
  const f=await setup(t,{reading:{}});
  const first={...request(f),action:"reject",issueId:"S1",note:"调整字幕"};
  assert.equal((await f.req("gates/decide",first)).ok,true);
  f.put({...f.get(),pendingGate:{...f.approval,reviewId:"review2"}});
  assert.equal((await f.req("gates/decide",first)).ok,false);
  assert.equal((await f.req("gates/decide",{...first,eventId:randomUUID(),reviewId:"review2"})).ok,false);
  assert.equal((await f.req("work/usage")).usage.blocked,true);
  assert.equal(f.calls().length,1);
});

test("3、4 专员断连后跨批不重发，核销必须匹配原岗位、消息与双向路由",async t=>{
  const f=await setup(t,{gate:false,fault:"uncertain"});
  assert.equal((await f.req("work/dispatch",task)).ok,false);
  const job=f.jobs()[0];
  assert.equal(job.status,"unknown");
  const row=f.mail.prepare("SELECT * FROM messages").get();
  assert.equal(job.receiptId,row.id);
  await f.start();
  assert.equal((await f.req("work/dispatch",{...task,taskId:"T2",batch:"B"})).ok,false);
  const body={id:job.id,action:"confirmed",receiptId:row.id,sessionId:row.to_handle,eventId:randomUUID(),result:"核实原投递"};
  assert.equal((await f.req("work/event",{...body,sessionId:f.pm})).ok,false);
  f.mail.prepare("UPDATE messages SET from_handle=?").run("other");
  assert.equal((await f.req("work/event",body)).ok,false);
  f.mail.prepare("UPDATE messages SET from_handle=?").run(f.pm);
  assert.equal((await f.req("work/event",body)).ok,true);
  assert.equal((await f.req("work/event",{...body,action:"done",eventId:randomUUID(),receiptId:"another-id"})).ok,false);
  assert.equal(f.jobs()[0].status,"running");
  assert.equal(f.calls().length,1);
});

test("1、7 到限打回与换绑同时落盘，只留一份返修记录",async t=>{
  const f=await setup(t,{});
  const res=await f.req("gates/decide",{...request(f),action:"reject",issueId:"a",note:"修改构图"});
  assert.equal(res.ok,true,JSON.stringify(res));
  assert.equal(f.get().pendingGate,null);
  assert.equal(f.get().lastRejectedGate.note,"修改构图");
  assert.equal(f.get().orca.sessionId,f.app.db.getSession("film").sessionId);
  assert.equal((await f.req("work/usage")).usage.strikes,1);
  assert.equal(f.calls().length,1);
});

test("7、9 审批放行后旧等待单自动转交，独立新意图仍可手动继续",async t=>{
  const f=await setup(t,{gate:false,reading:{},managed:false});
  const send=()=>f.req("session/retry",{eventId:randomUUID(),prompt:"继续"});
  assert.equal((await send()).ok,true);
  f.put({...f.get(),pendingGate:f.approval});
  assert.equal((await f.req("gates/decide",request(f))).ok,true);
  assert.equal(f.jobs()[0].status,"transferred");
  assert.equal((await send()).ok,true);
  assert.equal(f.calls().length,3);
});

test("4 进程非正常结束即使输出成功包也冻结，重启不重发",async t=>{
  const f=await setup(t,{fault:"interrupted",gate:false,reading:{}});
  assert.equal((await f.req("session/message",{text:"继续",eventId:randomUUID()})).ok,false);
  assert.equal(f.jobs()[0].status,"unknown");
  assert.equal(f.jobs()[0].receiptId,f.calls()[0].requestId);
  await f.start();
  assert.equal((await f.req("session/retry",{eventId:randomUUID()})).ok,false);
  assert.equal(f.calls().length,1);
});

for(const manager of [true,false])test("396 缺少发件身份时禁止自动重试 "+(manager?"主控":"审核"),async t=>{
  const f=await setup(t,{gate:manager,fault:"noSender"});
  const route=manager?"gates/decide":"work/dispatch",body=manager?request(f):task;
  assert.equal((await f.req(route,body)).ok,false);
  await f.start();
  assert.equal((await f.req(route,body)).ok,false);
  assert.equal(f.calls().length,1);
  assert.equal(f.mail.prepare("SELECT count(*) n FROM messages").get().n,0);
  const [job]=f.jobs();
  assert.ok(!job.receiptId);
  assert.match(job.reason,/no_active_sender_terminal/);
  assert.equal((await f.req("work/usage")).usage.queued,0);
  assert.equal(f.get().orca.sessionId,f.pm);
  if(manager)assert.deepEqual(f.get().pendingGate,f.approval);
});
