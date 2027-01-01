import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import {isolatedFilm} from "./managed-fixture.mjs";

const over={context:298224,rounds:437,state:"completed"};
const config={mode:"pm",hostId:"codex",modelId:"model-a",effort:"high"};
async function setup(t,options={}){
  const f=await isolatedFilm({managed:false,gate:false,reading:{},...options});
  t.after(()=>f.close());
  f.post=(route,body={})=>f.req(route,{eventId:randomUUID(),...body});
  f.confirm=(j,sessionId,receiptId)=>f.post("work/event",{action:"confirmed",id:j.id,sessionId,receiptId,result:"核对原始回执"});
  return f;
}
test("2 预算待批换模不得唤醒或清等待，外部任务未核实也不得靠批准启动",async t=>{
  const f=await setup(t);
  const s=f.get();
  s.pendingGate={...f.approval,scope:"budget"};
  s.status="waiting_approval";
  f.put(s);
  assert.equal((await f.post("session/switch-model",config)).code,409);
  assert.deepEqual(f.get(),s);
  s.tracks.main.status="waiting_generation";s.budgets.video.reserved=1;f.put(s);
  assert.equal((await f.post("gates/decide",{...s.pendingGate,action:"approve"})).code,409);
  assert.equal(f.calls().length,0);
});
for(const action of ["generation","render","upload"])test("3 磁盘等待、重启、核实后只恢复一次 "+action,async t=>{
  const f=await setup(t);
  assert.ok((await f.post("session/message",{text:"开始"})).ok);
  const s=f.get(),j=f.jobs()[0];
  s.tracks.main.status="waiting_"+action;f.put(s);
  const u=(await f.req("work/usage")).usage;
  assert.equal(u.active.项目经理,0);
  assert.equal(u.operations[0].status,action);
  s.tracks.main.status="running";f.put(s);
  await f.start();
  assert.equal((await f.post("session/retry")).code,409);
  assert.ok((await f.post("work/event",{id:j.id,sessionId:j.session,receiptId:j.receiptId,action:"ready",result:"已核实产物"})).ok);
  const intent={eventId:randomUUID(),resumeOf:j.id};
  assert.ok((await f.post("session/retry",intent)).ok);
  await f.start();
  assert.equal((await f.post("session/retry",{resumeOf:j.id})).code,409);
  assert.equal(f.jobs()[0].status,"transferred");
  assert.equal(f.calls().length,2);
});
test("4 普通消息只认本次请求，关闭模式重启核实不再发送",async t=>{
  const f=await setup(t,{legacy:true,fault:"uncertain"});
  assert.equal((await f.post("session/message",{text:"继续"})).code,502);
  const j=f.jobs()[0];await f.start();
  assert.equal((await f.post("session/retry")).code,409);
  assert.equal((await f.confirm(j,f.pm,randomUUID())).code,409);
  assert.ok((await f.confirm(j,f.pm,f.calls()[0].requestId)).ok);
  assert.equal(f.calls().length,1);
});
for(const phase of [false,true])test("② d8c8480 无事项旧库，关闭模式人工空聊交接 "+(phase?"低占用跨阶段":"双限"),async t=>{
  const f=await setup(t,{legacy:true,reading:phase?{context:50000,rounds:5}:over});
  assert.equal(f.app.db.getSession("film").itemId,null);
  assert.equal(f.app.db.getKv("recovery_settings").autoRetryBusy,true);
  assert.equal((await (await fetch(f.base+"/api/bootstrap")).json()).recoverySettings.autoRetryBusy,false);
  const s=f.get();
  if(phase){
    assert.ok((await f.post("session/message",{text:"上阶段"})).ok);
    f.readings.set(f.pm,{context:50000,state:"completed",ended:Date.now()+1});
    s.tracks.main.majorStage="总装";f.put(s);
  }
  await f.start();
  assert.equal((await f.post("session/message",{text:"继续"})).code,409);
  s.pendingGate=f.approval;s.status="waiting_approval";f.put(s);
  const handoff=await f.post("work/handoff",{sessionId:f.pm});
  assert.equal(handoff.code,200,JSON.stringify(handoff));
  assert.ok(!f.calls().at(-1).args.includes("--prompt"));
  const target=f.get().orca.sessionId;
  assert.notEqual(target,f.pm);assert.deepEqual(f.get().pendingGate,s.pendingGate);
  assert.equal(f.get().status,"waiting_approval");assert.deepEqual(f.get().budgets,s.budgets);
  await f.start();
  assert.equal(f.app.db.getSession("film").sessionId,target);
  assert.ok((await f.post("gates/decide",{...f.approval,action:"approve"})).ok);
  assert.ok((await f.post("session/message",{text:"同批增量"})).ok);
  assert.ok((await f.post("session/retry")).ok);
  assert.ok(f.calls().slice(-3).every(c=>c.args[2]===target));
});
for (const kind of ["switch","launch"])test("4、② 无事项普通聊天中断后原单核销 "+kind,async t=>{
  const f=await setup(t,{legacy:true,fault:"lostLaunch",reading:over});
  const route=kind==="launch"?"../launch":"session/switch-model";
  const payload={...config,slug:"fresh",brief:"测试项目",skill:"scenic-history-video"};
  assert.equal((await f.post(route,payload)).code,502);
  const j=f.jobs()[0],target=fs.readFileSync(f.tmp+"/target","utf8"),ref=f.calls()[0].requestId;
  await f.start();
  assert.equal((await f.post(route,payload)).code,409);
  const confirm=receiptId=>kind==="launch"?f.post("../launch/confirm",{id:j.id,sessionId:target,receiptId,result:"已核实"}):f.confirm(j,target,receiptId);
  assert.equal((await confirm(randomUUID())).code,409);
  const res=await confirm(ref);
  assert.equal(res.code,200,JSON.stringify(res));
  await f.start();
  const slug=kind==="launch"?"fresh":"film";
  assert.equal(f.app.db.getSession(slug).sessionId,target);
  assert.equal(JSON.parse(fs.readFileSync(f.dir+"/../"+slug+"/.workbench/state.json")).orca.sessionId,target);
  assert.equal(f.calls().length,1);
});

