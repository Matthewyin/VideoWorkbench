import fs from "node:fs";
import path from "node:path";
import {homedir} from "node:os";
import {randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {localCli} from "./orca-bridge.mjs";
import {readState,boundary,hasFlight,waiting,writeHandoff} from "./handoff.mjs";
import {limits,pressure,idOf,validSession,hash,step,readSlots,full,carbon,checkRoute,rotate,live} from "./dispatch.mjs";
import {discoverProjects,getConfiguredRoots} from "./scanner.mjs";
import {auditMail,revision,settled,measured,itemSeal,activity,activityState} from "./room-evidence.mjs";
import {changedFilm,exception} from "./room-policy.mjs";

const PM="项目经理", via="native399", waits=[0,300000,1800000];
const chatId=s=>s?.split(":").at(-1);
const finished=j=>["done","transferred","cancelled","failed"].includes(j.status);
const token=x=>typeof x==="string" && /^[\p{L}\d_.-]{1,80}$/u.test(x);
const ver=s=>JSON.parse(boundary(s))[0];
function need(ok,message="归属或状态缺证，暂停核验") {
  if (!ok) throw Object.assign(Error(message),{dispatchStatus:409});
}
function clean(state,p) {
  return state && !waiting(state) && !p.pendingGates?.length && !hasFlight(state) &&
    !state.budgets?.twoStrikeAlerts?.length && !state.budgets?.gflow?.pendingCredits;
}
function complete(state,p) {
  return clean(state,p) && state.status==="completed" && state.tracks?.main?.status==="completed";
}
function rowOf(rows,id) {
  const a=rows.filter(x=>x.id===chatId(id));
  need(a.length===1);
  return a[0];
}
function side(row) {
  return row.home===false && !row.homeOf && row.self===false && !row.group && !row.pinned;
}

export function createRooms({db,projects,usage,orcaBin,mailFile=path.join(homedir(),"Library/Application Support/Orca/orchestration.db"),
  now=Date.now,run=localCli(orcaBin),changed=()=>{}}) {
  const ledger=()=>db.getKv("dispatch_ledger",{jobs:[],stops:{}});
  const peers=(l,p)=>l.jobs.filter(j=>j.key===idOf(p));
  function mail(fn) {
    const cn=new DatabaseSync(mailFile,{readOnly:true});
    try {return fn(cn);} finally {cn.close();}
  }
  async function query(...args) {
    const res=await run([...args,"--json"]);
    need(res.ok===true && res.result);
    return res.result;
  }
  async function bot(role) {
    const {bots}=await query("bot","list");
    const rows=bots.filter(x=>x.name===role);
    need(rows.length===1 && rows[0].paused===false && rows[0].agent===(role==="审核"?"codex":"antigravity"));
    const id=rows[0].id;
    need(token(id));
    const result=await query("bot","chats","--bot",id,"--all");
    need(result.bot===role && !result.nextCursor && Array.isArray(result.chats));
    return {id,rows:result.chats};
  }
  async function items(role,id,sid) {
    const r=await query("bot","item","list","--bot",id,"--chat",chatId(sid),"--all","--limit","100");
    need(!r.nextCursor && r.botId===id && r.botName===role && r.items.every(x=>x.chat?.id===chatId(sid) &&
      x.chat.kind==="chat" && Number.isSafeInteger(x.number) && x.number>0));
    return r.items;
  }
  function unique(p,l,sid,role,history=false) {
    const key=idOf(p), state=readState(p);
    const dirs=discoverProjects(getConfiguredRoots(db)).candidatesBeforeMerge;
    const hits=dirs.filter(x=>x.slug===p.slug);
    if ((!history && (!state || !token(ver(state)))) || hits.length!==1 || idOf(hits[0])!==key) return false;
    const bindings=db.listSessions(), main=bindings.find(x=>x.slug===p.slug);
    if (main?.projectPath && idOf({slug:p.slug,paths:{main:main.projectPath}})!==key) return false;
    const claimed=[main,p.orca,state?.orca].filter(Boolean);
    const handles=x=>[x?.sessionId,x?.pmSessionId,x?.chatId,x?.pmChatId].filter(Boolean).map(chatId);
    if (!history && (state.mode && state.mode!=="pm" || claimed.some(x=>
      handles(x).length || x.itemId || x.pmItemId || (x.mode && x.mode!=="pm")))) return false;
    if (new Set(claimed.flatMap(handles)).size>1 || new Set(claimed.flatMap(x=>[x.itemId,x.pmItemId]).filter(Boolean)).size>1) return false;
    const all=[...dirs,...projects(),...db.getCachedProjects().map(x=>({...x.detail,cachedOffline:true})).filter(x=>x.paths?.main)];
    if (all.some(d=>d.slug===p.slug && idOf(d)!==key)) return false;
    if (!sid) return true;
    const match=x=>handles(x).includes(chatId(sid));
    if (bindings.some(b=>match(b) && (b.slug!==p.slug || role!==PM))) return false;
    if (all.some(d=>(match(d.orca)||match(readState(d)?.orca)) && (idOf(d)!==key || role!==PM))) return false;
    return checkRoute(sid,key,l,all,role);
  }
  function audit(p,l) {
    const jobs=peers(l,p).filter(j=>j.via===via && j.session);
    if(!jobs.length)return;
    const sources=[...discoverProjects(getConfiguredRoots(db)).candidatesBeforeMerge,...db.getCachedProjects().map(x=>x.detail)];
    const other=[...new Set(sources.filter(x=>x.paths?.main && idOf(x)!==idOf(p)).map(x=>path.resolve(x.paths.main)))];
    return mail(c=>{
      for(const j of jobs) {
        const row=original(c,j);
        need(row && row.sequence===j.sentSequence && j.version===JSON.parse(j.scope)[0] && j.version===JSON.parse(j.scope)[3],"原单版本或路由缺证");
      }
      return auditMail(c,fs.realpathSync(p.paths.main),jobs,other);
    });
  }
  function requireOwnership(p,l) {
    const reason=audit(p,l);
    need(!reason,reason);
  }
  async function caller(home,p) {
    const status=await query("status"), sid=status.caller?.orcaSessionId;
    need(status.target?.kind==="local" && status.caller?.live===true && validSession(sid),"仅允许本机项目经理本人预检");
    const pm=await bot(PM);
    const current=rowOf(pm.rows,sid);
    need(current.self===true && current.closed===false && current.home===home && (home || !current.homeOf));
    if (!home) {
      const l=ledger(), parent=peers(l,p).findLast(j=>j.via===via && j.role===PM && j.session && j.version===ver(readState(p)));
      need(parent && parent.session===sid && parent.status==="running" && parent.botId===pm.id && unique(p,l,sid,PM),"仅允许本项目当期专用主控派单");
      const here=await query("bot","item","list","--here","--all","--limit","100");
      need(here.botId===pm.id && here.botName===PM && !here.nextCursor && here.items.length===1 &&
        here.items[0].number===parent.item && here.items[0].status==="in-progress" && here.items[0].chat?.kind==="chat" &&
        here.items[0].chat.id===chatId(sid));
      const signal=usage(sid);
      need(Number.isFinite(signal.rounds) && !rotate(pressure(PM,signal)),"主控到限或缺测，先由 Home 安排交接");
      return {sid,pm,parent};
    }
    return {sid,pm};
  }

  // 原生侧只返回一张有明确目标的派单方案，服务不会运行 send。
  async function plan(p,task) {
    const {role,version,taskId,stage,batch}=task;
    const state=readState(p), key=idOf(p), l=ledger();
    need(!Object.keys(task).some(k=>!["taskId","role","version","stage","batch","images","blind","parallel","resource","independentScope"].includes(k)));
    if(role==="审美")need(Number.isInteger(task.images),"审美须明确本次读图张数");
    need(Object.hasOwn(limits,role) && [version,taskId,stage,batch].every(token) && unique(p,l) && clean(state,p));
    const scope=boundary(state,task);
    need(JSON.parse(scope).slice(0,3).every((n,i)=>n===[version,stage,batch][i]),"请按磁盘大版本、阶段、批次核对");
    requireOwnership(p,l);
    const {sid,pm,parent}=await caller(role===PM,p);
    const own=peers(l,p), lanes=own.filter(x=>x.role===role && x.session && !x.parallel);
    const last=lanes.at(-1);
    const repair=last?.status==="rejected" && last.version===version ? last.id : null;
    if(role===PM) need(!p.orca?.sessionId && !db.getSession(p.slug) && !state.orca?.sessionId && !state.orca?.pmSessionId,"已有绑定，请先核实原主控，禁止自动接管");
    need(!last || last.via===via,"原通道尚未归档");
    const dest=role===PM?pm:await bot(role);
    observe();
    const unclaimed=observed.some(x=>x.key===key && x.role===role && x.bot===dest.id &&
      !own.some(j=>j.session===x.target) && dest.rows.some(r=>r.id===chatId(x.target) && r.closed!==true));
    need(!unclaimed,"发现未核实的开放原生侧聊，请先核对归属");
    const reading=last?usage(last.session):{};
    let reason=exception(task,own,last), previousItem;
    need(!task.parallel || role!==PM);
    if(last) {
      need(unique(p,l,last.session,role) && last.botId===dest.id && (task.parallel || !live(reading)),"原侧聊归属或在途状态待核");
      const row=rowOf(dest.rows,last.session);
      need(side(row));
      const oldItems=await items(role,dest.id,last.session);
      const independent=task.parallel && last.status==="running" && last.version===version;
      need(oldItems.length===1 && oldItems[0].number===last.item &&
        (oldItems[0].status==="done" || (independent && oldItems[0].status==="in-progress")),"原事项未收尾");
      need(mail(c=>original(c,last)) && (independent || (proof(last) && !pending(last.session))),"原单回执未核清");
      need(independent || row.closed===true || settled(row,reading),"原生侧聊仍活跃或状态不完整");
      previousItem=itemSeal(oldItems,last.item);
      const why=pressure(role,reading,changedFilm(last.scope,scope,reading));
      reason ||= row.closed || !previousItem || !measured(row,reading)
        ? "会话不可用" : rotate(why)?why:null;
    }
    if (role!==PM && last && last.to!==sid) reason ||= "主控已交接";
    let finalChat;
    if(last && !reason) {
      const latest=await bot(role);
      need(latest.id===dest.id);
      const target=rowOf(latest.rows,last.session);
      const latestItems=await items(role,dest.id,last.session);
      need(itemSeal(latestItems,last.item)===previousItem,"原事项已变化");
      finalChat=target;
      need(side(target) && target.closed===false && target.lastActivityAt===rowOf(dest.rows,last.session).lastActivityAt &&
        !pending(last.session) && proof(last),"目标已变化，不重复投递");
    }
    const previous=last && !reason?last.session:null;
    const marker="WB399-"+randomUUID();
    const id=hash([key,taskId]);
    const title="["+String(p.title||p.slug).replace(/[\[\]\r\n]/g," ").slice(0,80)+"] "+role+" · "+taskId;
    const watermark=mail(c=>c.prepare("SELECT coalesce(max(sequence),0) n FROM messages").get().n);
    db.updateLedger(current=>{
      const group=peers(current,p);
      requireOwnership(p,current);
      if(previous) {
        const fresh=usage(previous);
        need(settled(finalChat,fresh) && measured(finalChat,fresh) && !rotate(pressure(role,fresh)) &&
          !pending(previous) && proof(last),"复用前读数或原件已变化");
      }
      need((!parent || unique(p,current,sid,PM)) && unique(p,current,previous,role) && hash(state)===hash(readState(p)) && hash(group)===hash(own));
      need(!current.jobs.some(x=>x.id===id) && !Object.values(current.stops[key]||{}).some(n=>n>=2));
      need(!group.some(x=>!finished(x) && x.id!==repair && !(parent && x.id===parent.id) &&
        !(x.status==="running" && x.role!==PM && role!==PM && (x.role!==role || (task.parallel && task.independentScope!==x.independentScope)))),"原任务、审批或回执尚未核清");
      need(!current.retire?.some(r=>r.key===key && r.state==="checking"),"正在回收，暂停复用");
      const heavy=carbon(previous?reading.modelId:null,reading.effort,role!=="审核");
      const cap=full(readSlots(current.jobs,projects(),usage),role,heavy,previous);
      need(!cap,cap);
      if(reason && last && !task.parallel && !task.blind) writeHandoff(p,state,group,current.stops[key]||{},reason);
      for(const r of current.retire||[]) if(r.key===key && !["closed","cancelled"].includes(r.state)) {
        r.state="cancelled";r.reason="项目已重新启用";r.next=null;
      }
      const j={via,id,key,repair,predecessor:last?.id,slug:p.slug,version,scope,taskId,role,images:task.images||0,parallel:task.parallel,
        independentScope:task.independentScope,carbon:heavy,marker,title,watermark,to:sid,ownerBot:pm.id,botId:dest.id,
        parent:parent?.id,ownerItem:parent?.item,previous,rotate:!previous,existing:dest.rows.map(x=>hash(x.id)),
        history:[],started:now(),decision:reason || (previous?"同片同大版本复用":"首次登记")};
      step(j,"sending","预检已登记，等待原生原件");
      current.jobs.push(j);
    });
    return {id,role,chat:previous?chatId(previous):"new",to:"bot:"+dest.id,type:"handoff",subject:title,marker,
      decision:reason || (previous?"同片同大版本复用":"首次登记"),images:task.images||0};
  }
  function original(c,j) {
    const rows=c.prepare(`SELECT m.id,m.sequence,m.from_handle sender,m.to_handle target,b.from_bot_id pm,b.to_bot_id bot
      FROM messages m JOIN bot_requests b ON b.message_id=m.id WHERE m.type='handoff' AND m.sequence>?
      AND instr(char(10)||m.body||char(10),char(10)||?||char(10))>0 AND m.subject=?`).all(j.watermark,j.marker,j.title);
    if(!rows.length)return null;
    const x=rows[0];
    need(rows.length===1 && x.sender===j.to && x.pm===j.ownerBot && x.bot===j.botId && validSession(x.target) &&
      x.target!==x.sender && (j.rotate?!j.existing.includes(hash(chatId(x.target))):j.previous===x.target) &&
      (!j.session || j.session===x.target) && (!j.receiptId || j.receiptId===x.id),"原件冲突");
    return x;
  }
  function pending(sid) {
    return mail(c=>Boolean(c.prepare(`SELECT 1 FROM messages m LEFT JOIN open_bot_requests o ON m.id=o.message_id
      WHERE (m.to_handle=? AND m.read<>1) OR ((m.from_handle=? OR m.to_handle=?) AND o.message_id IS NOT NULL) LIMIT 1`).get(sid,sid,sid)));
  }
  function reply(c,j,after=j.sentSequence) {
    const rows=c.prepare(`SELECT id,sequence,body FROM messages WHERE reply_to=? AND from_handle=? AND to_handle=?
      AND type='status' AND sequence>? AND length(body)<=2048 ORDER BY sequence`).all(j.receiptId,j.session,j.to,after);
    for(const r of rows) {
      let data;
      try {data=JSON.parse(r.body);} catch {continue;}
      if(data?.taskId!==j.taskId || typeof data.result!=="string" || !data.result.trim())continue;
      if(["done","approval","render","generation","upload","ready"].includes(data.action) ||
         (data.action==="rejected" && token(data.issueId))) return {id:r.id,sequence:r.sequence,action:data.action,issueId:data.issueId};
    }
  }
  async function sync(p,j) {
    const x=mail(c=>original(c,j));
    if(!x)return;
    let item=j.item;
    if(!j.session) {
      const dest=await bot(j.role);
      const row=rowOf(dest.rows,x.target);
      need(dest.id===j.botId && side(row) && !row.closed,"原件冲突");
      const all=await items(j.role,j.botId,x.target);
      need(all.length===1 && ["done","in-progress"].includes(all[0].status));
      item=all[0].number;
    }
    db.updateLedger(l=>{
      const job=l.jobs.find(r=>r.id===j.id);
      need(job && !job.conflict && job.status===j.status && unique(p,l,x.target,j.role) &&
        hash(mail(c=>original(c,job)))===hash(x) && !l.jobs.some(r=>r.id!==job.id && r.receiptId===x.id));
      if(!job.session) {
        if(job.repair){
          const previous=l.jobs.find(a=>a.id===job.repair);
          need(previous?.status==="rejected" && !previous.next);
          previous.next=job.id;step(previous,"transferred","返修已另单登记");
        }
        Object.assign(job,{session:x.target,item,receiptId:x.id,sentSequence:x.sequence});
        step(job,"running","原单与事项已核实，等结果回执");
      }
      // 保留匹配到的原路信息以展示归属冲突，冲突未消除前不采纳完成回执。
      if(audit(p,l))return;
      const result=mail(c=>reply(c,job,job.lastReplySequence??job.sentSequence));
      if(!result)return;
      job.lastReplySequence=result.sequence;
      if(result.action==="ready" && !["approval","render","generation","upload"].includes(job.status))return;
      if(result.action==="done" || result.action==="rejected") {
        job.doneId=result.id; job.doneSequence=result.sequence;
        if(result.action==="rejected"){
          job.issue=hash(result.issueId);
          const counts=l.stops[job.key] ||= {};
          counts[job.issue]=(counts[job.issue]||0)+1;
        }
      }
      step(job,result.action,"原路结果已核实");
    });
  }

  // 只返回路由字段。旧消息只在目录精确且唯一时列入观察，正文不出原库。
  let observed=[],cursor=0,rootStamp="",lastScan=-Infinity,dirty=false;
  async function enrich(){
    if(!dirty)return;
    dirty=false;
    const pm=await bot(PM);
    const replies=mail(c=>new Set(c.prepare(`SELECT m.sequence FROM messages m JOIN messages r
      ON r.reply_to=m.id AND r.type='status' AND r.from_handle=m.to_handle AND r.to_handle=m.from_handle
      WHERE m.sequence IN (SELECT value FROM json_each(?)) AND r.sequence>m.sequence`).all(JSON.stringify(observed.map(x=>x.sequence))).map(x=>x.sequence)));
    for(const x of observed){x.replied=replies.has(x.sequence);delete x.source;delete x.item;}
    for(const role of new Set(observed.map(x=>x.role))){
      const dest=role===PM?pm:await bot(role);
      const list=await query("bot","item","list","--bot",dest.id,"--all","--limit","100");
      if(list.botId!==dest.id || list.botName!==role)continue;
      for(const x of observed.filter(x=>x.role===role)){
        const sender=pm.rows.find(c=>c.id===chatId(x.sender));
        const target=dest.rows.find(c=>c.id===chatId(x.target));
        if(x.pm!==pm.id || x.bot!==dest.id || !sender || !target || target.home!==false || target.homeOf)continue;
        x.source=sender.home?"Home 直达":"主控侧聊";
        x.closed=target.closed===true;
        x.observedAt=now();
        const owners=list.items.filter(i=>i.chat?.kind==="chat" && i.chat.id===target.id);
        if(!list.nextCursor && owners.length===1 && Number.isSafeInteger(owners[0].number))x.item=owners[0].number;
      }
    }
    changed();
  }
  function observe() {
    const dirs=discoverProjects(getConfiguredRoots(db)).candidatesBeforeMerge;
    for(const {detail:d} of db.getCachedProjects()){
      if(d?.paths?.main && !dirs.some(x=>x.slug===d.slug && x.paths.main===d.paths.main))dirs.push(d);
    }
    const stamp=hash(dirs.map(x=>[x.slug,x.paths.main]));
    if(stamp!==rootStamp){observed=[];cursor=0;rootStamp=stamp;}
    if(!dirs.length || !fs.existsSync(mailFile))return;
    mail(c=>{
      const high=c.prepare("SELECT max(sequence) n FROM messages").get().n;
      if(observed.length)dirty=true;
      if(!high || high===cursor)return;
      const sql=c.prepare(`SELECT m.sequence,m.from_handle sender,m.to_handle target,
        json_extract(b.record,'$.toBotName') role,b.to_bot_id bot,b.from_bot_id pm,
        EXISTS(SELECT 1 FROM messages r WHERE r.reply_to=m.id AND r.type='status' AND r.from_handle=m.to_handle AND r.to_handle=m.from_handle) replied
        FROM messages m JOIN bot_requests b ON b.message_id=m.id
        WHERE m.sequence>? AND m.sequence<=? AND m.type IN ('handoff','question')
          AND json_extract(b.record,'$.fromBotName')='项目经理'
          AND (instr(m.body,?||'/') OR instr(m.body||char(10),?||char(10)) OR instr(m.body,?||' '))`);
      const byId=new Map();
      for(const p of dirs) {
        const dir=fs.existsSync(p.paths.main)?fs.realpathSync(p.paths.main):path.resolve(p.paths.main);
        for(const row of sql.all(cursor,high,dir,dir,dir)) {
          if(!Object.hasOwn(limits,row.role) || !validSession(row.target) || !validSession(row.sender)) continue;
          byId.set(row.sequence,byId.has(row.sequence)?null:{...row,key:idOf(p)});
        }
      }
      if(byId.size)dirty=true;
      observed.push(...[...byId.values()].filter(Boolean));
      cursor=high;
    });
  }
  function nativeRows(p) {
    const key=idOf(p), l=ledger();
    const candidates=observed.filter(x=>x.source && x.key===key && !observed.some(y=>x.target===y.target && (x.key!==y.key||x.role!==y.role)));
    const rows=new Map();
    for(const x of candidates) {
      const prev=rows.get(x.target);
      if(!prev && (!unique(p,l,x.target,x.role,true) || l.jobs.some(j=>j.session===x.target)))continue;
      const latest=prev && prev.sequence>x.sequence?prev:x;
      rows.set(x.target,{...latest,total:(prev?.total||0)+1,missing:(prev?.missing||0)+(x.replied?0:1)});
    }
    return [...rows.values()];
  }

  // 一次验收只对当时的项目文件、完整交接链和原始回执有效。
  function checklist(p,l) {
    const state=readState(p), key=idOf(p);
    const all=peers(l,p), jobs=all.filter(j=>j.via===via && j.session);
    need(complete(state,p) && unique(p,l) && !Object.values(l.stops[key]||{}).some(n=>n>=2),"项目未完成或归属冲突");
    requireOwnership(p,l);
    need(all.every(finished),"仍有未结任务");
    const managers=jobs.filter(j=>j.role===PM);
    const current=managers.at(-1);
    need(current?.version===ver(state) && current.status==="done","缺少本大版本主控收尾回执");
    const byId=new Map(jobs.map(j=>[j.id,j]));
    const targets=new Map();
    let prior;
    for(const j of jobs) {
      const next=byId.get(j.next);
      const handed=j.status==="transferred" && next?.repair===j.id && next.role===j.role &&
        next.version===j.version && next.sentSequence>j.doneSequence;
      need((j.status==="done" || handed) && j.doneId && !j.conflict,"交接或收尾证据未齐");
      if(j.role===PM) {
        need(!prior || (j.predecessor===prior.id && prior.doneSequence<j.sentSequence &&
          prior.to===j.to && prior.botId===j.botId),"主控版本交接链不完整");
        prior=j;
      }else {
        const parent=byId.get(j.parent);
        need(parent && parent===prior && parent.role===PM && parent.item===j.ownerItem &&
          parent.version===j.version && parent.session===j.to && parent.botId===j.ownerBot &&
          j.sentSequence>parent.sentSequence && j.doneSequence<parent.doneSequence,"主控与专员回传次序或归属冲突");
      }
      need(proof(j,false),"缺少已登记的原路结果");
      const old=targets.get(j.session);
      need(!old || (old.role===j.role && old.item===j.item && old.version===j.version &&
        old.doneSequence<j.sentSequence && j.previous===j.session),"侧聊交接冲突");
      targets.set(j.session,j);
    }
    for(const j of targets.values())need(proof(j),"原会话出现新活动或缺少回执");
    const rev=revision(p,state);
    const stamp=hash([key,ver(state),rev,jobs.map(x=>[x.id,x.receiptId,x.doneId,x.item]),l.revisions?.[key]||0]);
    return {stamp,targets:[...targets.values()],version:ver(state)};
  }

  function cancel(l,r,reason) {
    const affected=l.retire.filter(x=>x.stamp===r.stamp && !["closed","cancelled"].includes(x.state));
    if(!affected.length)return;
    for(const x of affected)Object.assign(x,{state:"cancelled",next:null,reason});
    l.revisions ||= {};
    l.revisions[r.key]=(l.revisions[r.key]||0)+1;
  }

  async function readItems(jobs,last) {
    const seals={};
    for(const j of [...jobs].sort((a,b)=>Number(a.session===last)-Number(b.session===last))){
      const current=await items(j.role,j.botId,j.session);
      seals[j.id]=itemSeal(current,j.item);
    }
    return seals;
  }
  // 同一岗位只取一次完整会话清单。缺证仍查其他岗位，避免遗漏已可证实的复工。
  async function chatsOf(group,lastRole) {
    const chats=new Map();
    const roles=[...new Set(group.map(x=>x.role))];
    roles.sort((a,b)=>Number(a===lastRole)-Number(b===lastRole));
    for(const role of roles){
      let dest;
      try{dest=await bot(role);}catch{continue;}
      for(const r of group.filter(x=>x.role===role && x.botId===dest.id)){
        const matched=dest.rows.filter(c=>c.id===chatId(r.session));
        if(matched.length===1)chats.set(r.id,matched[0]);
      }
    }
    return chats;
  }
  function roundState(group,chats){
    let state="quiet";
    for(const r of group){
      const chat=chats.get(r.id);
      let signal;
      try{signal=usage(r.session);}catch{state="unknown";}
      if(chat?.lastActivityAt>r.at && chat.lastActivityAt!==r.activity?.closeTagAt)return "changed";
      const result=activityState(r.activity,chat,signal);
      if(result==="changed")return result;
      if(result==="unknown" || chat.home!==false || chat.homeOf || chat.group)state="unknown";
    }
    return state;
  }
  const restarted="登记会话有新活动，整轮验收失效，请重新核实";
  async function accept(p,body) {
    const l=ledger(), key=idOf(p), before=checklist(p,l);
    need(body.confirm==="整片已验收" && body.version===before.version && body.snapshot===before.stamp,
      "请刷新并明确验收当前大版本整片");
    need(before.targets.every(j=>unique(p,l,j.session,j.role)),"验收目标归属冲突");
    const chats=await chatsOf(before.targets);
    const initial=new Map();
    for(const j of before.targets){
      const chat=chats.get(j.id);
      need(chat,"缺少会话活动依据，无法验收");
      initial.set(j.id,activity(chat,usage(j.session)));
    }
    const seals=await readItems(before.targets);
    need(Object.values(seals).every(Boolean),"项目事项未全部核实完成");
    const result=db.updateLedger(latest=>{
      const {stamp,version,targets}=checklist(p,latest);
      need(stamp===body.snapshot && targets.every(j=>unique(p,latest,j.session,j.role)),"验收期间状态已变，请刷新");
      latest.retire ||= [];
      const previous=latest.retire.filter(r=>r.stamp===stamp);
      if(previous.length){
        if(roundState(previous,chats)==="changed"){
          cancel(latest,previous[0],restarted);
          return null;
        }
        need(previous.every(x=>seals[x.id]===x.itemSeal),"事项已变，需重新核实");
        return {ok:true,duplicate:true};
      }
      for(const r of latest.retire.filter(x=>x.key===key && ["checking","pending"].includes(x.state))){
        cancel(latest,r,"项目状态已变化，原验收失效");
      }
      const at=now(), confirmed=checklist(p,latest).stamp;
      for(const j of targets){
        latest.retire.push({key,id:j.id,role:j.role,session:j.session,botId:j.botId,item:j.item,itemSeal:seals[j.id],activity:initial.get(j.id),
          stamp:confirmed,version,at,state:"pending",reason:"整片验收，待逐条核对",attempt:0,next:at});
      }
      return {ok:true,status:"accepted"};
    });
    need(result,restarted);
    return result;
  }

  function stillAccepted(p,r,l) {
    try {return checklist(p,l).stamp===r.stamp;}catch{return false;}
  }

  async function confirmHome(p,stamp) {
    const {sid}=await caller(true,p);
    db.updateLedger(l=>{
      const own=l.retire?.filter(x=>x.key===idOf(p) && x.stamp===stamp);
      need(own?.length && stillAccepted(p,own[0],l) && own.every(x=>x.role===PM||x.state==="closed"));
      for(const r of own.filter(x=>x.role===PM)){
        const j=l.jobs.find(x=>x.id===r.id);
        need(j.to===sid && j.doneId && j.status==="done");
        r.homeVerified=sid;
      }
    });
    return {ok:true};
  }
  function proof(j,latest=true) {
    return mail(c=>{
      const orig=original(c,j), done=reply(c,j,j.doneSequence-1);
      need(orig && orig.sequence===j.sentSequence && done?.id===j.doneId && done.sequence===j.doneSequence && (done.action===j.status || (j.status==="transferred" && done.action==="rejected")),"缺少原路完成回执");
      if(!latest)return true;
      const later=c.prepare("SELECT 1 FROM messages WHERE sequence>? AND (from_handle=? OR to_handle=?) LIMIT 1")
        .get(j.doneSequence,j.session,j.session);
      return !later;
    });
  }
  function validate(p,r,l) {
    const state=readState(p), all=peers(l,p), j=all.find(x=>x.id===r.id);
    need(j && j.via===via && !j.conflict && ["done","transferred"].includes(j.status) && j.session===r.session && j.role===r.role);
    need(state,"项目已离线");
    if(ver(state)!==r.version || !unique(p,l,j.session,j.role) || all.findLast(x=>x.session===j.session)?.id!==j.id ||
       all.some(x=>x.started>r.at) || !proof(j)) return null;
    need(complete(state,p) && all.every(finished) && !Object.values(l.stops[r.key]||{}).some(n=>n>=2),"未结工作、签批或预算待核");
    if(j.role===PM) {
      need(r.homeVerified===j.to && l.retire.filter(x=>x.stamp===r.stamp && x.role!==PM).every(x=>x.state==="closed"),"等待专员关闭及 Home 核验回传");
    }else {
      const parent=all.find(x=>x.id===j.parent);
      need(parent?.session===j.to && parent.item===j.ownerItem && parent.version===j.version && parent.botId===j.ownerBot &&
        unique(p,l,parent.session,PM) && mail(c=>original(c,parent)),"主控来源待核");
    }
    return j;
  }
  async function closeOne(p,r) {
    const snapshot=ledger();
    const invalid=["invalid","整轮验收已失效，项目、事项或派单有变"];
    if(!stillAccepted(p,r,snapshot))return invalid;
    const j=validate(p,r,snapshot);
    if(!j)return ["cancelled","版本、归属或原会话已变，取消回收"];
    const group=snapshot.retire.filter(x=>x.stamp===r.stamp);
    const chats=await chatsOf(group,j.role);
    const status=roundState(group,chats);
    if(status==="changed")return ["invalid",restarted];
    const last=chats.get(j.id);
    need(last && side(last),"Home、当前或受保护的标签");
    if(last.closed===true)return ["closed","已核实关闭，历史保留"];
    need(status==="quiet","整轮有会话仍在工作或活动依据不足");
    need(!pending(j.session),"尚有未读或待回复");
    // 复核整轮，包括尚未获 Home 核准的主控，最后再查事项并同步比对最新用量。
    const final=await chatsOf(group,j.role);
    const target=final.get(j.id);
    if(roundState(group,final)==="changed")return ["invalid",restarted];
    const seals=await readItems(group,j.session);
    if(group.some(x=>seals[x.id]!==x.itemSeal))return invalid;
    const safe=db.updateLedger(l=>{
      const row=l.retire.find(x=>x.id===r.id && x.stamp===r.stamp);
      if(!stillAccepted(p,r,l))return "invalid";
      const state=roundState(group,final);
      if(state==="changed")return "activity";
      need(group.every(x=>x.state==="cancelled" || unique(p,l,x.session,x.role)),"整轮会话归属待核");
      need(state==="quiet" && side(target) && target.closed===false && settled(target,usage(j.session)),
        "整轮忙碌、受保护或活动依据不足");
      return row?.state==="checking" && row.claim===r.claim && validate(p,row,l) && !pending(j.session);
    });
    if(safe==="activity")return ["invalid",restarted];
    if(safe==="invalid")return invalid;
    if(!safe)return ["cancelled","提交前状态变化，保留原会话"];
    // 原生接口在执行时检查正在查看、未读、自动化等不能通过列表完整预知的保护条件。
    let result;
    try{result=await run(["bot","chats","close",chatId(j.session),"--bot",j.botId,"--json"]);}
    catch{result={ok:false};}
    const check=await bot(j.role);
    need(check.id===j.botId);
    const after=rowOf(check.rows,j.session);
    if(after.closed===true && side(after))return ["closed","已核实关闭，历史保留",after.lastActivityAt];
    return ["pending",result.ok?"原生保护或标签仍开放":"原生关闭未成功"];
  }
  async function sweep() {
    const rounds=new Map((ledger().retire||[]).filter(x=>["pending","checking"].includes(x.state)).map(x=>[x.stamp,x]));
    for(const round of rounds.values()){
      const p=projects().find(x=>idOf(x)===round.key);
      if(!p || p.cachedOffline || p.readOnlyLegacy)continue;
      const group=ledger().retire.filter(x=>x.stamp===round.stamp);
      const chats=await chatsOf(group);
      const revoked=db.updateLedger(l=>{
        if(roundState(group,chats)==="changed")cancel(l,round,restarted);
        else if(!stillAccepted(p,round,l))cancel(l,round,"项目复工、版本变更或出现新派单，整轮验收失效");
        else return false;
        return true;
      });
      if(revoked)changed();
    }
    const due=ledger().retire?.filter(r=>["pending","checking"].includes(r.state) && r.next<=now())
      .sort((a,b)=>Number(a.role===PM)-Number(b.role===PM))||[];
    for(const entry of due) {
      const find=l=>l.retire.find(r=>r.stamp===entry.stamp && r.id===entry.id);
      const r=db.updateLedger(l=>{
        const x=find(l);
        if(!x || x.next>now() || !["pending","checking"].includes(x.state))return;
        if(x.attempt>=3){x.state="failed";x.reason="最后一次核验中断，需人工复查";return;}
        const n=waits.findLastIndex(t=>x.at+t<=now());
        x.attempt=n+1; x.claim=randomUUID(); x.state="checking";
        x.next=x.attempt<3 ? x.at+waits[x.attempt] : now()+120000;
        return x;
      });
      if(!r)continue;
      let result;
      try{
        const p=projects().find(p=>p.slug && idOf(p)===r.key);
        need(p && !p.cachedOffline && !p.readOnlyLegacy,"项目已离线");
        result=await closeOne(p,r);
      }catch(error){result=["pending",error.dispatchStatus?error.message:"状态查询或原件读取失败"];}
      db.updateLedger(l=>{
        const x=find(l);
        if(x?.claim!==r.claim || x.state!=="checking")return;
        if(result[0]==="invalid"){cancel(l,r,result[1]);return;}
        [x.state,x.reason]=result;
        if(x.state==="closed" && x.activity){
          x.activity.closed=true;
          // 仅吸收本次关闭读回的标签时间，不覆盖轮次、模型采样等复工证据。
          if(Number.isFinite(result[2]))x.activity.closeTagAt=result[2];
        }
        if(x.state==="pending" && x.attempt===3)x.state="failed";
        if(x.state!=="pending")x.next=null;
      });
      changed();
    }
  }
  let busy;
  async function tick(force=false) {
    if(busy)return busy;
    busy=(async()=>{
      if(force || now()-lastScan>=60000){
        lastScan=now();
        try{observe();}catch{observed=[];cursor=0;}
      }
      try {await enrich();}catch{dirty=true;}
      for(const j of ledger().jobs.filter(x=>x.via===via && x.status!=="rejected" && !finished(x) && !x.conflict)){
        try {
          const p=projects().find(p=>idOf(p)===j.key);
          if(!p || p.cachedOffline)continue;
          const before=j.status;
          await sync(p,j);
          if(ledger().jobs.find(x=>x.id===j.id)?.status!==before)changed();
        }catch(e){
          if(e.message==="原件冲突")db.updateLedger(l=>{
            const x=l.jobs.find(a=>a.id===j.id);
            x.conflict=true;step(x,"unknown","原件冲突，禁止重新提交");
          });
        }
      }
      await sweep();
    })();
    try {await busy;}finally{busy=null;}
  }
  function view(p,local) {
    const state=readState(p),l=ledger(),key=idOf(p);
    const own=peers(l,p), jobs=own.filter(j=>j.via===via && j.session);
    const list=l.retire?.filter(r=>r.key===key)||[];
    let snapshot,reason;
    if(jobs.length)try{
      if(complete(state,p))snapshot=checklist(p,l).stamp;
      else reason=audit(p,l);
      if(!reason && jobs.some(j=>!unique(p,l,j.session,j.role))){
        snapshot=null;reason="存在离线、改绑或跨项目记录，归属冲突";
      }
    }catch(e){reason=e.dispatchStatus?e.message:"原件缺证，暂停回收";}
    const rows=own.filter(x=>x.via===via || (x.role!==PM && x.session)).map(j=>({role:j.role,short:j.session?.slice(-8),status:j.status,
      decision:j.conflict?j.reason:j.decision||"受管原单 · "+j.reason,version:local?j.version||JSON.parse(j.scope||"[]")[0]:null,item:local?j.item||j.ownerItem:null,images:j.images}));
    const seen=nativeRows(p);
    for(const x of seen){
      const status=x.replied?"有回复":"未核回程";
      const detail=x.total>1?`最新一单${status} · 共 ${x.total} 单，未核 ${x.missing} 单`:status;
      rows.push({role:x.role,short:x.target.slice(-8),status:"observed",item:local?x.item:null,
        decision:[x.source,x.closed?"已关闭":"已关联",detail,"仅观察，不回收","核于 "+new Date(x.observedAt).toLocaleString("zh-CN")].join(" · ")});
    }
    return {rows,seen,summary:{rows,reason,stamp:local && list.length?list.at(-1).stamp:null,failed:list.filter(x=>x.state==="failed").length,
      recycle:list.map(r=>({role:r.role,short:r.session.slice(-8),state:r.state,reason:r.reason,next:r.next,attempt:r.attempt})),
      accept:local && snapshot && !list.some(x=>x.stamp===snapshot)
        ? {snapshot,version:ver(state)}:null}};
  }
  return {plan,accept,confirmHome,view,tick,settle:()=>busy,observe(){try{observe();lastScan=now();}catch{observed=[];}}};
}
