import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createUsageReader } from "../server/usage.mjs";
import { createWorkbenchServer } from "../server/index.mjs";

export async function isolatedFilm({ managed = true, legacy = false, fault, reading = { context:120000 }, gate = true } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"wb-managed-")));
  const dir = tmp + "/travel/projects/film";
  const file = dir + "/.workbench/state.json";
  const mailFile = tmp + "/mock.db";
  const log = tmp + "/sent";
  const bin = tmp + "/mock.cjs";
  const originalRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const pm = "orca_session_id:" + randomUUID();
  const orca = {sessionId:pm, chatId:pm.split(":")[1], itemId:legacy?null:101, hostId:legacy?"codex":"antigravity", mode:legacy?"direct":"pm", modelId:"model-a", effort:"high"};
  const structured = fault?.startsWith("structured");
  if(structured) Object.assign(orca,{hostId:"antigravity",modelId:"gemini-4-neon",effort:"medium"});
  const domain = new DatabaseSync(tmp+"/agent-session-domain.db");
  domain.exec(`CREATE TABLE agent_session_records(session_id PRIMARY KEY,record_json);
    CREATE TABLE journal_items(session_id,epoch,hidden,root,kind,context_clear,payload_json,lifecycle_state,turn_completed_at,ordinal);
    CREATE TABLE journal_queue_cards(session_id); CREATE TABLE journal_send_receipts(session_id);
    CREATE TABLE journal_chat_state(session_id,epoch)`);
  const actual = createUsageReader({root:tmp});
  const approval = {scope:"cover",kind:"engine_approval",gateId:"check",signature:"a".repeat(64),version:"v1",reviewId:"review1",title:"封面审批"};
  const state = {slug:"film",title:"山川与古塔",skill:"scenic-history-video",schema:1,orca,
    tracks:{main:{status:"running",majorStage:"样张",majorVersion:"v1",batchId:"A"}}, budgets:{video:{limit:10,used:2,reserved:0}},
    pendingGate:gate ? approval : null};
  const put = data => fs.writeFileSync(file,JSON.stringify(data));
  const get = () => JSON.parse(fs.readFileSync(file));
  put(state);
  const mail = new DatabaseSync(mailFile);
  mail.exec("CREATE TABLE messages(sequence INTEGER PRIMARY KEY,id,from_handle,to_handle,type,subject,reply_to,created_at); CREATE TABLE bot_requests(message_id,to_bot_id)");
  fs.writeFileSync(log,"");
  fs.writeFileSync(tmp+"/chats", JSON.stringify([{id:orca.chatId,itemId:101,home:fault==="home",closed:false,botId:"manager",
    foreign:fault==="foreign"}]));
  fs.writeFileSync(bin,`#!/usr/bin/env node
const fs=require("node:fs"),{randomUUID}=require("node:crypto"),args=process.argv.slice(2);
const tmp=__dirname, fault=${JSON.stringify(fault)}, get=key=>args[args.indexOf(key)+1];
const chats=JSON.parse(fs.readFileSync(tmp+"/chats"));
const botId=get("--bot"),requestId="request-"+randomUUID();
let result={};
if(args[0]==="worktree"){
 const foreign=tmp+"/foreign/travel";
 const external=["foreignTree","mappedTree"].includes(fault);
 if(external)fs.mkdirSync(foreign,{recursive:true});
 result={worktrees:[{worktreeId:external?"mirror":"original",hostId:"local",isArchived:false,
   path:external?foreign:tmp+"/travel",agents:[]}]};
}
if(args[0]==="worktree" && fs.existsSync(tmp+"/trees.json"))result=JSON.parse(fs.readFileSync(tmp+"/trees.json"));
if(args[0]==="status")result={target:{kind:"local"},caller:{live:true,orcaSessionId:${JSON.stringify(pm)}}};
if(args[1]==="list")result={bots:[{name:"项目经理",id:"manager",agent:fault==="wrongHost"?"codex":"antigravity"},{name:"审核",id:"reviewer",agent:"codex"}]};
const name=botId==="manager"?"项目经理":"审核";
if(args[1]==="chats")result={bot:name,chats:chats.filter(x=>x.botId===botId).map(({id,home,closed})=>({id,home,closed,homeOf:null}))};
if(args[1]==="item")result={botId,botName:name,items:chats.filter(x=>x.botId===botId&&x.itemId).map(x=>({number:x.itemId,chat:{id:x.foreign?randomUUID():x.id,kind:x.home?"home":"chat"}})),nextCursor:null};
if(args[1]==="show")result={kind:"chat",orcaSessionId:args[2].split(":").at(-1),places:[]};
if(args[1]==="show" && fault==="structuredShow")result.orcaSessionId=randomUUID();
if(args[1]==="show" && fault==="structuredTerminal")result.kind="terminal";
if(args[1]==="show" && fault==="structuredHome")result.home=true;
if(args[1]==="show" && fault==="structuredOld"){
 const file=tmp+"/travel/projects/film/.workbench/state.json",s=JSON.parse(fs.readFileSync(file));
 s.orca.pmSessionId="orca_session_id:"+randomUUID();fs.writeFileSync(file,JSON.stringify(s));
}
if(args[1]==="wait"){
 const known=fs.readFileSync(tmp+"/sent","utf8").trim().split("\\n").map(x=>JSON.parse(x)).find(x=>x.requestId===args[2]);
 if(!known||fault==="unproven"){console.log(JSON.stringify({ok:false}));process.exit(1);}
 result=fault==="waitOnly"?{}:{status:"done",outcome:"success",requestId:fault==="waitId"?randomUUID():known.requestId,
   orcaSessionId:fault==="waitTarget"?randomUUID():known.args[2].split(":").at(-1),turn:{}};
 if(fs.existsSync(tmp+"/wait.json"))Object.assign(result,JSON.parse(fs.readFileSync(tmp+"/wait.json")));
}
if(args[1]==="installed")result={agents:[{id:"codex"}]};
if(args[1]==="models")result={models:[{id:"model-a"}]};
if(args[1]==="launch"){
 const id=randomUUID(),itemId=fault==="duplicateItem"?101:102;
 fs.writeFileSync(tmp+"/target","orca_session_id:"+id);
 result={orcaSessionId:"orca_session_id:"+id,itemId:null,outcome:{kind:"chat"},receipt:fault==="missing"?{}:{requestId}};
}
if(args[1]==="launch" && fault?.startsWith("structured")){
 const sessionId=result.orcaSessionId.split(":")[1],worktreeId=get("--worktree");
 const record={location:{executionHostId:"local",workspaceId:fault==="structuredRoot"?"foreign":worktreeId},
   provider:get("--agent"),options:{model:fault==="structuredModel"?"other":get("--model"),effort:get("--effort")}};
 if(fault==="structuredBot")record.botContextKeys=["bot"];
 const domain=new(require("node:sqlite").DatabaseSync)(tmp+"/agent-session-domain.db");
 if(fault!=="structuredMissing")domain.prepare("INSERT INTO agent_session_records VALUES (?,?)").run(sessionId,JSON.stringify(record));
 if(fault==="structuredOccupied")domain.prepare("INSERT INTO journal_queue_cards VALUES (?)").run(sessionId);
 domain.close();
 result={outcome:{kind:"structured",sessionId,handle:"orca_session_id:"+(fault==="structuredHandle"?randomUUID():sessionId),tabId:randomUUID()},
   worktreeId:fault==="structuredSelector"?"foreign":worktreeId,receipt:{mode:"chat",preferred:"chat",reason:null,detail:null},operationId:randomUUID()};
 if(fault==="structuredItem")result.itemId=888;
 if(args.includes("--prompt") && fault!=="structuredNoPrompt")result.prompt={outcome:"journaled"};
}
if(args[1]==="send"&&args[0]==="agent")result={requestId,accepted:fault!=="refused",
 orcaSessionId:fault==="foreignSend"?randomUUID():args[2],...(fault==="splitId"?{receipt:{requestId:randomUUID()}}:{})};
if(args[1]==="send" && args[0]==="agent" && fault?.startsWith("structured")){
 const sessionId=args[2].split(":").at(-1);
 result={status:"accepted",receipt:{kind:"chat",delivery:fault==="structuredQueue"?"admitted_queued":"admitted_submitted",
   orcaSessionId:sessionId,requestId,chat:{sessionId:fault==="structuredWrong"?randomUUID():sessionId}},
   mutation:{requestId:fault==="structuredRequest"?randomUUID():requestId,replayed:false}};
}
if(args[0]==="orchestration" && fault==="noSender"){
 fs.appendFileSync(tmp+"/sent",JSON.stringify({args})+"\\n");
 console.log(JSON.stringify({id:randomUUID(),ok:false,error:{code:"no_active_sender_terminal"},_meta:{}}));process.exit(1);
}
if(args[0]==="orchestration"){
 const id=get("--chat")==="new"?randomUUID():get("--chat");
 const target=get("--to").slice(4);
 if(get("--chat")==="new")chats.push({id,botId:target,home:fault==="targetHome",closed:false,
   itemId:fault==="item"?null:fault==="duplicateItem"?101:102});
 const db=new(require("node:sqlite").DatabaseSync)(tmp+"/mock.db");
 db.prepare("INSERT INTO messages(id,from_handle,to_handle,type,subject) VALUES (?,?,?,'handoff',?)").run(requestId,${JSON.stringify(pm)},"orca_session_id:"+id,get("--subject"));
 db.prepare("INSERT INTO bot_requests VALUES (?,?)").run(requestId,target);db.close();
 result=fault==="missing"?{}:{message:{id:requestId}};
}
if(["launch","send"].includes(args[1])){
 fs.appendFileSync(tmp+"/sent",JSON.stringify({args,requestId})+"\\n");
 fs.writeFileSync(tmp+"/chats",JSON.stringify(chats));
}
if(args[1]==="launch"&&fault==="lostLaunch")console.log(JSON.stringify({ok:false,error:{code:"response_unavailable"},result}));
else if(args[1]==="send"&&["uncertain","waitOnly","waitTarget","waitId"].includes(fault))console.log(JSON.stringify({ok:false,error:{code:"response_unavailable",data:{requestId}}}));
else console.log(JSON.stringify({ok:true,result}));
if(args[1]==="send"&&fault==="interrupted")process.exitCode=1;`,{mode:0o700});
  const readings = new Map([[pm,reading]]);
  process.env.WORKBENCH_DEFAULT_ROOTS=JSON.stringify([{path:tmp+"/travel",kind:"travel",external:false}]);
  const f={tmp,dir,pm,put,get,mail,domain,readings,approval,
    trees:worktrees=>fs.writeFileSync(tmp+"/trees.json",JSON.stringify({worktrees})),
    waitResult:fields=>fs.writeFileSync(tmp+"/wait.json",JSON.stringify(fields)),
    calls:()=>fs.readFileSync(log,"utf8").split("\n").filter(Boolean).map(s=>JSON.parse(s)),
    jobs:()=>f.app.db.getKv("dispatch_ledger")?.jobs || [],
    async start(enabled=managed){
      await f.app?.close();
      f.app=createWorkbenchServer({dataDir:tmp+"/data",host:"127.0.0.1",port:0,orcaBin:bin,mailFile,managed:enabled,
        statePollMs:0,runtimePollMs:0,usageReader:(id,empty)=>readings.get(id)||(structured?actual(id,empty):{})});
      if (!f.app.db.getSession("film")) f.app.db.upsertSession({slug:"film",...orca,projectPath:dir});
      f.base="http://127.0.0.1:"+(await f.app.listen()).port;
    },
    async req(route,body){
      const response=await fetch(f.base+"/api/projects/film/"+route,{method:body?"POST":"GET",body:body&&JSON.stringify(body),
        headers:{origin:f.base,"content-type":"application/json","x-workbench-csrf":f.app.csrfToken}});
      return {code:response.status,...await response.json()};
    },
    async close(){
      await f.app.close();
      mail.close();domain.close();
      if(originalRoots===undefined)delete process.env.WORKBENCH_DEFAULT_ROOTS;
      else process.env.WORKBENCH_DEFAULT_ROOTS=originalRoots;
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  };
  if(legacy){
    const source=execFileSync("git",["show","d8c8480:server/db.mjs"],{encoding:"utf8"});
    fs.writeFileSync(tmp+"/legacy.mjs",source);
    const db=(await import(tmp+"/legacy.mjs")).openWorkbenchDb(tmp+"/data");
    db.upsertSession({slug:"film",...orca,projectPath:dir});
    db.setKv("recovery_settings",{autoRetryBusy:true});
    db.close();
  }
  await f.start();
  return f;
}