const direct={mode:"direct",hostId:"antigravity",modelId:"gemini-4-neon",effort:"medium"};
for(const kind of ["handoff","switch","launch"])test("396 普通无事项结构化启动 "+kind,async t=>{
  const f=await setup(t,{legacy:true,reading:over,gate:kind==="handoff",fault:"structured"});
  const route=kind==="handoff"?"work/handoff":kind==="switch"?"session/switch-model":"../launch";
  const body=kind==="handoff"?{sessionId:f.pm}:{...direct,slug:"fresh",brief:"隔离测试",skill:"scenic-history-video"};
  const res=await f.post(route,body);
  assert.equal(res.code,200,JSON.stringify(res));
  const slug=kind==="launch"?"fresh":"film";
  const target=fs.readFileSync(f.tmp+"/target","utf8");
  await f.start();
  assert.notEqual(target,f.pm);
  assert.equal(f.app.db.getSession(slug).sessionId,target);
  assert.equal(f.app.db.getSession(slug).itemId,null);
  assert.equal(JSON.parse(fs.readFileSync(f.dir+"/../"+slug+"/.workbench/state.json")).orca.sessionId,target);
  assert.equal(f.calls().length,1);
  assert.equal(f.calls()[0].args.includes("--prompt"),kind!=="handoff");
  assert.ok(!f.jobs()[0].receiptId);
  if(kind!=="handoff")return;
  assert.deepEqual(f.get().pendingGate,f.approval);
  const decision={...f.approval,action:"approve",eventId:randomUUID()};
  assert.equal((await f.post("gates/decide",decision)).code,200);
  await f.start();
  assert.notEqual((await f.post("gates/decide",decision)).code,200);
  assert.deepEqual(f.calls().map(c=>c.args[1]),["launch","send"]);
  const sent=f.calls()[1];
  assert.equal(sent.args[2],target);
  assert.equal(JSON.parse(fs.readFileSync(f.dir+"/reviews/cover-user.json")).reference,sent.requestId);
  assert.equal(f.jobs()[1].status,"running");
  assert.deepEqual(f.jobs()[1].sendEvidence.deliveries,["admitted_submitted"]);
});

