import fs from "node:fs";
import assert from "node:assert/strict";
import { isolatedFilm } from "./managed-fixture.mjs";

const out=process.env.WORKBENCH_QA_DIR;
assert.ok(out && process.env.HOME===out+"/home" && process.env.TMPDIR===out+"/tmp/" && process.env.WORKBENCH_TEST_LOCK_DIR===out+"/locks");
const {chromium}=await import(process.env.WORKBENCH_PLAYWRIGHT);
const browser=await chromium.launch({channel:"chrome",headless:true,args:["--disable-background-networking"]});
const reading={context:82000,rounds:25,calls:25,output:2248,input:52680,cache:240000,large:1,zeroPairs:0,
  source:"Codex token_count",partial:true,usageAt:new Date().toISOString(),contextAt:new Date().toISOString()};
let f,page;
const errors=[];
async function open(width=1440){
  page=await browser.newPage({viewport:{width,height:width===390?844:900},isMobile:width===390});
  await page.route("**/*",r=>r.request().url().startsWith(f.base+"/")?r.continue():r.abort());
  page.setDefaultTimeout(30000);
  page.on("pageerror",err=>errors.push(err.message));
  await page.goto(f.base);
  await page.locator("#wbUsage").waitFor({state:"attached"});
}
async function details(k){
  const d=page.locator('#wbUsage details[data-usage-key="'+k+'"]');
  await d.waitFor({state:"attached"});
  if(!(await d.evaluate(e=>e.open))) await d.locator("summary").click();
  return d;
}
async function submit(selector,route){
  const [response]=await Promise.all([page.waitForResponse(r=>r.url().endsWith("/"+route)&&r.request().method()==="POST"),selector.click()]);
  const result=await response.json();
  console.log(route,response.status(),result.status || result.error || "成功");
  assert.equal(response.status(),200,JSON.stringify(result));
  assert.ok(result.ok,JSON.stringify(result));
  return result;
}
async function blocked(button,route,status,reason){
  const [res]=await Promise.all([page.waitForResponse(r=>r.url().endsWith("/"+route)&&r.request().method()==="POST"),button.click()]);
  const result=await res.json();
  assert.equal(res.status(),status,JSON.stringify(result));
  assert.equal(result.ok,false);
  assert.match(result.error,reason);
  console.log(route,status,result.error);
}
async function switchButton(){
  for(const id of ["orcaMsgDetails","msgSwitchDetails"]){
    const d=page.locator("#"+id);
    if(!await d.evaluate(e=>e.open)) await d.locator(":scope > summary").click();
  }
  return page.locator("#msgSwitchSubmit");
}
async function dispatch(taskId,job){
  const form=(await details(job?.id||"dispatch")).locator('form[data-work="dispatch"]');
  await form.locator("select").selectOption({label:"审核"});
  for(const [name,value] of Object.entries({taskId,version:"v1",stage:"核对",batch:"A",summary:"仅复核本批样张"}))
    await form.locator("[name="+name+"]").fill(value);
  await submit(form.locator("button"),"work/dispatch");
  return f.jobs().find(j=>j.taskId===taskId);
}
async function record(job,action){
  const d=await details(job.id);
  const form=d.locator('form[data-work="event"]');
  await form.locator("select").selectOption(action);
  await form.locator("[name=result]").fill("已核对本地回执和样张");
  await submit(form.locator("button"),"work/event");
}
async function shot(width){
  await details("项目经理");
  const panel=page.locator("#wbUsage");
  await panel.evaluate(e=>e.scrollIntoView({block:"start"}));
  const sizes=await panel.evaluate(e=>[innerWidth,document.documentElement.scrollWidth,e.clientWidth,e.scrollWidth,parseFloat(getComputedStyle(e.querySelector("p")).fontSize)]);
  console.log("宽度与字号",sizes);
  assert.equal(sizes[0],sizes[1]);assert.equal(sizes[2],sizes[3]);assert.ok(sizes[4]>=15);
  assert.match(await panel.innerText(),/准备交接/);
  assert.match(await panel.innerText(),/至少/);
  await page.screenshot({path:out+"/"+width+".png"});
}
try{
  f=await isolatedFilm({gate:false,reading});
  await open();
  await shot(1440);
  const a=await dispatch("T1");
  const reply=(j,id)=>f.mail.prepare("INSERT INTO messages(id,from_handle,to_handle,type,reply_to,created_at) VALUES (?,?,?,'status',?,CURRENT_TIMESTAMP)").run(id,j.session,j.to,j.receiptId);
  reply(a,"ack-1");
  await record(a,"render");
  assert.equal(f.jobs()[0].status,"render");
  assert.ok(f.jobs()[0].history.some(h=>h.replyId==="ack-1"));
  await record(a,"ready");
  const b=await dispatch("T2",a);
  assert.equal(a.session,b.session);
  assert.equal(f.jobs()[0].status,"transferred");
  reply(a,"late-1");
  await record(b,"done");
  assert.ok(f.jobs()[0].history.some(h=>h.replyId==="late-1"));
  await page.close();
  f.readings.set(a.session,{rounds:60});
  await f.start();
  await open(390);
  await shot(390);
  const c=await dispatch("T3");
  assert.notEqual(c.session,b.session);
  assert.deepEqual(f.calls().map(r=>r.args[r.args.indexOf("--chat")+1]),["new",a.session.split(":")[1],"new"]);
  assert.ok(f.calls().every(r=>r.args[r.args.indexOf("--subject")+1].startsWith("[山川与古塔]")));
  assert.doesNotMatch(fs.readFileSync(f.dir+"/HANDOFF.md","utf8"),/未结 .*T1/);
  await record(c,"done");
  await page.close();
  f.readings.set(f.pm,{context:120000});
  f.put({...f.get(),pendingGate:f.approval});
  await f.start();
  await open();
  await submit(page.locator("#gateApproveBtn"),"gates/decide");
  assert.equal(f.calls().length,4);
  assert.equal(JSON.parse(fs.readFileSync(f.dir+"/reviews/cover-user.json")).reference,f.calls()[3].requestId);
  assert.equal(f.get().pendingGate,null);
  assert.notEqual(f.get().orca.sessionId,f.pm);
  await page.close();
  await f.close();
  f=await isolatedFilm({managed:false,reading});
  await open();
  assert.match(await page.locator("#wbUsage").innerText(),/自动派发与恢复已关闭/);
  assert.equal(await page.locator('form[data-work="dispatch"]').count(),0);
  assert.equal(f.calls().length,0);
  await page.close();
  await f.close();
  f=await isolatedFilm({fault:"missing"});
  await open();
  const response=page.waitForResponse(r=>r.url().endsWith("/gates/decide"));
  await page.locator("#gateApproveBtn").click();
  assert.equal((await response).status(),502);
  await page.close();
  await f.start(false);
  await open(390);
  const form=(await details(f.jobs()[0].id)).locator('form[data-work="event"]');
  assert.equal(await form.locator('[value=not_sent]').count(),0);
  await form.locator("select").selectOption("confirmed");
  await form.locator("[name=receiptId]").fill(f.calls()[0].requestId);
  await form.locator("[name=result]").fill("在专用项目中核对原消息");
  await form.evaluate(e=>e.scrollIntoView({block:"center"}));
  await page.screenshot({path:out+"/confirm.png"});
  await submit(form.locator("button"),"work/event");
  assert.equal(f.calls().length,1);
  assert.equal(f.get().pendingGate,null);
  await page.close();
  await f.close();
  f=await isolatedFilm({managed:false,legacy:true,fault:"uncertain",gate:true,reading:{}});
  await open();
  await blocked(page.locator("#gateApproveBtn"),"gates/decide",502,/核对/);
  await page.close();
  f.waitResult({receipt:{status:"failed"}});
  for(const width of [390,1440]){
    await f.start();
    await open(width);
    const job=f.jobs()[0];
    const check=(await details(job.id)).locator('form[data-work="event"]');
    assert.equal(await check.locator("[name=sessionId]").inputValue(),f.pm);
    assert.equal(await check.locator("[name=receiptId]").inputValue(),job.receiptId);
    await check.locator("select").selectOption("confirmed");
    await check.locator("[name=result]").fill("按原单核对结果");
    await blocked(check.locator("button"),"work/event",409,/冻结/);
    if(width===390){
      await page.locator("#wbToast").filter({hasText:"冻结"}).waitFor();
      await page.screenshot({path:out+"/frozen.png"});
    }
    await page.close();
    f.waitResult({});
  }
  assert.deepEqual(f.get().pendingGate,f.approval);
  assert.equal(fs.existsSync(f.dir+"/reviews/cover-user.json"),false);
  assert.equal(f.calls().length,1);
  await f.close();
  f=await isolatedFilm({managed:false,legacy:true,gate:false,fault:"foreignTree",
    reading:{context:298224,rounds:437,state:"completed",workspaceId:"unmatched"}});
  await open();
  await blocked(page.locator('form[data-work="handoff"] button'),"work/handoff",409,/工作区/);
  await blocked(await switchButton(),"session/switch-model",409,/工作区/);
  await page.locator("#wbToast").filter({hasText:"切换接力失败"}).waitFor();
  await page.screenshot({path:out+"/foreign.png"});
  assert.equal(f.calls().length,0);
  assert.equal(f.get().orca.sessionId,f.pm);
  assert.equal(f.app.db.getSession("film").sessionId,f.pm);
  await page.close();
  await f.close();
  f=await isolatedFilm({managed:false,legacy:true,fault:"mappedTree",reading:{context:298224,rounds:437,state:"completed",workspaceId:"mirror",provider:"antigravity"}});
  const legacy=f.get();
  Object.assign(legacy.orca,{hostId:"antigravity",modelId:"gemini-4-neon"});
  f.app.db.upsertSession({...legacy.orca,slug:"film",projectPath:f.dir});
  f.put(legacy);
  f.put({...f.get(),status:"waiting_approval",pendingGate:{...f.approval,scope:"budget",title:"预算待审批"}});
  await f.start();
  await open();
  await page.locator("#orcaMsgDetails > summary").click();
  await page.locator("#msgSwitchDetails > summary").click();
  assert.equal(await page.locator("#msgSwitchSubmit").count(),0);
  assert.match(await page.locator("#msgSwitchDetails").innerText(),/等待审批/);
  assert.equal(f.calls().length,0);
  await page.locator("#msgSwitchDetails").evaluate(e=>e.scrollIntoView({block:"center"}));
  await page.screenshot({path:out+"/switch.png"});
  await submit(page.locator('form[data-work="handoff"] button'),"work/handoff");
  assert.equal(f.get().status,"waiting_approval");
  assert.ok(!f.calls()[0].args.includes("--prompt"));
  await page.close();
  await f.start();
  await open(390);
  await submit(page.locator("#gateApproveBtn"),"gates/decide");
  assert.equal(f.calls()[1].args[2],f.get().orca.sessionId);
  await page.close();
  const target=f.get().orca.sessionId;
  const args=f.calls()[0].args;
  for(const [key,value] of [["--worktree","mirror"],["--agent","antigravity"],["--model","gemini-4-neon"],["--effort","high"]])
    assert.equal(args[args.indexOf(key)+1],value);
  assert.ok(f.calls()[1].args[3].includes("HANDOFF.md"));
  assert.equal(JSON.parse(fs.readFileSync(f.dir+"/reviews/budget-user.json")).reference,f.calls()[1].requestId);
  await f.start();
  await open(390);
  const messages=page.locator("#orcaMsgDetails");
  if(!await messages.evaluate(e=>e.open)) await messages.locator(":scope > summary").click();
  await page.locator("#directMsgInput").fill("交接后增量核对");
  await submit(page.locator("#sendDirectMsgBtn"),"message");
  await page.close();
  const last=f.jobs().at(-1);
  f.readings.set(target,{state:"completed",ended:Date.now(),workspaceId:"mirror"});
  const film=f.get();
  film.tracks.main.status="waiting_render";
  f.put(film);
  await f.start();
  await open();
  assert.equal(f.jobs().filter(j=>j.status==="render").length,1);
  await page.close();
  film.tracks.main.status="running";
  f.put(film);
  await f.start();
  await open(390);
  await record(last,"ready");
  await page.close();
  await f.start();
  await open(390);
  const resume=(await details(last.id)).locator('form[data-work="resume"]');
  await resume.evaluate(e=>e.scrollIntoView({block:"center"}));
  await page.screenshot({path:out+"/ready.png"});
  await submit(resume.locator("button"),"session/retry");
  await page.close();
  await f.start();
  assert.equal((await f.req("session/retry",{resumeOf:last.id,eventId:crypto.randomUUID()})).code,409);
  assert.equal(f.calls().length,4);
  assert.ok(f.calls().slice(1).every(c=>c.args[2]===target));
  console.log("跨盘空聊、审批及增量共用一次渲染等待，手机恢复一次，重启重放拒绝");
  await open();
  const button=await switchButton();
  await page.locator("#msgSwitchHost").selectOption("codex");
  const switched=await submit(button,"session/switch-model");
  const switchedArgs=f.calls().at(-1).args;
  assert.equal(switchedArgs[switchedArgs.indexOf("--worktree")+1],"mirror");
  assert.ok(switchedArgs.includes("--prompt"));
  await page.close();
  assert.equal(f.app.db.getSession("film").sessionId,switched.sessionId);
  assert.equal(f.get().orca.itemId,null);
  // 新片无旧会话可继承，模拟服务端另行授权此项目根对应的跨盘工作区。
  process.env.WORKBENCH_DEFAULT_ROOTS=JSON.stringify([{path:f.tmp+"/travel",kind:"travel",external:true,worktreeId:"mirror"}]);
  const fresh=await f.req("../launch",{mode:"direct",hostId:"codex",modelId:"model-a",effort:"high",slug:"plain",
    skill:"scenic-history-video",brief:"普通独立聊天"});
  assert.equal(fresh.code,200,JSON.stringify(fresh));
  assert.equal(f.app.db.getSession("plain").itemId,null);
  const freshArgs=f.calls().at(-1).args;
  assert.equal(freshArgs[freshArgs.indexOf("--worktree")+1],"mirror");
  console.log("无事项普通聊天立项与手动切换通过");
  await f.close();
  f=await isolatedFilm({managed:false,gate:false,fault:"lostLaunch"});
  const launch=await f.req("../launch",{mode:"pm",hostId:"codex",modelId:"model-a",effort:"high",slug:"fresh",
    skill:"scenic-history-video",brief:"核对测试立项"});
  assert.equal(launch.code,502);
  await f.start();
  await open(390);
  await page.locator("#navSlate").click();
  const pending=page.locator("form[data-start]");
  await pending.locator("[name=result]").fill("已核对原始聊天及启动回执");
  await pending.evaluate(e=>e.scrollIntoView({block:"center"}));
  await page.screenshot({path:out+"/launch.png"});
  await submit(pending.locator("button"),"launch/confirm");
  assert.equal(f.calls().length,1);
  assert.equal(f.app.db.getSession("fresh").sessionId,fs.readFileSync(f.tmp+"/target","utf8"));
  assert.deepEqual(errors,[]);
  console.log("浏览器隔离验收通过");
} catch(error){
  if(page&&!page.isClosed()){
    console.log(errors,await page.locator("#wbUsage").allInnerTexts());
    await page.screenshot({path:out+"/error.png"});
  }
  throw error;
} finally {await browser.close();await f?.close();}
