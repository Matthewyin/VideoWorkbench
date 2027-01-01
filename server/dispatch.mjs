import {changedFilm,exception} from "./room-policy.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { receiptConflict } from "./orca-bridge.mjs";
import { boundary, hasFlight, readState, waiting, waitKind, switchBlocked, writeHandoff } from "./handoff.mjs";

export const limits = {
  项目经理: [80000, 120000, 80, 3],
  规划设计: [120000, 180000, 100, 2],
  执行: [120000, 200000, 120, 2],
  审核: [60000, 100000, 60, 3],
  审美: [80000, 120000, 60, 2],
};
const pm = "项目经理";
const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const validSession = s => /^orca_session_id:[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(s);
const validKey = k => typeof k === "string" && /^[\p{L}\d_.:-]{1,100}$/u.test(k);
const locked = j => ["sending", "unknown", "delivered"].includes(j.status);
const active = j => locked(j) || j.status === "running";
const flight = j => ["generation", "upload", "render"].includes(j.status);
function idOf(p) {
  let dir = path.resolve(p.paths.main);
  const tail = [];
  while (!fs.existsSync(dir) && dir !== path.dirname(dir)) {
    tail.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  return hash([p.slug, path.join(fs.realpathSync(dir), ...tail)]);
}
function carbon(model, effort, possible = true) {
  if (!model || /(?:^|[/.:_-])(default|unknown)$/i.test(model)) return possible;
  return /carbon/i.test(model) && !/^(low|medium)$/i.test(effort);
}
const validReceipt = id => typeof id === "string" && /^[A-Za-z0-9_-]{6,100}$/.test(id) &&
  !/pending|reject|placeholder|unknown|mock|test|todo|false|denied|example|dummy|^0+$/i.test(id);
const off = "尚未核实 Orca 发件权限和回执，自动派发与恢复已关闭";
const live = signal => ["working", "running", "pending"].includes(signal?.state);
const fail = (message, status = 409) => { throw Object.assign(Error(message), { dispatchStatus: status }); };
const time = () => new Date().toISOString();

export function pressure(role, usage = {}, changed = false) {
  const [warn, max, turns] = limits[role];
  if (changed) return "批次变更";
  if (usage.context >= max) return "上下文到限";
  if (usage.rounds >= turns) return "轮次到限";
  if (usage.context >= warn) return "准备交接";
  return usage.context == null ? "按轮次和阶段" : "可增量复用";
}

const rotate = reason => ["独立盲审","独立并行","读图额度不足","会话不可用","批次变更", "上下文到限", "轮次到限"].includes(reason);

function step(job, status, reason) {
  if (job.status === status && job.reason === reason) return;
  job.status = status;
  job.reason = reason;
  job.history.push({ at: time(), status, reason });
}

// 一次项目级等待只能有一个恢复入口。旧消息保留原回执，核验后指向同一个父单。
function mergeWait(jobs, key, session, kind, explicit) {
  if (!session) return;
  const own = jobs.filter(j => j.via!=="native399" && j.key === key && j.role === pm && j.session === session);
  const resumed = own.findLast(j => j.resumeOf && own.some(p => p.id===j.resumeOf && p.next===j.id));
  const group = [];
  for (const j of own) {
    if (!flight(j) && !["approval","ready"].includes(j.status) && !(kind && j.status==="running" && !j.waitAtSend)) continue;
    // 兼容旧版在同一次恢复后遗留的第二张待恢复单，不能再次消费。
    if (!j.waitOwner && resumed && j.started < resumed.started) {
      j.next = resumed.id;
      step(j,"transferred","同一次等待已恢复，原回执保留");
    } else group.push(j);
  }
  if (!group.length) return;
  group.sort((a,b)=>a.started-b.started);
  const parent = group.findLast(j => j.status === "ready") || explicit ||
    group.findLast(j => j.waitOwner === j.id) || group.at(-1);
  const cycle = parent.waitOwner || parent.id;
  parent.waitOwner = cycle;
  if (parent.status === "running") step(parent,kind,"项目进入等待");
  for (const j of group) {
    if (j === parent || (j.waitOwner && j.waitOwner !== cycle)) continue;
    j.waitOwner = cycle;
    j.next = parent.id;
    step(j,"transferred","同一次等待已合并，原回执保留");
  }
}

function readSlots(jobs, projects, read) {
  const slots = new Map();
  for (const p of projects) {
    const sid=p.orca?.sessionId;
    if (!sid || p.readOnlyLegacy || p.cachedOffline || !jobs.some(j=>j.role===pm && j.session===sid)) continue;
    const wait=waitKind(readState(p));
    mergeWait(jobs,idOf(p),sid,wait && !live(read(sid)) ? wait : null);
  }
  for (const j of jobs.filter(active)) {
    const signal = j.session && read(j.session);
    if (j.via==="native399" && j.role===pm && j.status==="running" && signal?.state==="completed") continue;
    if (j.via!=="native399" && j.role === pm && j.status === "running" && signal?.ended >= j.started && !live(signal)) {
      step(j, "done", "Orca 本轮已结束");
      continue;
    }
    const heavy = carbon(signal?.modelId || j.model?.modelId, signal?.effort ?? j.model?.effort,
      Boolean(j.carbon || signal?.provider === "antigravity"));
    slots.set(j.session || j.id, { role: j.role, carbon: heavy });
  }
  for (const p of projects) {
    if (p.readOnlyLegacy || p.cachedOffline) continue;
    const sid = p.orca?.sessionId;

    const state = readState(p);
    if (sid && state) {
      const signal = read(sid);
      const current = jobs.findLast(j => j.session === sid && j.role === pm);
      if (live(signal) && !waiting(state) && !(current && (flight(current) || current.status === "approval"))) {
        slots.set(sid, { role: pm, carbon: carbon(signal.modelId || p.orca.modelId, signal.effort || p.orca.effort) });
      }
    }
    for (const a of state?.agents || []) {
      if (!Object.hasOwn(limits, a.role) || !["working", "running"].includes(a.status)) continue;
      if (a.sessionId && slots.has(a.sessionId)) continue;
      slots.set(a.sessionId || hash([p.slug, a.role, a.taskId || a.stage]), { role: a.role, carbon: carbon(a.modelId || a.model, a.effort, a.role !== "审核" || a.agent === "antigravity") });
    }
  }
  return slots;
}

function full(slots, role, heavy, existing) {
  const others = [...slots].filter(([id]) => id !== existing).map(([, row]) => row);
  if (heavy && others.some(r => r.carbon)) return "Carbon 高强度名额已满";
  if (others.filter(r => r.role === role).length >= limits[role][3]) return role + "名额已满";
}

function checkRoute(session, key, ledger, projects, role = pm) {
  if (!validSession(session)) return false;
  if (ledger.jobs.some(j => (j.session === session || j.previous === session || j.candidate === session) &&
      (j.key !== key || j.role !== role))) return false;
  return !projects.some(p => {
    const state = readState(p);
    const owners = [...(p.agents || []), ...(state?.agents || [])]
      .filter(a => a.sessionId === session).map(a => a.role);
    if ([p.orca?.sessionId, state?.orca?.sessionId, state?.orca?.pmSessionId].includes(session)) owners.push(pm);
    return owners.length && (idOf(p) !== key || owners.some(r => r !== role));
  });
}

export function createDispatch({ db, bridge, signer, usage, projects, changed, managed = false, owner = null, rooms = null }) {
  const busy = new Set();
  const cached = new Map();
  function read(sid) {
    if (!sid) return {};
    const old = cached.get(sid);
    if (old && old.until > Date.now()) return old.value;
    const value = usage(sid);
    cached.set(sid, { value, until: Date.now() + 4000 });
    return value;
  }
  function update(id, fn) {
    return db.updateLedger(l => fn(l.jobs.find(j => j.id === id), l));
  }
  function inventory(l, list) {
    return readSlots(l.jobs, list, read);
  }
  function record(l, p, role, id, props) {
    const job = { key: idOf(p), slug: p.slug, id, role, history: [], ...props };
    l.jobs.push(job);
    return job;
  }
  function stop(l, key) {
    return Object.values(l.stops[key] || {}).some(n => n >= 2);
  }
  function snapshot(p, state, reason) {
    const key = idOf(p);
    const l = db.getKv("dispatch_ledger", { jobs: [], stops: {} });
    writeHandoff(p, state, l.jobs.filter(j => j.key === key), l.stops[key] || {}, reason);
  }
  function retireWaits(ledger, job) {
    if (job.resumeOf) {
      const parent = ledger.jobs.find(j=>j.key===job.key && j.id===job.resumeOf && j.status==="ready");
      if (parent) {parent.next=job.id;step(parent,"transferred","已核实并恢复，旧通道仅收回执");}
    }
    if (!["approve","select_option","resume_handoff","unblock","reject","handoff"].includes(job.kind)) return;
    for (const old of ledger.jobs) {
      if (old.key !== job.key || old.role !== pm || old.session !== job.previous || old.status !== "approval") continue;
      old.next = job.id;
      step(old, "transferred", "门禁决定已转交，旧通道仅收回执");
    }
  }
  function finish(id, ok) {
    busy.delete(id);
    update(id, (j,l) => {
      if (ok) {
        retireWaits(l,j);
        delete j.approval;
        delete j.init;
        delete j.gate;
        j.waitAtSend = false;
        if (j.kind === "handoff") step(j,"done","空聊交接完成，未发送执行指令");
      }
      if (j.status === "delivered") step(j, ok ? "running" : "unknown", ok ? "已受理" : "落盘待核对");
    });
  }
  function bindingConflict(p, state) {
    const entry = db.getSession(p.slug);
    const session = p.orca?.sessionId;
    if (entry?.projectPath && idOf({slug:p.slug,paths:{main:entry.projectPath}}) !== idOf(p)) return true;
    const items = new Set();
    for (const source of [entry, state?.orca, p.orca]) {
      if (!source) continue;
      for (const id of [source.sessionId, source.pmSessionId]) if (id && id !== session) return true;
      for (const id of [source.chatId, source.pmChatId]) {
        if (id && (!session || String(id).replace(/^orca_session_id:/,"") !== session.split(":").at(-1))) return true;
      }
      for (const id of [source.itemId, source.pmItemId]) if (id != null) items.add(String(id));
    }
    return items.size > 1 || Boolean(session && db.listSessions().some(s=>s.slug!==p.slug && s.sessionId===session));
  }

  function stopSender(job,result) {
    job.refusal=result.refusal;
    delete job.request;
    step(job,"paused",result.error);
  }

  function canInspect(p) {
    const key = idOf(p);
    const state = readState(p);
    if (!state || bindingConflict(p,state) || waiting(state) || hasFlight(state)) return false;
    return db.updateLedger(l => !stop(l, key) && !l.jobs.some(j => j.key === key && (j.refusal || locked(j) || flight(j) || j.status === "approval")) &&
      checkRoute(p.orca?.sessionId, key, l, projects()));
  }

  async function manager(p, { kind, text, launch, body = {}, response, attempt, approval }) {
    const key = idOf(p);
    const creating = kind === "launch";
    const blank = kind === "handoff";
    const state = creating ? {} : readState(p);
    if (!state || p.cachedOffline || p.readOnlyLegacy) fail("项目离线或旁路状态不可靠，已暂停");
    const session = p.orca?.sessionId;
    const list = projects();
    const signal = session ? usage(session) : {};
    if (session) cached.set(session, { value: signal, until: Date.now() + 4000 });
    const scope = boundary(state);
    if (kind === "auto" && !managed) fail(off);
    if (body.eventId !== undefined && !validKey(body.eventId)) fail("事件号有误", 400);
    const issue = hash(body.issueId || body.scope || "");
    if (body.issueId !== undefined && !validKey(body.issueId)) fail("问题编号有误", 400);
    const id = hash([key, kind, body.eventId || [body.gateId, body.reviewId, body.version, body.signature, body.scope, text || launch?.prompt, attempt,
      kind === "auto" && [session, signal.ended], kind === "switch" && [launch.hostId, launch.modelId, launch.effort]]]);
    const job = db.updateLedger(l => {
      const slots = inventory(l, list);
      const own = l.jobs.filter(j => j.key === key);
      if (own.some(x=>x.via==="native399" && x.role===pm && x.status!=="cancelled")) fail("原生项目请由 Home 核对原主控侧聊，禁止服务代发");
      const prior = own.findLast(j => j.id === id);
      if (prior && !["failed", "paused", "queued", "manual"].includes(prior.status)) fail("该事件已登记，未重复派发");
      if (!creating && bindingConflict(p,state)) fail("主控路由冲突，请核对项目绑定");
      const previous = own.findLast(j => j.role === pm && j.session === session && !["failed", "queued", "paused"].includes(j.status));
      const reason = pressure(pm, signal, changedFilm(previous?.scope,scope,signal));
      const fresh = launch || rotate(reason);
      if (((fresh && !launch) || kind==="auto") && own.some(j=>j.refusal)) fail("服务发件身份未核实，已停止派发");
      const model = launch || { ...p.orca, modelId: signal.modelId || p.orca?.modelId, effort: signal.effort || p.orca?.effort };
      if (!launch && signal.provider && p.orca?.hostId && signal.provider !== p.orca.hostId) fail("原会话宿主与绑定不一致，请核对");
      const heavy = carbon(model.modelId, model.effort, (model.hostId || signal.provider) !== "codex");
      const j = prior || record(l, p, pm, id, {});
      Object.assign(j, { scope, previous: session, carbon: heavy, started: Date.now(), waitAtSend: waiting(state), kind });
      const deny = (msg, status = "paused") => { step(j, status, msg); return j; };
      if (own.some(x => locked(x))) return deny("请先核对未结派单");
      if (stop(l, key) || state.budgets?.twoStrikeAlerts?.length) return deny("连续两次打回，等待人工裁定");
      if (creating && own.some(x => x !== j && x.kind === "launch" && x.session)) return deny("当前项目已存在立项回执");
      if (!creating && session && !checkRoute(session, key, l, list)) return deny("会话路由冲突，等待核对");
      const ready = own.findLast(x=>x.role===pm && x.status==="ready");
      const requested = body.resumeOf && own.find(x=>x.id===body.resumeOf && x.role===pm);
      if (body.resumeOf && (!ready || !requested || kind !== "retry" ||
          (ready.id !== requested.id && (!requested.waitOwner || requested.waitOwner !== ready.id)))) return deny("原任务不可恢复或已转交");
      if (kind==="retry" && !ready && previous?.resumeOf && active(previous)) return deny("本次等待已恢复，尚未核实本轮结束");
      if (ready && kind !== "retry" && !blank) return deny("请先按原任务手动恢复或结单");
      if (kind === "retry" && ready) j.resumeOf=ready.id;
      if (kind === "switch" && switchBlocked(state,p.pendingGates)) return deny("待审批期间禁止换模续跑，可在本机交接至空聊");
      if (blank && (!validSession(session) || body.sessionId !== session || !rotate(reason) ||
          db.getSession(p.slug)?.sessionId !== session || !model.hostId || !model.modelId || !model.effort ||
          !db.getSession(p.slug)?.projectPath || idOf({slug:p.slug,paths:{main:db.getSession(p.slug).projectPath}})!==key ||
          (signal.provider && signal.provider!==model.hostId) || (previous && active(previous)))) return deny("仅允许在原主控已停稳且到限或跨阶段时按原配置交接");
      if (hasFlight(state)) return deny("项目有在途工作，核实前禁止执行");
      if (kind === "reject" && body.reviewId && own.some(x => x !== j && x.review === hash([body.scope,body.reviewId]) && x.kind === "reject" && x.session)) return deny("该送审批次已处理");
      if (body.reviewId) j.review = hash([body.scope,body.reviewId]);
      if (kind === "reject" && l.stops[key]?.[issue] >= 1) {
        l.stops[key][issue]++;
        j.issue = issue;
        return deny("同一问题已打回两次，保留门禁等待人工裁定", "rejected");
      }
      if (own.some(x => flight(x) || (x.status === "approval" && !blank && !["approve","select_option","unblock","resume_handoff","reject"].includes(kind)))) return deny("在途或待审批任务尚未核清");
      if (kind === "message" && (waiting(state) || p.pendingGates?.length || hasFlight(state))) return deny("请先处理当前门禁或核销在途任务");
      if (["auto", "retry"].includes(kind) && (p.pendingGates?.length || waiting(state))) return deny("等待审批或外部任务，禁止直接恢复");
      if ((fresh || ["auto", "retry"].includes(kind)) && !creating &&
        (live(signal) || hasFlight(state) || own.some(x => x.role !== pm && (active(x) || flight(x))))) return deny("在途任务尚未核清，保留旧回执通道");
      if (fresh && !launch && !managed) return deny(off);
      if (fresh && !launch && (!db.getSession(p.slug) || db.getSession(p.slug).sessionId !== session)) return deny("未受管会话，暂停自动切换");
      if (fresh && !launch && (!model.hostId || !model.modelId || model.modelId === "default" || !model.effort)) return deny("缺少原模型或推理强度，暂停交接");
      if (fresh && !launch && previous && active(previous) && !(signal.ended >= previous.started)) return deny("旧会话尚未确认结束，请先核对回执");
      const cap = full(slots, pm, heavy, fresh ? null : session);
      if (cap) return deny(cap + "，请在释放后手动重试", "manual");
      for (const old of own) {
        if (old !== j && old.role === pm && ["manual","queued"].includes(old.status)) step(old, "cancelled", "已重新提交");
      }
      j.rotate = Boolean(fresh);
      j.model = { hostId: model.hostId, modelId: model.modelId, effort: model.effort };
      j.issue = issue;
      j.mode = model.mode || p.orca?.mode;
      j.init = launch?.init;
      j.gate = state.pendingGate || null;
      j.via = launch ? "launch" : fresh ? "bot" : "send";
      j.approval = approval;
      step(j, "sending", launch ? creating ? "新片立项" : "手动接力" : reason);
      return j;
    });
    if (job.status !== "sending") {
      changed();
      fail(job.reason);
    }
    busy.add(id);
    if (launch && !creating) {
      const selector = await bridge.handoffWorkspace(p.paths.main,session,signal.workspaceId);
      if (!selector) {
        busy.delete(id);
        update(id,j=>step(j,"paused","无法核实原会话工作区，未启动新会话"));
        fail("无法核实原会话工作区，未启动新会话");
      }
      launch = {...launch,verifiedWorktree:selector};
    }
    try {
      if (((job.rotate && !launch) || kind === "auto") && !await verifyOwner(p)) {
        update(id, j => step(j, "paused", "项目经理、侧聊、事项或项目归属未核实"));
        busy.delete(id);
        return { ok: false, error: "项目经理、侧聊、事项或项目归属未核实" };
      }
      const latest = !creating && readState(p);
      if ((job.rotate || kind === "auto") && !creating && (!latest || bindingConflict(p,latest) || boundary(latest) !== scope || live(usage(session)) ||
          hasFlight(latest) || JSON.stringify(latest.pendingGate) !== JSON.stringify(state.pendingGate))) {
        update(id, j => step(j, "paused", "交接前状态变化，等待复核"));
        busy.delete(id);
        return { ok:false, error:"交接前状态变化，等待复核" };
      }
      if (job.rotate && !creating) snapshot(p, state, job.reason);
      const args = launch || {
        ...job.model, mode: p.orca.mode, worktreePath: path.dirname(p.paths.main),
        targetKind: p.skill === "scenic-history-video" ? "travel" : "video",
        prompt: [`接力项目 ${p.slug}，目录 ${p.paths.main}。先核对 HANDOFF.md、.workbench/state.json 和 reviews/ 原签批。`,
          "只继续未结部分，严禁重复派单、扣费或绕过审批。保留旧回执通道，落签前不得执行门禁后操作。", text].join("\n"),
      };
      const emptyChat = !job.rotate && db.getKv("dispatch_ledger").jobs.findLast(x=>x.session===session && x.role===pm)?.kind === "handoff";
      const message = emptyChat ? ["接力项目 "+p.slug+"，目录 "+p.paths.main+"，先核对 HANDOFF.md、原签批和预算，严禁重复派单或扣费。",text].join("\n") : text;
      const beforeLaunch = () => {
        if (creating) return !db.getSession(p.slug);
        const now = readState(p);
        return now && !bindingConflict(p,now) && !hasFlight(now) && boundary(now)===scope &&
          JSON.stringify(now.pendingGate)===JSON.stringify(state.pendingGate) && !live(usage(session));
      };
      const result = launch ? await bridge.launchSession({...args,creating,beforeLaunch}) : job.rotate ?
        await bridge.sendManager({...args,from:session,title:p.title || p.slug,id}) : await bridge.sendMessage(session,message);
      if (result.refusal) {
        busy.delete(id);
        update(id,j=>stopSender(j,result));
        return result;
      }
      if (result.blocked) {
        busy.delete(id);
        update(id,j=>step(j,"paused",result.error));
        return result;
      }
      const target = job.rotate ? result.sessionId : session;
      const receipt = result.receiptId || result.raw?.result?.receipt?.requestId ||
        result.raw?.result?.requestId || result.raw?.error?.data?.requestId || result.raw?.error?.requestId;
      if (result.evidence) update(id,j=>{j.sendEvidence=result.evidence; j.receiptId=receipt;});
      const structured = launch && result.raw?.result?.outcome?.kind==="structured";
      const launchJob = job.rotate && update(id, j => {
        j.botId = result.botId;
        j.launchWorkspace = result.launchWorkspace;
        j.chatAck = (structured ? Boolean(j.launchWorkspace) : result.raw?.result?.outcome?.kind === "chat") &&
          validSession(target) && result.chatId === target.split(":")[1];
        if (validSession(target)) j.candidate = target;
        j.itemId = result.itemId;
        if (receipt) j.receiptId = receipt;
        return j;
      });
      let ordinary = launchJob?.chatAck;
      if (structured && ordinary) {
        const proof = await bridge.verifyAgent(launchJob,target,receipt,usage(target,blank));
        if (proof.evidence?.conflict) update(id,j=>{j.waitEvidence=proof.evidence;});
        ordinary = proof.ok && beforeLaunch();
      }
      const validLaunch = structured || result.itemId == null ? ordinary : Number.isSafeInteger(result.itemId) && result.itemId > 0;
      const verified = !job.rotate || (validSession(target) && target !== session &&
        result.chatId === target.replace(/^orca_session_id:/, "") &&
        !db.listSessions().some(s => s.slug !== p.slug && ((result.itemId != null && s.itemId === result.itemId) || s.sessionId === target)) &&
        (launch ? validLaunch
          : Number.isSafeInteger(result.itemId) && result.itemId > 0 && result.itemId !== p.orca?.itemId && validReceipt(receipt)));
      if (!result.ok || result.evidence?.conflict || !verified || (!launch && !validReceipt(receipt))) {
        const code = result.raw?.error?.code || result.raw?.error;
        const proof = result.evidence;
        // 明确未受理且没有任何投递凭据时，允许保留原门禁重新提交。
        const bareError = !proof || (!proof.ok && !proof.requests.length && !proof.targets.length &&
          !proof.accepted.length && proof.statuses.every(s=>s===code));
        const refused = bareError && !receipt && !(job.rotate && validSession(target)) && !result.ok && !result.raw?.uncertain &&
          ["selector_not_found", "invalid_arguments", "agent_not_installed", "session_not_found", "delivery_refused"].includes(code);
        update(id, j => {
          if (receipt) j.receiptId = receipt;
          if (validSession(target) && job.rotate) j.candidate = target;
          j.itemId = result.itemId;
          const reason = receiptConflict(j.waitEvidence) ? "新会话身份与原工作区或配置冲突，已冻结" :
            result.evidence?.conflict ? "原始回执相互矛盾，已冻结" :
            result.evidence?.deliveries?.includes("admitted_queued") ? "仅入队，等待核实原请求" : "身份或发送结果不明，核对后再恢复";
          step(j, refused ? "failed" : "unknown", refused ? "明确拒绝" : reason);
        });
        busy.delete(id);
        return { ok: false, error: refused ? result.error : "身份或发送结果不明，核对后再恢复" };
      }
      cached.delete(target);
      update(id, (j, l) => {
        if (!checkRoute(target, key, l, list) || (job.rotate && l.jobs.some(x => x.session === target))) {
          throw Error("新会话已由其他任务绑定");
        }
        j.session = target;
        delete j.candidate;
        j.receiptId = receipt;
        j.itemId = result.itemId;
        if (kind === "reject") (l.stops[key] ||= {})[issue] = 1;
        step(j, "delivered", "等待本地落盘");
      });
      if (blank) await saveManual(p,job,target,state.pendingGate || null);
      if (job.rotate && !creating && !launch && !(response && ["approve","reject","select_option","unblock","resume_handoff"].includes(kind))) {
        const binding = { ...job.model, mode: p.orca.mode, sessionId: target, chatId: result.chatId, itemId: result.itemId };
        const patched = await signer.patchState(p.paths.main, { orca: { ...binding, previousSessionId: session,
          ...(state.orca?.pmSessionId ? { pmSessionId: target, pmChatId: result.chatId, pmItemId: result.itemId } : {}) } }, { session: state.orca?.pmSessionId || state.orca?.sessionId });
        if (!patched.ok) throw Error("新会话已受理，绑定落盘失败");
        db.upsertSession({ ...binding, slug: p.slug, projectPath: p.paths.main, skill: p.skill });
        changed();
      }
      if (response) {
        if (response.destroyed) throw Error("回执传递中断，等待核实");
        response.once("close", () => { if (busy.has(id)) finish(id, false); });
        response.once("finish", () => {
          const ok = response.statusCode < 400;
          finish(id, ok);
          if (ok && kind === "approve") db.updateLedger(l => { if (l.stops[key]) l.stops[key][issue] = 0; });
        });
      } else finish(id, true);
      return { ok: true, sessionId: target, chatId: result.chatId, itemId: result.itemId, receiptId: receipt, id, binding: job.rotate && !launch ? { ...job.model, mode:p.orca.mode, sessionId:target, chatId:result.chatId, itemId:result.itemId } : null };
    } catch {
      busy.delete(id);
      update(id, j => step(j, "unknown", "交接中断，请核对回执及落盘状态"));
      fail("交接中断，请核对回执及落盘状态");
    }
  }

  async function saveManual(p,job,sessionId,gate) {
    const binding={...job.model,mode:job.mode,sessionId,chatId:sessionId.split(":")[1],itemId:job.itemId ?? null};
    const state=readState(p);
    const old=state?.orca?.pmSessionId || state?.orca?.sessionId;
    const partial = old===sessionId && state?.orca.previousSessionId===job.previous && p.orca?.sessionId===job.previous;
    const conflict = partial ? bindingConflict(p,{}) ||
      [state.orca.sessionId,state.orca.pmSessionId].some(id=>id && id!==sessionId) ||
      [state.orca.chatId,state.orca.pmChatId].some(id=>id && id!==binding.chatId) :
      bindingConflict(p,state);
    if (!state || conflict || hasFlight(state) || boundary(state)!==job.scope || JSON.stringify(state.pendingGate || null)!==JSON.stringify(gate) ||
        (old !== job.previous && old !== sessionId)) fail("原门禁、在途或绑定已变化，保留回执等待核对");
    if (old !== sessionId) {
      const orca={...binding,previousSessionId:old,...(state.orca?.pmSessionId ? {pmSessionId:sessionId,pmChatId:binding.chatId,pmItemId:binding.itemId}:{})};
      const patched=await signer.patchState(p.paths.main,{orca},{gate,session:old});
      if(!patched.ok) fail("换绑未落盘，请按原回执核销");
    }
    db.upsertSession({...binding,slug:p.slug,projectPath:p.paths.main,skill:p.skill});
    changed();
  }

  function boundOwner(p) {
    const entry=db.getSession(p.slug);
    const disk=readState(p)?.orca;
    if (!entry || !disk || bindingConflict(p,{orca:disk}) || (disk.pmSessionId || disk.sessionId)!==entry.sessionId ||
        (disk.pmItemId ?? disk.itemId)!==entry.itemId || entry.sessionId!==p.orca.sessionId ||
        !Number.isSafeInteger(entry.itemId) || entry.itemId<=0 || entry.itemId!==p.orca.itemId ||
        !entry.projectPath || idOf({slug:p.slug,paths:{main:entry.projectPath}})!==idOf(p)) return false;
    if (owner && (entry.mode!=="pm" || p.orca.mode!=="pm" || (disk.mode!=null && disk.mode!=="pm") ||
        entry.itemId!==owner.itemId || entry.hostId!==p.orca.hostId || (disk.hostId && disk.hostId!==entry.hostId))) return false;
    return !db.listSessions().some(b=>b.slug!==p.slug && (b.sessionId===entry.sessionId || b.itemId===entry.itemId));
  }

  // 不能用界面已合并的短名列表证明项目归属。每次写入事务都重读目录及离线绑定。
  function ownerRoutes(p,l,target,role) {
    if (!boundOwner(p)) return false;
    const key=idOf(p), from=p.orca.sessionId;
    const dirs=owner.directories();
    const matches=dirs.filter(d=>d.slug===p.slug);
    if (matches.length!==1 || idOf(matches[0])!==key) return false;
    const all=[...projects(),...dirs];
    const present=new Set(dirs.map(idOf));
    for (const {detail} of db.getCachedProjects()) {
      if (!detail?.paths?.main || present.has(idOf(detail))) continue;
      if (detail.slug===p.slug) return false;
      all.push({...detail,cachedOffline:true});
    }
    const owns=(record,sid)=>sid && [record?.sessionId,record?.pmSessionId,record?.chatId,record?.pmChatId]
      .some(v=>v && String(v).replace(/^orca_session_id:/,"")===sid.split(":").at(-1));
    const collides=(record,other)=>owns(record,target) || (other && (owns(record,from) ||
      [record?.itemId,record?.pmItemId].some(v=>String(v)===String(owner.itemId))));
    if (db.listSessions().some(b=>collides(b,b.slug!==p.slug))) return false;
    if (all.some(d=>collides(d.orca,idOf(d)!==key) || collides(readState(d)?.orca,idOf(d)!==key))) return false;
    return checkRoute(from,key,l,all) && (!target || checkRoute(target,key,l,all,role));
  }

  async function verifyOwner(p) {
    if (!boundOwner(p)) return false;
    if (owner && !ownerRoutes(p,db.getKv("dispatch_ledger",{jobs:[]}))) return false;
    return bridge.verifyPm(p,p.orca.sessionId,p.orca.itemId);
  }

  async function specialist(p, body, queuedId) {
    if (!managed && !owner) fail(off);
    const { role, taskId, version, stage, batch, summary, resumeOf } = body;
    if (typeof role !== "string" || !Object.hasOwn(limits, role) || role === pm || ![taskId, version, stage, batch].every(validKey) ||
        typeof summary !== "string" || !summary.trim() || summary.length > 1200) fail("需要岗位、任务号、版本、阶段、批次与交接摘要", 400);
    exception(body,[]);
    if (!await verifyOwner(p)) fail("主控路由或项目事项未核实");
    const state = readState(p);
    if (!state) fail("旁路状态不可用");
    const key = idOf(p);
    const id = hash([key, taskId]);
    const list = projects();
    const scope = boundary(state, body);
    const from = p.orca?.sessionId;
    if (owner) {
      if (!validSession(from) || p.orca.itemId!==owner.itemId ||
          Object.keys(body).some(k=>!["role","taskId","stage","version","batch","summary","resumeOf","blind","images","parallel","independentScope","resource"].includes(k)) ||
          (resumeOf!=null && !validKey(resumeOf))) fail("派单字段或事项不符");
      await owner.identity(p);
      const [major,phase,currentBatch]=JSON.parse(scope);
      if (major!==version || phase!==stage || currentBatch!==batch || rotate(pressure(pm,usage(from)))) fail("原批次或主控已到交接边界");
    }
    const job = db.updateLedger(l => {
      const prior = l.jobs.find(j => j.id === id);
      if ((prior?.via==="pm-self" && !owner) || (prior && owner && (!queuedId || prior.via!=="pm-self" ||
          prior.ownerItem!==owner.itemId || prior.status!=="queued" || queuedId!==id || hash(prior.request)!==hash(body)))) fail("原单已登记或领取条件变化");
      if (prior && !(queuedId && prior.status === "queued") && !(prior.status === "paused" && prior.scope === scope && prior.role === role)) fail("任务号已登记，未重复派发");
      const own = l.jobs.filter(j => j.key === key);
      if (own.some(x=>x.via==="native399")) fail("已登记原生通道，请由主控本人预检");
      if (!owner && own.some(x=>x.via==="pm-self")) fail("该项目须由主控本人领取派单");
      if (own.some(j=>j.refusal)) {
        if (queuedId && prior) {
          delete prior.request;
          step(prior,"paused","服务发件身份未核实，已停止派发");
          return prior;
        }
        fail("服务发件身份未核实，已停止派发");
      }
      const slots = inventory(l, list);
      const j = prior || record(l, p, role, id, { scope, to: from, taskId, resumeOf });
      if (owner) Object.assign(j,{via:"pm-self",ownerItem:owner.itemId});
      const deny = (msg, status = "paused") => {
        step(j, status, msg);
        if (status === "queued") {
          j.request = { ...body };
        } else delete j.request;
        return j;
      };
      const boundSession = state.orca?.pmSessionId || state.orca?.sessionId;
      if (bindingConflict(p,state) || scope !== j.scope || from !== j.to || (boundSession && from !== boundSession) || !checkRoute(from, key, l, list) ||
        db.getSession(p.slug)?.sessionId !== from) return deny("主控路由或批次未核实，请人工确认");
      if (waiting(state) || p.pendingGates?.length || hasFlight(state) || stop(l, key) || state.budgets?.twoStrikeAlerts?.length ||
        own.some(x => locked(x) || (x.role === pm && (flight(x) || x.status === "approval")))) return deny("等待签批、在途核销或人工裁定");
      const parent = own.find(x => x.id === resumeOf);
      if (own.some(x => x.role === role && x.status === "ready" && !x.next && x !== parent)) return deny("已有待恢复任务，请绑定原任务号");
      if (resumeOf && (!parent || parent.role !== role || changedFilm(parent.scope,scope,usage(parent.session)) || parent.status !== "ready" || parent.next)) return deny("未收到可恢复回执或已续派");
      if (own.some(x => x.role === role && ((active(x) && !(body.parallel && x.status==="running" && x.independentScope!==body.independentScope)) || flight(x) || x.status === "approval"))) return deny("同批仍有在途任务");
      const previous = own.findLast(x => x.role === role && x.session && !x.parallel);
      const signal = previous ? usage(previous.session) : {};
      const reason = exception(body,own,previous) || (signal?.state==="closed" || signal?.state==="unavailable" ? "会话不可用" : null) || pressure(role, signal, Boolean(previous && (changedFilm(previous.scope,scope,signal) ||
        (owner && (previous.to!==from || previous.ownerItem!==owner.itemId || previous.via!=="pm-self")))));
      if (previous && live(signal) && !body.parallel) return deny("旧侧聊仍在推进，请等待安全停点");
      const reuse = previous && !rotate(reason) && ["done", "ready", "rejected"].includes(previous.status);
      if (owner && !ownerRoutes(p,l,reuse ? previous.session : null,role)) fail("项目或收件会话归属冲突");
      if (reuse && !checkRoute(previous.session, key, l, list, role)) return deny("旧侧聊存在路由冲突");
      // 新侧聊沿用岗位默认配置。未知的 Antigravity 路由先保守预留 Carbon 名额。
      j.carbon = carbon(reuse ? signal.modelId : null, signal.effort, role !== "审核" || signal.provider === "antigravity");
      const cap = full(slots, role, j.carbon);
      if (cap) return deny(cap, "queued");
      if (parent) { parent.next = id; step(parent, "transferred", "已续派，旧通道仅收回执"); }
      j.images=body.images??0; j.parallel=body.parallel; j.independentScope=body.independentScope; j.blind=body.blind;
      j.previous = previous?.session;
      j.rotate = !reuse;
      j.started = Date.now();
      delete j.request;
      step(j, "sending", !previous ? "首派" : reason);
      return j;
    });
    if (job.status === "queued") return { ok: true, id, status: job.status };
    if (job.status !== "sending") { changed(); fail(job.reason); }
    return owner ? owner.exclusive(id,submit) : submit();

    async function submit() {
      busy.add(id);
      let result;
      try {
        if (job.rotate) snapshot(p, state, job.reason);
        const args = { from, role, session: job.rotate ? null : job.previous, id, title: String(p.title || p.slug).replace(/[\[\]\r\n]/g," ").trim().slice(0,80) || p.slug,
          prompt: [`项目 ${p.slug}，目录 ${p.paths.main}，版本 ${version}，阶段 ${stage}，批次 ${batch}，任务 ${taskId}。`,
            "核对项目 HANDOFF.md 和原签批，只做本次增量。禁止重复提交、扣费或越过审批。按本消息原路回复，保留任务号。",
            ...(role==="审美"?["本单最多读取 "+job.images+" 张，超出先交接。"]:[]),
            ...(job.blind?["独立盲审，不读取旧结论。"]:[]),summary].join("\n") };
        if (owner) {
          const previous=db.getKv("dispatch_ledger").jobs.findLast(x=>x.key===key && x.role===role && x.session && !x.parallel);
          result=await owner.send(p,job,args,previous,proof=>update(id,(j,l)=>{
            const now=readState(p);
            const current=db.getSession(p.slug);
            const other=l.jobs.filter(x=>x.key===key && x.id!==id);
            const last=previous && usage(previous.session);
            const stale=last && !body.parallel && (live(last) || (!j.rotate && (rotate(pressure(role,last)) || !checkRoute(previous.session,key,l,list,role))));
            if (!ownerRoutes(p,l,j.rotate ? null : j.previous,role) || j.status!=="sending" || j.subject || !now || hash(now)!==hash(state) ||
                bindingConflict(p,now) || current?.sessionId!==from || current.itemId!==j.ownerItem ||
                db.listSessions().some(b=>b.slug!==p.slug && (b.sessionId===from || b.itemId===j.ownerItem)) ||
                !checkRoute(from,key,l,list) || stop(l,key) || waiting(now) || hasFlight(now) ||
                other.some(x=>locked(x) || (x.role===pm && (flight(x)||x.status==="approval"))) ||
                rotate(pressure(pm,usage(from))) || stale ||
                full(readSlots(l.jobs.filter(x=>x.id!==id),list,usage),role,j.carbon)) fail("发件前条件变化");
            Object.assign(j,proof);
          }),ack=>update(id,j=>{
            if (ack.receiptId) j.receiptId=ack.receiptId;
            if (ack.sessionId) j.candidate=ack.sessionId;
          }));
        } else result=await bridge.sendSpecialist(args);
      } catch {
        result = { ok: false };
      }
      busy.delete(id);
      const status = update(id, (j, l) => {
        if (owner && result.conflict) j.routeConflict=true;
        if (owner && j.status!=="sending") {
          if (j.routeConflict) step(j,"unknown","原始回包冲突，禁止恢复");
          return j.status;
        }
        if (owner && !j.subject && !result.ok) result.error="岗位路由不可用";
        if (owner && result.ok) {
          try {
            const row=owner.proof(j);
            if (row.id!==result.receiptId || row.target!==result.sessionId || row.sequence!==result.sequence) j.routeConflict=true;
            if (!ownerRoutes(p,l,row.target,role)) j.routeConflict=true;
            if (j.routeConflict) result.ok=false;
          } catch (err) {
            if (err.conflict) j.routeConflict=true;
            result.ok=false;
          }
        }
        if (result.receiptId) j.receiptId = result.receiptId;
        if (result.botId) j.botId = result.botId;
        if (validSession(result.sessionId) && !result.ok) j.candidate = result.sessionId;
        if (result.ok && result.receiptId && (!owner || (validReceipt(result.receiptId) &&
            !l.jobs.some(x=>x.id!==id && x.receiptId===result.receiptId) && !db.listSessions().some(b=>b.sessionId===result.sessionId))) &&
            checkRoute(result.sessionId, key, l, list, role) && result.sessionId !== from &&
            (job.rotate ? !l.jobs.some(x => x.session === result.sessionId) : result.sessionId === job.previous)) {
          j.session = result.sessionId;
          if (owner) delete j.candidate;
          if (result.sequence) l.mailCursor = Math.min(l.mailCursor ?? result.sequence, result.sequence);
          step(j, "running", "侧聊已受理");
        } else if (result.refusal || result.error === "岗位路由不可用") {
          const parent = l.jobs.find(x => x.next === id);
          if (parent) { delete parent.next; step(parent, "ready", "续派未投递"); }
          if (result.refusal) stopSender(j,result);
          else step(j, "paused", result.error);
        }
        else step(j, "unknown", "无法核实侧聊回执，请核对原路消息");
        return j.status;
      });
      changed();
      if (status !== "running") fail(result.refusal ? result.error : "侧聊路由或回执待核验，已暂停");
      return { ok: true, id, status };
    }
  }

  async function bindApproval(p, binding, gate, decision = { pendingGate:null, lastRejectedGate:null }) {
    const original = readState(p);
    if (!original || bindingConflict(p,original)) fail("主控路由冲突，保留门禁");
    const old = p.orca.sessionId;
    const patch = { ...decision, orca: { ...binding, previousSessionId: old,
      ...(original?.orca?.pmSessionId ? { pmSessionId: binding.sessionId, pmChatId: binding.chatId, pmItemId: binding.itemId } : {}) } };
    if (["needs_user","waiting_approval"].includes(original?.status)) patch.status = "running";
    if (["needs_user","waiting_approval"].includes(original?.tracks?.main?.status)) patch.tracks = { main: { status: "running" } };
    const result = await signer.patchState(p.paths.main, patch, { gate, session: old });
    if (!result.ok) fail("已收到批准回执，门禁或原绑定已变化，待人工核销");
    db.upsertSession({ ...binding, slug:p.slug, projectPath:p.paths.main, skill:p.skill });
    changed();
  }

  async function initProject(init,binding) {
    const {slug,stateDir,projectPath,skill}=init;
    const existing=readState({slug,paths:{main:stateDir}});
    if (existing && (existing.orca?.pmSessionId || existing.orca?.sessionId)!==binding.sessionId) fail("立项目录已被占用");
    if (!existing) {
      if (fs.existsSync(stateDir) && fs.readdirSync(stateDir).some(n=>n!==".DS_Store")) fail("立项目录已变化，请先核对");
      fs.mkdirSync(stateDir,{recursive:true});
      const initialized=await signer.initState({...init,...binding,projectDir:stateDir});
      if (!initialized.ok) fail("立项未落盘，请按原回执核销");
    }
    db.upsertSession({...binding,slug,projectPath,skill});
    changed();
  }

  function pendingStarts() {
    return (db.getKv("dispatch_ledger")?.jobs || []).filter(j=>j.kind==="launch" && locked(j) && j.init)
      .map(j=>({id:j.id,slug:j.slug,candidate:j.session || j.candidate,receiptId:j.receiptId,reason:j.reason}));
  }

  async function confirmStart(body) {
    const job=db.getKv("dispatch_ledger")?.jobs.find(j=>j.id===body.id && j.kind==="launch" && j.init && locked(j));
    if (!job) fail("没有待核对立项");
    const project={slug:job.slug,paths:{main:job.init.stateDir},orca:{}};
    if (job.key!==idOf(project)) fail("立项目录归属变化");
    if (body.action==="not_sent") return event(project,body);
    return confirm(project,body);
  }

  async function confirm(p, body) {
    const { id, sessionId, receiptId, eventId, result } = body;
    const key = idOf(p);
    const j = db.getKv("dispatch_ledger")?.jobs.find(x => x.key === key && x.id === id);
    if (!j || !validKey(eventId) || (!(j.via==="launch" && !j.receiptId && !receiptId) && !validReceipt(receiptId)) || !validSession(sessionId) ||
      !validKey(id) || typeof result !== "string" || !result.trim() || result.length > 300) fail("缺少核销证据");
    if (j.via==="native399" || j.via==="pm-self") fail("该单只允许主控本人核对原件");
    if (j.kind!=="launch" && !j.rotate && bindingConflict(p,readState(p))) fail("主控路由冲突");
    if (j.role !== pm) {
      if (!locked(j) || (j.candidate && j.candidate !== sessionId) || j.receiptId !== receiptId || !j.botId ||
          !await bridge.verifySpecialist(j,sessionId)) fail("原侧聊身份或原消息未核实");
      return event(p, body);
    }
    if (busy.has(id) || !locked(j) || (j.receiptId && j.receiptId !== receiptId) ||
        (j.session || j.candidate || (!j.rotate && j.previous)) !== sessionId) fail("无法匹配原始投递记录");
    const itemId = j.itemId ?? (!j.rotate ? p.orca.itemId : null);
    busy.add(id);
    try {
      const committed = j.rotate && j.session === sessionId && p.orca.sessionId === sessionId && p.orca.itemId === itemId &&
        db.getSession(p.slug)?.sessionId === sessionId;
      if (db.listSessions().some(b => b.slug !== p.slug && (b.sessionId === sessionId || (itemId != null && b.itemId === itemId))) ||
          !db.updateLedger(l => checkRoute(sessionId,key,l,projects()))) fail("原路由冲突");
      if (j.via==="bot") {
        if (!j.receiptId || (!committed && itemId === p.orca.itemId) || sessionId === j.previous ||
            !itemId || await bridge.verifyManagerMail(j,sessionId,receiptId)!==itemId) fail("原主控消息与事项不匹配");
      } else {
        const proof=await bridge.verifyAgent(j,sessionId,receiptId,j.launchWorkspace ? usage(sessionId,j.kind==="handoff") : undefined);
        const verified=update(id,job=>{
          // 在同一事务中检查原单和既有核验记录，失败终态不可被后来的成功覆盖。
          if (proof.evidence && !receiptConflict(job.waitEvidence)) job.waitEvidence=proof.evidence;
          const conflict=[job.sendEvidence,job.waitEvidence].find(receiptConflict);
          if (conflict) {
            conflict.conflict=true;
            step(job,"unknown","原单失败或回执冲突，已冻结");
            return false;
          }
          return locked(job) && proof.ok;
        });
        if (!verified) fail("未核实原聊天或请求，保持冻结");
      }
      if (j.kind==="launch") {
        const existing = db.getSession(p.slug);
        if((existing && existing.sessionId!==sessionId) || !j.init || j.init.stateDir!==p.paths.main) fail("立项记录不完整");
        await initProject(j.init,{...j.model,mode:j.mode,sessionId,chatId:sessionId.split(":")[1],itemId});
      } else if (j.via==="launch") {
        if (j.previous===sessionId || (p.orca.sessionId!==j.previous && !committed) || (j.previous && live(usage(j.previous)))) fail("原主控已变化");
        await saveManual(p,j,sessionId,j.gate);
      } else {
        const state = readState(p);
        if (!state || bindingConflict(p,state) || hasFlight(state) || boundary(state) !== j.scope || (!committed && p.orca.sessionId !== j.previous)) fail("原会话或阶段已变更，不能直接核销");
        const bound = state.orca?.pmSessionId || state.orca?.sessionId;
        if (bound && bound !== p.orca.sessionId) fail("磁盘与会话绑定不一致，须先核对");
        if (j.approval && !state.pendingGate && (committed || !j.rotate) && j.approval.gate) {
          const signed = await signer.verify({projectDir:p.paths.main,scope:j.approval.scope,signature:j.approval.signature});
          if (!signed.ok || signed.reference !== receiptId) fail("已落盘签批与原投递不符");
        } else if (j.approval) {
          const { scope, signature, gate, note } = j.approval;
          if (JSON.stringify(state.pendingGate || null) !== JSON.stringify(gate)) fail("原门禁已变更，不能补签");
          const signed = await signer.sign({ projectDir:p.paths.main, slug:p.slug, scope, role:"user", ref:receiptId,
            decisionText:signer.canonicalApproveTextForScope(scope), signature, note });
          if (!signed.ok) fail("原签批仍无法验证");
          const binding = { ...j.model, mode:p.orca.mode, sessionId, chatId:sessionId.slice("orca_session_id:".length), itemId };
          if (j.rotate) await bindApproval(p,binding,gate);
          else {
            const patch={pendingGate:null,lastRejectedGate:null};
            if (["needs_user","waiting_approval"].includes(state.status)) patch.status="running";
            if (["needs_user","waiting_approval"].includes(state.tracks?.main?.status)) patch.tracks={main:{status:"running"}};
            if (!(await signer.patchState(p.paths.main,patch,{gate,session:sessionId})).ok) fail("原门禁已变化");
          }
        } else if (j.rotate && !committed) await saveManual(p,j,sessionId,j.gate);
      }
      update(id, (job,l) => {
        retireWaits(l,job);
        if (job.approval && l.stops[key]) l.stops[key][job.issue] = 0;
        Object.assign(job, { session:sessionId, receiptId, result });
        delete job.approval;
        delete job.init;
        delete job.gate;
        job.waitAtSend=false;
        step(job,job.kind==="handoff" ? "done":"running","已核对原始回执，未重新投递");
      });
      return { ok:true, status:"running" };
    } finally { busy.delete(id); }
  }

  async function ownerAction(p,input) {
    if (!owner || !validKey(input.id) || !await verifyOwner(p)) fail("主控未核实");
    const key=idOf(p), j=db.getKv("dispatch_ledger")?.jobs.find(x=>x.id===input.id && x.key===key);
    if (!j || j.via!=="pm-self" || j.to!==p.orca.sessionId || j.ownerItem!==owner.itemId) fail("主控与原单不符");
    if (input.action==="claim") {
      if (j.status!=="queued" || !j.request) fail("无可领取的排队任务");
      return specialist(p,j.request,j.id);
    }
    if (j.routeConflict || !j.subject || (input.action==="reply" && (!validKey(input.replyId) || !j.session))) fail("原始证据不完整");
    if (input.action==="reconcile") return owner.exclusive(j.id,apply);
    if (input.action==="reply") return apply();
    fail("未知操作");

    async function apply() {
      const replyId=input.action==="reply" ? input.replyId : null;
      let proof;
      try { proof=await owner.receipt(p,j,replyId); }
      catch (err) {
        if (err.conflict) update(j.id,job=>{job.routeConflict=true;});
        throw err;
      }
      if (!await verifyOwner(p)) fail("原主控已变更");
      if (replyId) return event(p,proof,true);
      const result=update(j.id,(job,l)=>{
        if (!["sending","unknown"].includes(job.status) || job.session || job.routeConflict ||
            job.key!==key || job.to!==p.orca.sessionId || job.ownerItem!==owner.itemId ||
            !validReceipt(proof.id) || !ownerRoutes(p,l,proof.target,job.role) ||
            l.jobs.some(x=>x.id!==j.id && (x.receiptId===proof.id || (job.rotate && x.session===proof.target)))) fail("原单不可核销");
        try {
          if (hash(owner.proof(job))!==hash(proof)) job.routeConflict=true;
        } catch(err) {
          if (!err.conflict) throw err;
          job.routeConflict=true;
        }
        if (job.routeConflict) return null;
        job.session=proof.target;
        delete job.candidate;
        job.receiptId=proof.id;
        l.mailCursor=Math.min(l.mailCursor??proof.sequence,proof.sequence);
        step(job,"running","主控核对原单，未重新投递");
        return {ok:true,id:j.id,status:job.status};
      });
      if (!result) fail("原件冲突，禁止核销");
      return result;
    }
  }

  function event(p, body, originalReply=false) {
    const { action, id, eventId, sessionId, issueId, result } = body;
    if (!validKey(eventId) || !validKey(id) || !["generation", "upload", "render", "approval", "ready", "done", "rejected", "resolved", "not_sent", "confirmed"].includes(action))
      fail("事件格式有误", 400);
    const key = idOf(p);
    return db.updateLedger(l => {
      let job = l.jobs.find(j => j.key === key && j.id === id);
      if (!job || busy.has(id)) fail("任务不存在或仍在投递");
      if (job.via==="native399" && action!=="resolved") fail("仅核对原生回执");
      if (job.via==="pm-self" && !originalReply && action!=="resolved") fail("请由主控核对原路回执");
      const eid = hash([key, eventId]);
      const signature = hash(body);
      if (originalReply && (job.via!=="pm-self" || job.routeConflict || job.to!==p.orca.sessionId ||
          job.ownerItem!==owner.itemId || !ownerRoutes(p,l,job.session,job.role) ||
          hash(owner.proof(job,eventId))!==signature)) fail("回程归属或原件已变化");
      if (l.events[eid]) {
        if (l.events[eid] !== signature) fail("事件号冲突");
        return { ok: true, duplicate: true };
      }
      const receipt = typeof result === "string" && result.trim().length > 0 && result.length <= 300;
      if (originalReply) {
        if (!receipt || !Number.isSafeInteger(body.sequence)) fail("原路结果不完整");
        if (body.sequence<=job.lastReplySequence) {
          job.history.push({at:time(),status:"reply",replyId:eventId,reason:"较早回执，仅留痕"});
          l.events[eid]=signature;
          return {ok:true,status:job.status,late:true};
        }
        job.lastReplySequence=body.sequence;
      }
      const original = job;
      if (job.role===pm && action==="ready") {
        mergeWait(l.jobs,key,job.session,null);
        const parent=l.jobs.find(x=>x.key===key && x.id===job.waitOwner);
        if (parent && (flight(parent) || parent.status==="approval" || parent.status==="ready")) {
          if (!receipt || sessionId!==job.session || (job.receiptId && job.receiptId!==body.receiptId)) fail("原单回执不匹配");
          if (parent.status==="ready") {
            l.events[eid]=signature;
            return {ok:true, status:"ready", duplicate:true};
          }
          job=parent;
        }
      }
      if (job.status==="ready" && l.jobs.some(x=>x.resumeOf===job.id && locked(x))) fail("恢复正在核对，不可改写原任务");
      if (job.status === "transferred") {
        if (!receipt || sessionId !== job.session || (job.receiptId && job.receiptId !== body.receiptId)) fail("原单回执不匹配");
        job.history.push({ at: time(), status: "reply", reason: "已转交的旧单收到迟到回执" });
      } else if (action === "confirmed") {
        if (!locked(job) || !receipt || job.session || !validKey(body.receiptId) || body.receiptId !== job.receiptId || !checkRoute(sessionId, key, l, projects(), job.role)) fail("请提供已核实的原回执与会话");
        if ((!job.rotate && sessionId !== job.previous) || (job.rotate && (job.previous === sessionId || l.jobs.some(x => x.session === sessionId)))) fail("实际路由与预期不符");
        if (job.role === pm && sessionId !== p.orca?.sessionId) fail("先核实主控绑定，不自动接管未知会话");
        if (job.role === pm) fail("主控须按原回执核销");
        const route = job.botId && bridge.verifyMail(job,sessionId);
        if (!route) fail("原消息、岗位或收发双方不匹配");
        l.mailCursor = Math.min(l.mailCursor ?? route.sequence, route.sequence);
        job.session = sessionId;
        job.receiptId = body.receiptId;
        job.result = result;
        step(job, "running", "人工已核实投递");
      } else if (action === "resolved") {
        if (job.status !== "rejected" || !receipt || !job.issue || !(l.stops[key]?.[job.issue] >= 2)) fail("请针对被打回的任务记录人工裁定");
        l.stops[key][job.issue] = 0;
        job.result = result;
        step(job, "done", "人工已裁定");
      } else if (action === "not_sent") {
        if (!locked(job) || !receipt || job.session || job.candidate || job.receiptId || receiptConflict(job.sendEvidence) || receiptConflict(job.waitEvidence)) fail("仅允许核销已确认未投递的任务");
        const parent = l.jobs.find(x => x.next === id);
        if (parent) { delete parent.next; step(parent, "ready", "续派未投递"); }
        job.result = result;
        step(job, "failed", "人工确认未发送");
      } else {
        if (locked(job)) fail("发送未核清，不能通过普通事件解除");
        if (!validSession(sessionId) || sessionId !== job.session || !receipt || (original.receiptId && original.receiptId !== body.receiptId)) fail("请核对原任务、会话和回执凭据");
        const awaiting = flight(job) || job.status === "approval";
        if (!active(job) && !awaiting && job.status !== "ready") fail("任务已结，不再改写");
        if (action === "ready" && !awaiting) fail("任务不在等待中");
        if (["generation", "render", "upload", "approval"].includes(action) && job.status !== "running") fail("任务不在运行中");
        if (action === "rejected") {
          if (!validKey(issueId)) fail("打回需要稳定的问题编号");
          job.issue = hash(issueId);
          const counts = l.stops[key] ||= {};
          counts[job.issue] = (counts[job.issue] || 0) + 1;
        }
        if (action === "done" && validKey(issueId) && l.stops[key]?.[hash(issueId)] === 1) l.stops[key][hash(issueId)] = 0;
        job.result = result;
        step(job, action, "原通道回执");
        if (job.role===pm && (flight(job) || job.status==="approval")) mergeWait(l.jobs,key,sessionId,action,job);
      }
      l.events[eid] = signature;
      return { ok: true, status: job.status };
    });
  }

  function receive() {
    const ledger = db.getKv("dispatch_ledger");
    if (!ledger?.mailCursor || !bridge.readReplies) return;
    const receipts = ledger.jobs.filter(j => j.role !== pm && j.receiptId).map(j => j.receiptId);
    let mail;
    try { mail = bridge.readReplies(ledger.mailCursor, receipts); }
    catch { return; }
    if (!mail) return;
    db.updateLedger(l => {
      if (l.mailCursor !== ledger.mailCursor) return;
      for (const reply of mail.rows) {
        const j = l.jobs.find(x => x.receiptId === reply.receipt && x.session === reply.sender && x.to === reply.recipient);
        if (!j || j.history.some(h => h.replyId === reply.id)) continue;
        // 同一原单可以先收到接单、后收到结果，不能仅凭回复到达就释放任务。
        j.history.push({ at: time(), status: "reply", reason: "原路回执已到，按任务号核验结果", replyId: reply.id });
      }
      l.mailCursor = mail.latest;
    });
  }

  let draining = false;
  async function drain() {
    if (draining) return;
    draining = true;
    try {
      receive();
      if (!managed) return;
      const queue = db.getKv("dispatch_ledger")?.jobs.filter(j => j.status === "queued" && j.request && j.via!=="pm-self") || [];
      for (const j of queue) {
        const p = projects().find(x => idOf(x) === j.key);
        if (!p || p.cachedOffline) continue;
        try { await specialist(p, j.request, j.id); } catch { /* 保留暂停记录，禁止盲重发 */ }
      }
    } finally { draining = false; }
  }

  function overview(p, local) {
    const key = idOf(p);
    const list = projects();
    const state = readState(p);
    const { jobs, strikes, slots } = db.updateLedger(l => {
      const slots = [...inventory(l, list).values()];
      return { slots, jobs: l.jobs.filter(j => j.key === key), strikes: Object.values(l.stops[key] || {}) };
    });
    const sessions = new Map();
    const ledger = db.getKv("dispatch_ledger", { jobs: [] });
    const mismatch = bindingConflict(p,state);
    let conflict = mismatch;
    function add(role, session, status, scope) {
      if (mismatch && role===pm) return;
      if (!session || typeof role !== "string" || !Object.hasOwn(limits, role)) return;
      if (!checkRoute(session, key, ledger, list, role)) { conflict = true; return; }
      if (sessions.has(session) && sessions.get(session).role !== role) { conflict = true; return; }
      const value = read(session);
      const reason = pressure(role, value, Boolean(role === pm && state && scope && changedFilm(scope,boundary(state),value)));
      const metrics = {};
      for (const k of ["calls", "input", "cache", "output", "large", "zeroPairs", "rounds", "context", "contextAt", "usageAt", "partial", "estimated", "visibleOnly", "source"]) {
        metrics[k] = value[k] ?? null;
      }
      sessions.set(session, { role, short: session.slice(-8), status, reason, ...metrics });
    }
    for (const a of p.agents || []) add(a.role, a.sessionId, "observed");
    for (const j of jobs) {
      if (j.previous && !sessions.has(j.previous)) add(j.role, j.previous, "old");
      add(j.role, j.session, j.status, j.scope);
    }
    if (!sessions.has(p.orca?.sessionId)) add(pm, p.orca?.sessionId, "observed");
    const registry=rooms?.view(p,local);
    for(const x of registry?.seen||[]) if(!sessions.has(x.target))add(x.role,x.target,"observed");
    const current = sessions.get(p.orca?.sessionId);
    if (current) current.current = true;
    const unmatched = (p.agents || []).filter(a => !a.sessionId || !Object.hasOwn(limits, a.role)).length;
    const blocked = strikes.some(n => n >= 2) || Boolean(state?.budgets?.twoStrikeAlerts?.length);
    const history = jobs.flatMap(j => j.history.map(h => ({
      at: h.at, status: h.status, reason: h.reason, role: j.role, short: j.session?.slice(-8),
      ...(local ? { id: j.id, sessionId: j.session, receiptId: j.receiptId, replyId: h.replyId, taskId: j.taskId } : {}),
    }))).sort((a, b) => b.at.localeCompare(a.at));
    const operations = local ? jobs.filter(j => j.via!=="native399" && (active(j) || flight(j) || ["approval","ready","rejected"].includes(j.status)))
      .map(j=>({ id:j.id, role:j.role, taskId:j.taskId, sessionId:j.session, receiptId:j.receiptId,
        candidate:j.candidate, previous:!j.rotate ? j.previous : undefined, kind:j.kind, status:j.status, reason:j.reason })) : undefined;
    return { managed, registry:registry?.summary, operations, switchBlocked:conflict || switchBlocked(state,p.pendingGates),
      handoffSession:local && current && rotate(current.reason) ? p.orca.sessionId : null, disabledReason: managed ? null : off, limits, unmatched, sessions: [...sessions.values()], history, blocked, conflict, strikes: Math.max(0, ...strikes),
      active: Object.fromEntries(Object.keys(limits).map(role => [role, slots.filter(s => s.role === role).length])),
      carbon: slots.filter(s => s.carbon).length,
      paused: jobs.some(j=>j.refusal || locked(j)) || ["manual","paused"].includes(jobs.at(-1)?.status), queued: jobs.filter(j => j.status === "queued" && j.request).length };
  }

  return { manager, initProject, pendingStarts, confirmStart, specialist, ownerAction, event, overview, drain, canInspect, confirm, bindApproval };
}

export {idOf,validSession,hash,step,readSlots,full,carbon,checkRoute,rotate,live,active};