for(const fault of ["structuredQueue","structuredWrong","structuredRequest"])test("396 入队与矛盾证据 "+fault,async t=>{
  const f=await setup(t,{legacy:true,gate:true,fault});
  assert.equal((await f.post("gates/decide",{...f.approval,action:"approve"})).code,502);
  const [j]=f.jobs(),ref=f.calls()[0].requestId;
  f.waitResult({status:"pending",outcome:null});
  await f.start();
  assert.equal((await f.confirm(j,f.pm,ref)).code,409);
  assert.deepEqual(f.get().pendingGate,f.approval);
  f.waitResult({});
  await f.start();
  const queued=fault==="structuredQueue";
  assert.equal((await f.confirm(j,f.pm,ref)).code,queued?200:409);
  assert.equal((await f.confirm(j,f.pm,ref)).code,409);
  assert.equal(fs.existsSync(f.dir+"/reviews/cover-user.json"),queued);
  assert.equal(f.calls().length,1);
});

for(const fault of ["Handle","Item","Selector","Root","Model","Show","Home","Bot","Terminal","Occupied","Old","NoPrompt"])
test("396 结构化启动不足以证明普通聊天 "+fault,async t=>{
  const f=await setup(t,{legacy:true,reading:over,fault:"structured"+fault});
  const res=fault==="NoPrompt"?await f.post("session/switch-model",direct):await f.post("work/handoff",{sessionId:f.pm});
  assert.equal(res.code,502);
  const target=fs.readFileSync(f.tmp+"/target","utf8");
  // 已经出现明确异根证据时，后一次同号查询变为正常也不能覆盖原冲突。
  if(fault==="Root")f.domain.exec("UPDATE agent_session_records SET record_json=json_set(record_json,'$.location.workspaceId','original')");
  await f.start();
  assert.equal((await f.confirm(f.jobs()[0],target)).code,409);
  assert.equal((await f.post("session/message",{text:"不可投递"})).code,409);
  assert.equal(f.get().orca.sessionId,f.pm);
  assert.equal(f.app.db.getSession("film").sessionId,f.pm);
  assert.deepEqual(f.calls().map(c=>c.args[1]),["launch"]);
});

test("396 空聊归属记录延迟，只核对同一候选，重启后不重建",async t=>{
  const f=await setup(t,{legacy:true,reading:over,fault:"structuredMissing"});
  assert.equal((await f.post("work/handoff",{sessionId:f.pm})).code,502);
  const [j]=f.jobs();
  assert.equal((await f.confirm(j,j.candidate)).code,409);
  const record={provider:direct.hostId,options:{model:direct.modelId,effort:direct.effort},
    location:{executionHostId:"local",workspaceId:"original"}};
  f.domain.prepare("INSERT INTO agent_session_records VALUES (?,?)").run(j.candidate.split(":")[1],JSON.stringify(record));
  await f.start();
  assert.equal((await f.confirm(j,f.pm)).code,409);
  assert.equal((await f.confirm(j,j.candidate)).code,200);
  assert.equal((await f.confirm(j,j.candidate)).code,409);
  assert.equal(f.get().orca.sessionId,j.candidate);
  assert.equal(f.calls().length,1);
});

