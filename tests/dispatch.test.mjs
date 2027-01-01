import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openWorkbenchDb } from "../server/db.mjs";
import { createDispatch, pressure, limits } from "../server/dispatch.mjs";
import { createGateSigner } from "../server/gate-signer.mjs";
import { createUsageReader, summarize } from "../server/usage.mjs";

const sid = () => "orca_session_id:" + randomUUID();
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-governance-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t) {
  const root = temp(t);
  const list = [], calls = [], readings = new Map();
  const bridge = {
    async verifyPm() { return true; },
    async sendManager(args) { calls.push(args); const sessionId = sid(); return { ok: true, sessionId, chatId: sessionId.split(":")[1], itemId: calls.length + 100, receiptId: randomUUID() }; },
    async sendMessage(session, text) { calls.push({ session, text }); return { ok: true, receiptId: randomUUID() }; },
    async sendSpecialist(args) { calls.push(args); return { ok: true, sessionId: args.session || sid(), receiptId: randomUUID() }; },
  };
  const f = { calls, readings, bridge };
  const signer = createGateSigner({ repoRoot: process.cwd() });
  f.restart = () => {
    f.db?.close();
    f.db = openWorkbenchDb(root);
    f.control = createDispatch({ managed: true, db: f.db, bridge, signer, usage: id => readings.get(id) || {},
      projects: () => list, changed: () => {} });
  };
  f.restart();
  t.after(() => f.db.close());
  f.project = (slug, orca = {}) => {
    const dir = path.join(root, slug);
    const file = path.join(dir, ".workbench", "state.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const p = { slug, paths: { main: dir }, orca: { mode: "direct", itemId: list.length + 1, sessionId: sid(), hostId: "codex", modelId: "model-a", effort: "low", ...orca } };
    p.put = state => fs.writeFileSync(file, JSON.stringify(state));
    p.get = () => JSON.parse(fs.readFileSync(file));
    p.put({ slug, orca: p.orca, tracks: { main: { majorVersion: "v1", majorStage: "样张", batchId: "A" } } });
    f.db.upsertSession({ slug, ...p.orca, projectPath: dir });
    list.push(p);
    return p;
  };
  f.event = (p, id, action, extra) => {
    const { session:sessionId, receiptId } = f.db.getKv("dispatch_ledger").jobs.find(j => j.id === id);
    return { id, sessionId, receiptId, action, result: "reviews/验收.md", eventId: randomUUID(), ...extra };
  };
  return f;
}

function task(taskId, role = "审核", more = {}) {
  return { taskId, role, stage: "画面", version: "v1", batch: "A", summary: "复查变更镜头", ...more };
}

test("五岗阈值含等号，缺测按轮次和阶段，累计与当前上下文分开", () => {
  assert.deepEqual(Object.values(limits), [[80000,120000,80,3],[120000,180000,100,2],[120000,200000,120,2],[60000,100000,60,3],[80000,120000,60,2]]);
  for (const [role, [warn, max, turns]] of Object.entries(limits)) {
    assert.equal(pressure(role, { input: 1e8, context: warn - 1, rounds: turns - 1 }), "可增量复用");
    assert.equal(pressure(role, { context: warn }), "准备交接");
    assert.equal(pressure(role, { context: max }), "上下文到限");
    assert.equal(pressure(role, { rounds: turns }), "轮次到限");
    assert.equal(pressure(role, {}), "按轮次和阶段");
    assert.equal(pressure(role, {}, true), "批次变更");
  }
  assert.equal(summarize([]).input, null);
  assert.equal(summarize([{ input: 1 }]).zeroPairs, null);
});

test("按精确会话和当前 epoch 只读，重复句柄、重复累计、截断末行与追加", t => {
  const root = temp(t);
  const id = randomUUID(), threadId = randomUUID();
  const suffix = "2027/01/01/rollout-2027-01-01T00-00-00-" + threadId + ".jsonl";
  const file = path.join(root, "sessions", suffix);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(path.join(root, "agent-session-domain.db"));
  db.exec(`CREATE TABLE agent_session_records(session_id, record_json);
    CREATE TABLE journal_chat_state(session_id, epoch);
    CREATE TABLE journal_items(session_id,epoch,ordinal,hidden,root,kind,context_clear,payload_json,lifecycle_state,turn_completed_at)`);
  const link = { handle: { threadId }, codexRolloutSuffix: suffix };
  db.prepare("INSERT INTO agent_session_records VALUES (?,?)").run(id, JSON.stringify({ provider: "codex", providerHandleChain: [link,link] }));
  db.prepare("INSERT INTO journal_chat_state VALUES (?,1)").run(id);
  for (const epoch of [1,2]) db.prepare("INSERT INTO journal_items VALUES (?,?,?,0,1,'turn',0,?,'completed',1)").run(id,epoch,epoch,JSON.stringify({
    body: { text: "不可导出的聊天", contextUsage: { used: { kind: "estimate", usage: { inputTokens: 1700, cacheReadInputTokens: 10000 * epoch, cacheCreationInputTokens: 200, outputTokens: 100 } } } },
  }));
  db.close();
  const row = total_tokens => JSON.stringify({ type: "event_msg", timestamp: "2027-01-01T00:00:00Z", payload: { type: "token_count",
    info: { last_token_usage: { input_tokens: 50000, cached_input_tokens: 0, output_tokens: 10 }, total_token_usage: { total_tokens } } } });
  fs.writeFileSync(file, [row(50010), row(50010),row(100020)].join("\n"));
  const read = createUsageReader({ root, codex: root });
  assert.equal(read(id).context, 12000);
  assert.equal(read(id).calls, 1);
  fs.appendFileSync(file,"\n");
  const r = read(id);
  assert.deepEqual([r.calls,r.input,r.output,r.large,r.zeroPairs],[2,100000,20,2,1]);
  assert.deepEqual(read(id),r);
  assert.ok(!JSON.stringify(r).includes("不可导出"));
  assert.equal(read(randomUUID()).calls,null);
  const gap = JSON.parse(row(150030));
  delete gap.payload.info.last_token_usage;
  fs.appendFileSync(file,JSON.stringify(gap)+"\n"+row(200040)+"\n");
  const partial = read(id);
  assert.deepEqual([partial.rounds,partial.partial,partial.zeroPairs,partial.input],[4,true,1,150000]);
  assert.deepEqual(read(id),partial);
});

test("并发受理按岗位和全局 Carbon 预占，等待释放、排队、重启与恢复复核", async t => {
  const f = fixture(t);
  const ps = ["a","b","c","d"].map(s => f.project(s));
  const batch = await Promise.all(ps.map((p,i) => f.control.specialist(p,task("review"+i))));
  assert.deepEqual(batch.map(j=>j.status),["running","running","running","queued"]);
  assert.equal(f.calls.length,3);
  const wait = f.event(ps[0],batch[0].id,"render");
  f.control.event(ps[0],wait);
  assert.equal(f.control.event(ps[0],wait).duplicate,true);
  f.restart();
  await Promise.all([f.control.drain(),f.control.drain()]);
  assert.equal(f.calls.length,4);
  assert.throws(()=>f.control.event(ps[1],wait),/不存在/);
  const ready = f.event(ps[0],batch[0].id,"ready");
  f.control.event(ps[0],ready);
  const resumed = await f.control.specialist(ps[0],task("resume","审核",{resumeOf:batch[0].id}));
  assert.equal(resumed.status,"queued");
  const first = await f.control.specialist(ps[1],task("plan","规划设计"));
  const second = await f.control.specialist(ps[2],task("style","审美"));
  assert.equal(second.status,"queued");
  f.control.event(ps[1],f.event(ps[1],first.id,"upload"));
  await f.control.drain();
  assert.equal(f.control.overview(ps[2],false).carbon,1);
  assert.equal(f.control.overview(ps[0],false).active.审核,3);
});

test("专员同批复用，轮次、版本、阶段和批次各自触发切新，旧回执不影响新任务", async t => {
  const f = fixture(t), p = f.project("one");
  const j = await f.control.specialist(p,task("first"));
  const done = f.event(p,j.id,"done");
  f.control.event(p,done);
  const next = await f.control.specialist(p,task("increment"));
  assert.equal(f.calls[1].session,done.sessionId);
  assert.equal(f.control.event(p,done).duplicate,true);
  assert.equal(f.control.overview(p,true).active.审核,1);
  f.control.event(p,f.event(p,next.id,"done"));
  f.readings.set(done.sessionId,{rounds:60});
  for (const [i,opts] of [{},{version:"v2"},{version:"v2",stage:"视频"},{version:"v2",stage:"视频",batch:"B"}].entries()) {
    const r = await f.control.specialist(p,task("again"+i,"审核",opts));
    assert.equal(f.calls.at(-1).session,null);
    f.control.event(p,f.event(p,r.id,"done"));
  }
  assert.equal(f.control.overview(p,false).sessions.length,6);
  assert.ok(!JSON.stringify(f.control.overview(p,false)).includes(done.sessionId));
});

test("主控并发重复、在途保护、保留门禁与模型、项目隔离和交接续写", async t => {
  const f = fixture(t), p = f.project("one");
  const old = p.orca.sessionId;
  f.readings.set(old,{context:120000});
  const handoff=path.join(p.paths.main,"HANDOFF.md");
  fs.writeFileSync(handoff,"原文不能覆盖\n");
  const gate={scope:"cover",gateId:"before"};
  p.put({...p.get(),pendingGate:gate,budgets:{video:{limit:20,used:4,reserved:1}}});
  const request={kind:"approve",text:"已核对",body:{eventId:"same",scope:"cover"}};
  await assert.rejects(f.control.manager(p,request),/在途/);
  assert.equal(f.calls.length,0);
  p.put({...p.get(),budgets:{video:{limit:20,used:4,reserved:0}}});
  const results = await Promise.allSettled([f.control.manager(p,request),f.control.manager(p,request)]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  assert.equal(f.calls.length,1);
  assert.deepEqual([f.calls[0].modelId,f.calls[0].effort],["model-a","low"]);
  assert.deepEqual(p.get().pendingGate,gate);
  assert.equal(p.get().orca.previousSessionId,old);
  const md = fs.readFileSync(handoff,"utf8");
  assert.match(md,/原文不能覆盖/);
  assert.match(md,/余额 16/);
  const q=f.project("other",{sessionId:old});
  await assert.rejects(f.control.manager(q,{kind:"message",text:"更新"}),/冲突/);
  assert.equal(f.control.overview(q,false).sessions.length,0);
  assert.equal(fs.existsSync(path.join(q.paths.main,"HANDOFF.md")),false);
  f.restart();
  await assert.rejects(f.control.manager(p,request),/已登记/);
});

test("相同问题二次打回跨重启停机，回执不明不重投，非受管路由拒绝续派", async t => {
  const f=fixture(t), p=f.project("test");
  const reject=eventId=>f.control.manager(p,{kind:"reject",body:{issueId:"S01",eventId},text:"修改"});
  await reject("first");
  f.restart();
  await assert.rejects(reject("second"),/两次/);
  await assert.rejects(f.control.manager(p,{kind:"retry",text:"继续"}),/裁定/);
  assert.equal(f.calls.length,1);
  assert.equal(f.control.overview(p,false).blocked,true);
  const q=f.project("other");
  f.bridge.sendMessage=async()=>({ok:true,receiptId:null});
  assert.equal((await f.control.manager(q,{kind:"message",text:"投递"})).ok,false);
  f.restart();
  await assert.rejects(f.control.manager(q,{kind:"message",text:"再投"}),/未结/);
  q.orca.sessionId=sid();
  await assert.rejects(f.control.specialist(q,task("missing")),/主控路由/);
});

test("隔离 CLI 侧聊路由绑定原发件人，迟到回复只登记一次且不自动放行", async t => {
  const { createOrcaBridge } = await import("../server/orca-bridge.mjs");
  const root = temp(t);
  const receiver = sid();
  const f = fixture(t), p = f.project("film");
  const bin = path.join(root,"stub.cjs"), log = path.join(root,"commands");
  fs.writeFileSync(bin,`#!/usr/bin/env node
const args = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+"\\n");
console.log(JSON.stringify({ok:true,result:args[0]==="status"?{target:{kind:"local"},caller:{live:true,orcaSessionId:${JSON.stringify(p.orca.sessionId)}}}:args[1]==="chats"?{bot:"审核",chats:[{id:${JSON.stringify(receiver.split(":")[1])},home:false,closed:false}]}:args[0]==="bot"?{bots:[{id:"a",name:"审核",agent:"codex"}]}:{message:{id:"msg_1"}}}));`,{mode:0o700});
  const file = path.join(root,"fixture.db"), mail = new DatabaseSync(file);
  t.after(()=>mail.close());
  mail.exec(`CREATE TABLE messages(sequence INTEGER PRIMARY KEY, id, from_handle, to_handle, type, reply_to, created_at);
    CREATE TABLE bot_requests(message_id,to_bot_id);
    INSERT INTO bot_requests VALUES ('msg_1','a')`);
  const insert = mail.prepare("INSERT INTO messages VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP)");
  insert.run(1,"msg_1",p.orca.sessionId,receiver,"handoff",null);
  const bridge = createOrcaBridge({ orcaBin: bin, mailFile: file });
  Object.assign(f.bridge,{sendSpecialist:bridge.sendSpecialist,readReplies:bridge.readReplies});
  const j = await f.control.specialist(p,task("batch"));
  const calls=fs.readFileSync(log,"utf8").trim().split("\n").map(line=>JSON.parse(line));
  const cmd=calls.find(a=>a[0]==="orchestration");
  assert.ok(calls.findIndex(a=>a[0]==="status")<calls.indexOf(cmd));
  assert.equal(cmd[cmd.indexOf("--chat")+1],"new");
  assert.ok(!cmd.includes("--model")&&!cmd.includes("--effort"));
  f.control.event(p,f.event(p,j.id,"done"));
  insert.run(2,"unrelated",sid(),p.orca.sessionId,"status","msg_1");
  insert.run(3,"late",receiver,p.orca.sessionId,"status","msg_1");
  f.restart();
  await f.control.drain();
  await f.control.drain();
  const local=f.control.overview(p,true);
  assert.deepEqual(local.history.filter(h=>h.status==="reply").map(h=>h.replyId),["late"]);
  assert.ok(!JSON.stringify(f.control.overview(p,false)).includes("msg_1"));
  assert.equal(local.active.审核,0);
});

test("主控阶段边界切新，等待与审批不占名额，签批条件写入拒绝覆盖新门禁", async t=>{
  const f=fixture(t), p=f.project("test");
  await f.control.manager(p,{kind:"message",text:"同批更新"});
  const state=p.get();
  state.tracks.main.majorStage="总装";
  state.pendingGate={scope:"new"};
  p.put(state);
  assert.equal(f.control.overview(p,true).active.项目经理,0);
  await assert.rejects(f.control.manager(p,{kind:"retry",text:"继续"}),/审批/);
  const signer=createGateSigner({repoRoot:process.cwd()});
  assert.equal((await signer.patchState(p.paths.main,{pendingGate:null},{gate:{scope:"old"}})).ok,false);
  assert.deepEqual(p.get().pendingGate,{scope:"new"});
  await f.control.manager(p,{kind:"approve",body:{scope:"new"},text:"接续"});
  assert.match(f.calls.at(-1).prompt,/HANDOFF/);
  assert.notEqual(p.get().orca.sessionId,p.orca.sessionId);
});

test("同项目不同问题独立计数，二次打回后必须明确裁定，重复裁定无副作用",async t=>{
  const f=fixture(t), p=f.project("film");
  let last;
  for (const [i,issueId] of ["x","y","x"].entries()) {
    const j=await f.control.specialist(p,task("test"+i));
    f.control.event(p,f.event(p,j.id,"rejected",{issueId}));
    last=j;
  }
  assert.equal(f.control.overview(p,true).blocked,true);
  await assert.rejects(f.control.specialist(p,task("test4")),/裁定/);
  const e=f.event(p,last.id,"resolved",{result:"DECISIONS.md 中已记录裁定"});
  f.control.event(p,e);
  assert.ok(f.control.event(p,e).duplicate);
  assert.equal(f.control.overview(p,true).blocked,false);
  assert.equal(f.control.overview(p,true).strikes,1);
});

test("主控跨项目同时最多三项，等待生成和审批让位，发送中重启不盲发",async t=>{
  const f=fixture(t);
  const ps=["one","two","three","four"].map(slug=>f.project(slug));
  const run=p=>f.control.manager(p,{kind:"message",text:"任务"});
  const results=await Promise.allSettled(ps.map(run));
  assert.equal(results.filter(r=>r.status==="fulfilled").length,3);
  assert.equal(f.calls.length,3);
  const first=f.db.getKv("dispatch_ledger").jobs[0];
  f.control.event(ps[0],f.event(ps[0],first.id,"generation"));
  await run(ps[3]);
  assert.equal(f.control.overview(ps[3],false).active.项目经理,3);
  const second=f.db.getKv("dispatch_ledger").jobs[1];
  f.control.event(ps[1],f.event(ps[1],second.id,"approval"));
  assert.equal(f.control.overview(ps[1],false).active.项目经理,2);
  f.db.updateLedger(l=>{l.jobs[2].status="sending";});
  f.restart();
  await assert.rejects(run(ps[2]),/已登记/);
  await assert.rejects(f.control.manager(ps[2],{kind:"retry",text:"继续"}),/未结/);
  assert.equal(f.calls.length,4);
});

test("主控跨岗位共用唯一 Carbon 高强度名额，审批中消息不能绕过签批",async t=>{
  const f=fixture(t),p=f.project("film"),q=f.project("pm",{modelId:"gemini-4-carbon",hostId:"antigravity",effort:"high"});
  const j=await f.control.specialist(p,task("review","审美"));
  await assert.rejects(f.control.manager(q,{kind:"message",text:"任务"}),/Carbon/);
  f.control.event(p,f.event(p,j.id,"done"));
  q.put({...q.get(),pendingGate:{scope:"cover"}});
  await assert.rejects(f.control.manager(q,{kind:"message",text:"任务"}),/门禁/);
  assert.equal(f.calls.length,1);
});

test("3、7 等待跨批阻断，独立岗位可并行，转交后的旧回执只留痕",async t=>{
  const f=fixture(t),p=f.project("film");
  const first=await f.control.specialist(p,task("A"));
  f.control.event(p,f.event(p,first.id,"render"));
  await assert.rejects(f.control.specialist(p,task("B","审核",{batch:"B"})),/在途/);
  await assert.rejects(f.control.manager(p,{kind:"message",text:"继续"}),/在途/);
  const other=await f.control.specialist(p,task("design","规划设计"));
  f.control.event(p,f.event(p,other.id,"done"));
  f.control.event(p,f.event(p,first.id,"ready"));
  const next=await f.control.specialist(p,task("C","审核",{resumeOf:first.id}));
  f.restart();
  assert.equal(f.db.getKv("dispatch_ledger").jobs[0].status,"transferred");
  f.control.event(p,f.event(p,first.id,"rejected",{issueId:"x"}));
  assert.equal(f.control.overview(p,true).strikes,0);
  const done=f.event(p,next.id,"done");
  f.control.event(p,done);
  f.readings.set(done.sessionId,{state:"running",rounds:60});
  await assert.rejects(f.control.specialist(p,task("D")),/安全停点/);
  f.readings.set(done.sessionId,{state:"completed",rounds:60});
  await f.control.specialist(p,task("D"));
  assert.doesNotMatch(fs.readFileSync(path.join(p.paths.main,"HANDOFF.md"),"utf8"),/未结 审核 · A ·/);
});

test("3、5 在途主控和 working 保护，未知模型跨项目保留 Carbon",async t=>{
  const f=fixture(t),p=f.project("one"),q=f.project("two");
  await f.control.manager(p,{kind:"message",text:"开始"});
  f.control.event(p,f.event(p,f.db.getKv("dispatch_ledger").jobs[0].id,"generation"));
  await assert.rejects(f.control.manager(p,{kind:"retry",text:"继续"}),/在途/);
  q.put({...q.get(),agents:[{role:"审美",status:"working",sessionId:sid()}]});
  assert.equal(f.control.overview(q,true).carbon,1);
  await assert.rejects(f.control.manager(q,{kind:"switch",launch:{prompt:"交接"}}),/在途/);
  const r=f.project("three"),j=await f.control.specialist(r,task("A","执行"));
  assert.equal(j.status,"queued");
  q.put({...q.get(),agents:[]});
  await f.control.drain();
  const evt=f.event(r,j.id,"done");
  f.readings.set(evt.sessionId,{provider:"antigravity",modelId:"default"});
  f.restart();
  assert.equal(f.control.overview(q,true).carbon,1);
  assert.equal((await f.control.specialist(q,task("B","审美"))).status,"queued");
  f.control.event(r,evt);
  await f.control.drain(); await f.control.drain();
  assert.equal(f.calls.length,3);
});

test("4 投递不确定和遗留发送中均冻结，错误目标与回执不得认领",async t=>{
  const f=fixture(t),p=f.project("one"),q=f.project("two");
  let count=0;
  f.bridge.sendMessage=async()=>{count++;return {ok:false,error:"response_unavailable",raw:{ok:false,error:{code:"response_unavailable",data:{requestId:"request-111"}}}}};
  await f.control.manager(p,{kind:"message",text:"继续"});
  f.restart();
  await assert.rejects(f.control.manager(p,{kind:"message",text:"继续"}));
  assert.equal(count,1);
  f.bridge.sendSpecialist=async()=>({ok:false,receiptId:"known-123"});
  await assert.rejects(f.control.specialist(q,task("uncertain")));
  const j=f.db.getKv("dispatch_ledger").jobs.at(-1);
  await assert.rejects(async()=>f.control.event(q,f.event(q,j.id,"confirmed",{sessionId:sid(),receiptId:"other-123"})));
  f.db.updateLedger(l=>{l.jobs.at(-1).status="sending"});
  f.restart();
  await assert.rejects(f.control.specialist(q,task("next","审核",{batch:"B"})),/核销|未结/);
  assert.equal(f.db.getKv("dispatch_ledger").jobs.at(-1).status,"paused");
});

test("8 同项目同会话跨岗冲突，两侧均隔离", async t=>{
  const f=fixture(t),p=f.project("film");
  p.agents=[{role:"执行",sessionId:p.orca.sessionId}];
  p.put({...p.get(),agents:p.agents});
  const o=f.control.overview(p,false);
  assert.ok(o.conflict);
  assert.equal(o.sessions.length,0);
  await assert.rejects(f.control.manager(p,{kind:"message",text:"继续"}),/冲突/);
  await assert.rejects(f.control.specialist(p,task("other")));
  assert.equal(f.calls.length,0);
});

test("9 主控人工重试不入自动队列，同次幂等，新次可再发送",async t=>{
  const f=fixture(t),ps=["a","b","c","d"].map(s=>f.project(s));
  const send=(p,eventId)=>f.control.manager(p,{kind:"retry",text:"继续",body:{eventId}});
  for(const p of ps.slice(0,3))await send(p,"first");
  await assert.rejects(send(ps[3],"blocked"),/满/);
  assert.equal(f.control.overview(ps[3],true).queued,0);
  const j=f.db.getKv("dispatch_ledger").jobs[0];
  f.control.event(ps[0],f.event(ps[0],j.id,"done"));
  f.restart();await f.control.drain();
  await assert.rejects(send(ps[0],"first"),/已登记/);
  await send(ps[0],"second");
  assert.equal(f.calls.length,4);
});

test("396 服务无发件身份时，重启巡检和队列释放不重投",async t=>{
  const f=fixture(t),p=f.project("sender"),other=f.project("other");
  const holder=await f.control.specialist(other,task("working","审美"));
  assert.equal((await f.control.specialist(p,task("waiting","执行"))).status,"queued");
  const deny=async args=>{
    f.calls.push(args);
    return {ok:false,refusal:"no_active_sender_terminal",error:"无有效发件身份"};
  };
  f.bridge.sendSpecialist=deny;
  f.bridge.sendManager=deny;
  await assert.rejects(f.control.specialist(p,task("first")),/发件身份/);
  f.control.event(other,f.event(other,holder.id,"done"));
  f.restart();
  assert.equal(f.control.canInspect(p),false);
  await assert.rejects(f.control.manager(p,{kind:"auto",text:"继续"}),/发件身份/);
  await assert.rejects(f.control.specialist(p,task("next")),/发件身份/);
  await f.control.drain();
  await f.control.drain();
  assert.equal(f.control.overview(p,true).queued,0);
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].role,"审核");
});
