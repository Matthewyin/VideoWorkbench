import fs from "node:fs";
import path from "node:path";
import {hash,live} from "./dispatch.mjs";

// 即使同一份 JSON 经复工又恢复成原样，也必须重新确认。
export function revision(p,state) {
  const mark=file=>{
    const stat=fs.lstatSync(path.join(p.paths.main,".workbench",file),{bigint:true,throwIfNoEntry:false});
    return stat ? [stat.dev,stat.ino,stat.ctimeNs,stat.mtimeNs,stat.size].map(String) : null;
  };
  return hash([state,mark("state.json"),mark("events.jsonl")]);
}

export function settled(chat,signal) {
  return chat.lastTurn?.state==="settled" && !chat.working && !chat.waiting && !chat.viewing &&
    !chat.unread && !chat.automation && Number.isFinite(chat.lastActivityAt) && !live(signal);
}

export function measured(chat,signal) {
  const sampled=typeof signal?.contextAt==="number"?signal.contextAt:Date.parse(signal?.contextAt);
  return signal?.state==="completed" && !signal.partial && !signal.visibleOnly &&
    Number.isFinite(signal.context) && signal.context>=0 && Number.isSafeInteger(signal.rounds) && signal.rounds>0 &&
    sampled>=chat.lastActivityAt && (!Number.isFinite(chat.lastTurn?.at) || sampled>=chat.lastTurn.at);
}

export function itemSeal(items,number) {
  const [item]=items;
  if(items.length!==1 || item.number!==number || item.status!=="done" || !item.closedAt)return null;
  return hash([item.number,item.uid,item.chat.id,item.closedAt,item.version,item.updatedAt,item.lastEventId]);
}

// 路径只用于发现冲突，绝不用于把陌生任务升级为本项目受管任务。
// 不取原文。凡登记会话整个使用期内有无法归入已核实原单的派单，暂停整轮。
export function auditMail(c,dir,jobs,otherDirs) {
  const known=new Set(jobs.map(j=>j.receiptId).filter(Boolean));
  if(!known.size)return;
  const handles=[...new Set(jobs.map(j=>j.session).filter(Boolean))];
  const start=Math.min(...jobs.map(j=>j.watermark));
  const rows=c.prepare(`SELECT m.id FROM messages m
    WHERE m.type IN ('handoff','question') AND (
      m.to_handle IN (SELECT value FROM json_each(?)) OR m.from_handle IN (SELECT value FROM json_each(?)) OR
      (m.sequence>? AND instr(m.body,?)>0))`).all(JSON.stringify(handles),JSON.stringify(handles),start,dir);
  if(rows.some(r=>!known.has(r.id)))return "发现跨项目或未登记派单，归属冲突";
  if(otherDirs.length && c.prepare(`SELECT 1 FROM messages m WHERE m.id IN (SELECT value FROM json_each(?))
    AND EXISTS(SELECT 1 FROM json_each(?) d WHERE instr(m.body,d.value||'/') OR
      instr(m.body||char(10),d.value||char(10)) OR instr(m.body,d.value||' ')) LIMIT 1`)
    .get(JSON.stringify([...known]),JSON.stringify(otherDirs)))return "原始派单涉及其他目录，归属冲突";
}

// 只存活动依据。查看、未读、置顶等保护标志的解除不算复工。
export function activity(chat,signal){
  const sample=typeof signal?.contextAt==="number"?signal.contextAt:Date.parse(signal?.contextAt);
  return {
    at:chat.lastActivityAt,turn:chat.lastTurn?.at,ended:signal?.ended,closed:chat.closed,
    rounds:signal?.rounds,calls:signal?.calls,sample:Number.isFinite(sample)?sample:null,
    working:live(signal) || chat.working===true
  };
}

export function activityState(base,chat,signal){
  if(!base)return "unknown";
  const current=activity(chat||{},signal);
  if((base.closed && current.closed===false) || (!base.working && current.working))return "changed";
  let uncertain=false;
  for(const key of ["at","turn","ended","rounds","calls","sample"]){
    const expected=key==="at" ? base.closeTagAt??base.at : base[key];
    if(!Number.isFinite(expected))continue;
    if(current[key]>expected)return "changed";
    if(current[key]!==expected)uncertain=true;
  }
  if(uncertain || !Number.isFinite(base.at) || !Number.isFinite(base.sample) ||
     !Number.isFinite(base.rounds) || typeof current.closed!=="boolean" ||
     current.working || chat.lastTurn?.state!=="settled" || !measured({...chat,lastActivityAt:base.at},signal))return "unknown";
  return "quiet";
}