const newFilm={...direct,slug:"fresh",brief:"立项隔离标记-WB396",skill:"scenic-history-video"};
for(const scenario of ["同名异根","归档","远端","缺宿主","重复编号","多父级","无登记","缺归档状态","缺编号","映射失效","映射冲突","路径逃逸"])
test("新片直跑启动前拒绝"+scenario,async t=>{
  const f=await setup(t,{legacy:true,fault:"structured"});
  const root=f.tmp+"/travel";
  const foreign=f.tmp+"/foreign/travel";
  fs.mkdirSync(foreign,{recursive:true});
  const parent={worktreeId:"original",hostId:"local",isArchived:false,path:root};
  const mirror={...parent,path:foreign,worktreeId:"mirror"};
  const trees={
    同名异根:[mirror],归档:[{...parent,isArchived:true}],远端:[{...parent,hostId:"remote"}],缺宿主:[{...parent,hostId:undefined}],
    重复编号:[parent,{...mirror,worktreeId:"original"}],多父级:[parent,{...parent,path:root+"/projects",worktreeId:"child"}],
    无登记:[],缺归档状态:[{...parent,isArchived:undefined}],缺编号:[{...parent,worktreeId:undefined}],
    映射失效:[parent],映射冲突:[mirror],路径逃逸:[parent],
  };
  if(scenario.startsWith("映射")){
    const entries=[{path:root,kind:"travel",worktreeId:"mirror"}];
    if(scenario==="映射冲突")entries.push({path:foreign,kind:"video",worktreeId:"mirror"});
    process.env.WORKBENCH_DEFAULT_ROOTS=JSON.stringify(entries);
    await f.start();
  }
  if(scenario==="路径逃逸")fs.symlinkSync(foreign,root+"/projects/fresh");
  f.trees(trees[scenario]);
  const body={...newFilm,eventId:randomUUID(),worktreeId:"mirror",verifiedWorktree:"mirror"};
  const res=await f.post("../launch",body);
  const launches=f.calls().filter(c=>c.args[1]==="launch");
  console.log(scenario,res.code,"启动",launches.length,"包含立项标记",launches.some(c=>c.args.some(a=>a.includes(newFilm.brief))),"任务",f.jobs().map(j=>j.status));
  assert.equal(launches.length,0);
  assert.equal(res.code,409);
  if(scenario!=="路径逃逸")assert.match(res.error,/工作区/);
  assert.ok(!f.app.db.getSession("fresh"));
  assert.deepEqual(f.jobs(),[]);
  assert.ok(!JSON.stringify(f.jobs()).includes(newFilm.brief));
  assert.equal(fs.existsSync(foreign+"/.workbench"),false);
  if(scenario==="路径逃逸")return;
  assert.equal(fs.existsSync(root+"/projects/fresh"),false);
  if(scenario==="同名异根"){
    f.trees([parent]);
    assert.equal((await f.post("../launch",body)).code,200);
    assert.equal(f.calls().length,1);
  }
});

for(const mapped of [false,true])test("新片直跑可信"+(mapped?"跨盘":"父目录")+"重启续发",async t=>{
  const f=await setup(t,{legacy:true,fault:"structured"});
  const root=f.tmp+"/travel",worktreeId=mapped?"mirror":"original";
  const path=mapped?f.tmp+"/coding/other":root;
  fs.mkdirSync(path,{recursive:true});
  if(mapped)process.env.WORKBENCH_DEFAULT_ROOTS=JSON.stringify([{path:root,kind:"travel",external:true,worktreeId}]);
  f.trees([{worktreeId,hostId:"local",isArchived:false,path}]);
  await f.start();
  const r=await f.post("../launch",newFilm);
  console.log(worktreeId,r.code,"启动",f.calls().length);
  assert.equal(r.code,200,JSON.stringify(r));
  assert.equal(f.calls().length,1);
  const {args}=f.calls()[0];
  assert.equal(args[args.indexOf("--worktree")+1],worktreeId);
  assert.ok(args[args.indexOf("--prompt")+1].includes(root+"/projects/fresh"));
  await f.start();
  assert.equal(f.app.db.getSession("fresh").sessionId,r.sessionId);
  assert.equal(JSON.parse(fs.readFileSync(root+"/projects/fresh/.workbench/state.json")).orca.sessionId,r.sessionId);
  assert.equal((await f.post("../launch",newFilm)).code,409);
  assert.equal((await f.post("../fresh/session/message",{text:"核对新片"})).code,200);
  assert.deepEqual(f.calls().map(c=>c.args[1]),["launch","send"]);
  assert.equal(f.calls()[1].args[2],r.sessionId);
});

test("新片直跑启动后回包与预检不符，保留唯一候选且不自动重建",async t=>{
  const f=await setup(t,{legacy:true,fault:"structuredSelector"});
  assert.equal((await f.post("../launch",newFilm)).code,502);
  assert.equal(f.jobs()[0].status,"unknown");
  await f.start();
  assert.equal((await f.post("../launch",newFilm)).code,409);
  assert.equal(f.calls().length,1);
  assert.ok(!f.app.db.getSession("fresh"));
  assert.ok(!fs.existsSync(f.tmp+"/travel/projects/fresh"));
});
