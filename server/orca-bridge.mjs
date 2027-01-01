import { execFile } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PM_WORKSPACE = process.env.WORKBENCH_PM_WORKSPACE || "folder:pm-workspace";
export const PENDING_GATE_GUARD_LINE = "每轮需要停下等待主人确认、补充凭证、决定预算或处理阻塞时，必须在 .workbench/state.json 中写入非空的 pendingGate，严禁设置 pendingGate: null 后裸停；严禁把同一项变更拆成「选方向、审离线草案、隔离模拟、仅批预算不执行、批部署、批风险」等多轮纸面准备门禁，凡需调额或风险授权必须与实际生产生成合并为同一次门禁拍板，且默认批准句严禁写入「仅准备不执行」「不授权生成」等自我封锁词。";

/**
 * 依据模型 ID、标签及路由描述推断底层 Provider 家族，供异构盲审去重展示。
 */
export function inferProviderFamily(model = {}) {
  const haystack = `${model.id || ""} ${model.label || ""} ${model.description || ""}`.toLowerCase();
  if (/kimi|moonshot/.test(haystack)) return "kimi";
  if (/deepseek/.test(haystack)) return "deepseek";
  if (/gemini|gemma|google/.test(haystack)) return "google";
  if (/claude|opus|sonnet|haiku|anthropic/.test(haystack)) return "anthropic";
  if (/gpt-|o[134]-|openai|codex/.test(haystack)) return "openai";
  if (/grok|xai/.test(haystack)) return "xai";
  if (/glm|zhipu|zai/.test(haystack)) return "zai";
  if (/qwen|alibaba|dashscope/.test(haystack)) return "qwen";
  return "other";
}

export function triggerPrefixForAgent(agentId = "") {
  const id = String(agentId || "").toLowerCase();
  if (id === "codex") return "$";
  return "/";
}

const PERMANENT_ERROR_RE = /\b401\b|unauthorized|invalid[_ ]api[_ ]key|auth login|signed out|insufficient_quota|billing|context_length_exceeded/i;
const TRANSIENT_BUSY_RE = /service is busy|服务繁忙|overloaded|rate[ _-]?limit|\b429\b|\b502\b|\b503\b|\b504\b|temporarily unavailable|try again|wait a little|timed? ?out|network error|connection reset|econnreset/i;
const RETRY_PROMPT_RE = /^(继续|continue)[。.!！]?$/i;

/**
 * 判定上游报错是否属于可自动退避重试的临时繁忙/限流/网络波动。
 * 鉴权、账单或上下文超限错误强制返回 false，立即交由用户处理。
 */
export function isTransientBusyError(text = "") {
  const s = String(text || "").trim();
  if (!s) return false;
  if (PERMANENT_ERROR_RE.test(s)) return false;
  return TRANSIENT_BUSY_RE.test(s);
}

function normalizeReadEntries(rawEntries) {
  if (!Array.isArray(rawEntries)) return [];
  return rawEntries
    .filter((m) => m && typeof m === "object")
    .map((m, idx) => {
      const kind = m.kind || (m.role === "error" ? "error" : "message");
      const role = kind === "error" ? "error" : (m.role || m.sender || (kind === "tool" ? "tool" : "assistant"));
      const text = typeof m.text === "string"
        ? m.text
        : typeof m.content === "string"
          ? m.content
          : m.content != null
            ? JSON.stringify(m.content)
            : "";
      return {
        id: m.id || m.requestId || `msg-${idx}`,
        kind,
        role,
        text,
        timestamp: m.timestamp || m.createdAt || null,
        state: m.state || null,
      };
    });
}

export function formatOrcaError(errObj, fallback = "orca_cli_failed") {
  if (typeof errObj === "string") {
    return errObj.trim() || fallback;
  }
  if (errObj && typeof errObj === "object") {
    const code = errObj.code ? String(errObj.code) : "";
    const detail = errObj.data?.nextSteps?.[0] || errObj.message || "";
    const formatted = [code, detail].filter(Boolean).join(": ");
    return formatted || fallback;
  }
  return fallback;
}

function isSameOrParentPath(parentPath, targetPath) {
  if (!parentPath || !targetPath) return false;
  const p = path.resolve(parentPath);
  const t = path.resolve(targetPath);
  const rel = path.relative(p, t);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function normalizeEfforts(efforts) {
  if (!Array.isArray(efforts)) return [];
  return efforts
    .map((e) => (typeof e === "string" ? e : e?.value || e?.id || ""))
    .filter(Boolean);
}

function normalizeModels(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  return rawModels.map((m) => {
    const efforts = normalizeEfforts(m.efforts);
    return {
      id: m.id,
      label: m.label || m.id,
      providerFamily: m.providerFamily || inferProviderFamily(m),
      defaultEffort: m.defaultEffort || m.declaredDefaultEffort || efforts[0] || "medium",
      efforts: efforts.length ? efforts : ["low", "medium", "high"],
    };
  });
}

function extractSessionHandle(payload) {
  if (!payload || typeof payload !== "object") return { sessionId: null, chatId: null, itemId: null };
  const r = payload.result || payload;
  const rawSession = r.sessionId || r.orcaSessionId || r.address || r.session?.id || r.outcome?.sessionId || r.agent?.address || r.agent?.orcaSessionId || null;
  let sessionId = rawSession ? String(rawSession) : null;
  if (sessionId && !sessionId.startsWith("orca_session_id:")) {
    if (/^[0-9a-f-]{16,}$/i.test(sessionId)) {
      sessionId = `orca_session_id:${sessionId}`;
    }
  }
  const chatId = r.chatId || (sessionId ? sessionId.replace(/^orca_session_id:/, "") : null);
  const itemId = typeof r.itemId === "number" ? r.itemId : null;
  return { sessionId, chatId, itemId };
}

// 旧台账可能已记下失败终态却未标记冲突，核销时必须重新判断。
export function receiptConflict(evidence) {
  return Boolean(evidence?.conflict || evidence?.statuses?.some(v =>
    /refus|reject|denied|fenced|not_accepted|(?:^|[._-])(?:fail(?:ed|ure)?|error|cancelled|canceled|aborted|unsuccessful)(?:$|[._-])/i.test(v)));
}

// 仅保存投递证明字段。原始包可能带消息正文，不能整包入库。
function sendEvidence(raw, expected, requestId) {
  const sources = [raw,raw?.result,raw?.error,raw?.error?.data];
  const fields = sources.flatMap(x=>[x,x?.receipt,x?.receipt?.chat,x?.mutation,x?.outcome,x?.agent,x?.prompt]).filter(x=>x && typeof x==="object");
  const collect = keys => [...new Set(fields.flatMap(x=>keys.map(k=>x[k]))
    .filter(v=>v!=null).map(v=>typeof v==="string" ? v.slice(0,160) : "无效"))];
  const requests = collect(["requestId","receiptId"]);
  const targets = collect(["orcaSessionId","sessionId","chatId"]);
  const accepted = [...new Set(fields.filter(x=>Object.hasOwn(x,"accepted")).map(x=>x.accepted===true))];
  const statuses = collect(["status","code"]);
  const deliveries = collect(["delivery"]);
  if (typeof raw?.error==="string" && /^[a-z_]+$/i.test(raw.error)) statuses.push(raw.error);
  for (const field of fields) {
    if (typeof field.outcome==="string") statuses.push(field.outcome.slice(0,80));
  }
  const conflict = accepted.includes(false) || requests.length>1 || deliveries.length>1 ||
    fields.some(x=>x.replayed===true) || receiptConflict({statuses:deliveries}) ||
    sources.some(x=>x?.receipt?.delivery && x.receipt.kind!=null && x.receipt.kind!=="chat") ||
    (requestId && requests.some(r=>r!==requestId)) ||
    targets.some(t=>t.replace(/^orca_session_id:/,"")!==expected.split(":")[1]) ||
    receiptConflict({statuses});
  return {expected,requests,targets,accepted,statuses,deliveries,ok:raw?.ok===true,conflict:Boolean(conflict)};
}

export function localCli(orcaBin) {
  return async function runOrca(args, timeout = 15000) {
    try {
      const { stdout, stderr } = await execFileAsync(orcaBin, args, {
        timeout,
        maxBuffer: 8 * 1024 * 1024,
      });
      const text = stdout.trim();
      if (!text) return { ok: false, uncertain: true, error: "Orca 未返回回执" };
      try {
        return JSON.parse(text);
      } catch {
        return { ok: false, uncertain: true, error: "Orca 未返回结构化回执" };
      }
    } catch (err) {
      const out = String(err.stdout || "").trim();
      if (out) {
        try {
          const result = JSON.parse(out);
          if (result.ok === false && !err.killed && !err.signal) return result;
          return { ...result, ok:false, uncertain:true, error:"Orca 调用中断，请核对回执" };
        } catch {
          // 忽略非 JSON 输出
        }
      }
      return { ok: false, uncertain: true, error: "Orca 调用中断，请核对回执" };
    }
  };
}

export function createOrcaBridge({
  orcaBin = process.env.WORKBENCH_ORCA_BIN || process.env.ORCA_CLI_COMMAND || "orca",
  pmWorkspace = process.env.WORKBENCH_PM_WORKSPACE || PM_WORKSPACE,
  mailFile = path.join(homedir(), "Library/Application Support/Orca/orchestration.db"),
} = {}) {
  let cachedAgents = null;
  let cachedAt = 0;

  const runOrca = localCli(orcaBin);

  function mailRoute(receipt, from, botId) {
    const db = new DatabaseSync(mailFile, { readOnly: true });
    try {
      return db.prepare(`SELECT m.to_handle AS sessionId, m.sequence FROM messages m
        JOIN bot_requests b ON b.message_id=m.id
        WHERE m.id=? AND m.from_handle=? AND b.to_bot_id=? AND m.type='handoff'`).get(receipt, from, botId);
    } finally { db.close(); }
  }

  async function verifiedChat(botId, sessionId, name) {
    const data = await runOrca(["bot", "chats", "--bot", botId, "--json"]);
    const result = data.result || data;
    if (!data.ok || result.bot !== name) return null;
    const rows = result.chats?.filter(c => c.id === sessionId.replace(/^orca_session_id:/, "") &&
      c.home === false && !c.homeOf && c.closed === false);
    return rows?.length === 1 ? rows[0] : null;
  }

  // 事项号仅证明侧聊关系。项目路径由工作台本地映射与磁盘状态共同约束。
  async function managerItem(botId, session, expected) {
    const chat = await verifiedChat(botId,session,"项目经理");
    if (!chat) return null;
    const data = await runOrca(["bot","item","list","--bot",botId,"--chat",chat.id,"--all","--limit","100","--json"]);
    const r = data.result;
    if (!data.ok || r?.botId !== botId || r.botName !== "项目经理" || r.nextCursor) return null;
    const items = r.items?.filter(x => x.chat?.id === chat.id && x.chat.kind === "chat" &&
      Number.isSafeInteger(x.number) && x.number > 0 && (expected == null || x.number === expected));
    return items?.length === 1 ? items[0].number : null;
  }

  return {
    pmWorkspace,

    async verifyPm(project, session, itemId) {
      const list = await runOrca(["bot", "list", "--json"]);
      const matches = (list.result?.bots || []).filter(b => b.name === "项目经理" && !b.paused);
      if (!list.ok || matches.length !== 1 || !project.orca.hostId || matches[0].agent !== project.orca.hostId || !Number.isSafeInteger(itemId) || itemId <= 0) return false;
      return await managerItem(matches[0].id,session,itemId) === itemId;
    },

    async verifyAgent(job, session, receipt, metadata) {
      if (receiptConflict(job.sendEvidence) || receiptConflict(job.waitEvidence)) return {ok:false};
      const shown = await runOrca(["agent","show",session,"--json"]);
      const show = shown.result;
      const id = session.split(":")[1];
      const same = typeof show?.orcaSessionId==="string" && show.orcaSessionId.replace(/^orca_session_id:/,"")===id;
      if (job.launchWorkspace) {
        // 空聊可以没有 places。区分尚未写入的字段和已证实的归属矛盾，后者不能靠再次查询覆盖。
        const expected = {
          workspaceId:job.launchWorkspace, executionHostId:"local", provider:job.model.hostId, botContextType:null,
        };
        if (job.model.modelId && job.model.modelId!=="default") {
          expected.modelId=job.model.modelId;
          if (job.model.effort) expected.effort=job.model.effort;
        }
        if (job.kind==="handoff") expected.emptyChat=true;
        const entries = Object.entries(expected);
        const conflict = entries.some(([k,v])=>metadata?.[k]!=null && metadata[k]!==v) ||
          (show?.kind!=null && show.kind!=="chat") || (show?.orcaSessionId!=null && !same) ||
          show?.home || show?.homeOf || show?.botId || show?.itemId!=null ||
          (Array.isArray(show?.places) && show.places.some(p=>p?.worktreeId && p.worktreeId!==job.launchWorkspace));
        if (conflict) return {ok:false,evidence:{conflict:true,statuses:["launch_identity_conflict"]}};
        if (!entries.every(([k,v])=>metadata?.[k]===v) || !Array.isArray(show?.places) ||
            !show.places.every(p=>p?.worktreeId===job.launchWorkspace)) return {ok:false};
      }
      if (shown.ok!==true || show?.kind!=="chat" || !same) return {ok:false};
      if (job.rotate) return {ok:job.chatAck && job.sendEvidence?.expected===session && (job.receiptId ? job.receiptId === receipt : !receipt)};
      if (!job.receiptId || job.receiptId !== receipt || job.previous !== session ||
          job.sendEvidence?.expected !== session || !job.sendEvidence.requests.includes(receipt)) return {ok:false};
      const waited = await runOrca(["agent","wait",receipt,"--timeout","1","--json"],5000);
      const evidence = sendEvidence(waited,session,receipt);
      const r = waited.result;
      // 退出码只说明等待结束，必须同时证明本次请求、接收会话和成功结果。
      const ok = waited.ok===true && !evidence.conflict && r?.requestId===receipt &&
        [session,session.split(":")[1]].includes(r.orcaSessionId) &&
        evidence.targets.length>0 && r?.status==="done" && r.outcome==="success" &&
        evidence.statuses.every(v=>["done","success","completed","accepted","ok"].includes(v));
      return {ok,evidence};
    },

    async verifyManagerMail(job, session, receipt) {
      if (!job.botId || !await this.verifySpecialist(job,session)) return null;
      const route = this.verifyMail({...job,receiptId:receipt,to:job.previous},session);
      if (!route) return null;
      return managerItem(job.botId,session,job.itemId);
    },

    async verifySpecialist(job, session) {
      const list = await runOrca(["bot", "list", "--json"]);
      const bots = (list.result?.bots || []).filter(b => b.name === job.role && !b.paused);
      return list.ok && bots.length === 1 && bots[0].id === job.botId && Boolean(await verifiedChat(job.botId,session,job.role));
    },
    verifyMail(job, session) {
      try {
        const route = mailRoute(job.receiptId, job.to, job.botId);
        return route?.sessionId === session ? route : null;
      }
      catch { return false; }
    },

    async getAgents({ refresh = false } = {}) {
      const now = Date.now();
      if (!refresh && cachedAgents && now - cachedAt < 60_000) {
        return cachedAgents;
      }

      const installedRes = await runOrca(["agent", "installed", "--json"], 12000);
      const rawAgents = installedRes?.result?.agents || installedRes?.agents || [];
      const hosts = [];

      for (const a of rawAgents) {
        const modelsRes = await runOrca(
          ["agent", "models", "--environment", "local", "--agent", a.id, "--json"],
          15000,
        );
        const rawModels = modelsRes?.result?.models || modelsRes?.models || [];
        hosts.push({
          id: a.id,
          name: a.name || a.id,
          default: Boolean(a.default),
          triggerPrefix: triggerPrefixForAgent(a.id),
          models: normalizeModels(rawModels),
        });
      }

      const result = {
        ok: installedRes?.ok !== false,
        fetchedAt: new Date().toISOString(),
        pmWorkspace,
        hosts,
        error: installedRes?.ok === false ? formatOrcaError(installedRes.error, "orca_agents_failed") : undefined,
      };
      if (result.ok && hosts.length > 0) {
        cachedAgents = result;
        cachedAt = now;
      }
      return result;
    },

    async handoffWorkspace(projectDir, session, workspaceId, launchRoot) {
      try {
        const {ok,worktrees} = await this.getWorktreeStatuses(Boolean(launchRoot));
        if (!ok) return null;
        if (launchRoot && (!isSameOrParentPath(launchRoot, fs.realpathSync(projectDir)) ||
            !fs.statSync(projectDir).isDirectory())) return null;
        const live = worktrees.filter(w => session && w.agents?.some(a =>
          a.address === session || a.orcaSessionId?.replace(/^orca_session_id:/,"") === session.split(":")[1]));
        // 仅原会话编号或服务端根目录映射可跨盘定位。否则只认实际归属，不猜目录名。
        let matches;
        if (workspaceId) {
          matches = worktrees.filter(w => w.worktreeId === workspaceId);
          if (live.some(w => !matches.includes(w))) return null;
        } else if (live.length) matches = live;
        else {
          const dir = fs.realpathSync(projectDir);
          matches = worktrees.filter(w => w.path && fs.existsSync(w.path) &&
            isSameOrParentPath(fs.realpathSync(w.path),dir));
        }
        if (matches.length !== 1) return null;
        const [w] = matches;
        if (launchRoot && (w.hostId !== "local" || w.isArchived !== false ||
            typeof w.worktreeId !== "string" || !w.worktreeId || w.worktreeId.trim() !== w.worktreeId)) return null;
        if (w.isArchived || (w.hostId && w.hostId !== "local") || !path.isAbsolute(w.path) ||
            !fs.statSync(w.path).isDirectory()) return null;
        if (w.worktreeId && worktrees.filter(x => x.worktreeId === w.worktreeId).length !== 1) return null;
        return w.worktreeId || "path:" + fs.realpathSync(w.path);
      } catch { return null; }
    },

    async getWorktreeStatuses(strict = false) {
      const res = await runOrca(["worktree", "ps", "--json"], 10000);
      const worktrees = res?.result?.worktrees || res?.worktrees || [];
      const sessionMap = new Map();
      for (const wt of worktrees) {
        const agents = Array.isArray(wt.agents) ? wt.agents : [];
        for (const ag of agents) {
          const id = ag.address || (ag.orcaSessionId ? `orca_session_id:${ag.orcaSessionId}` : null);
          const shortId = ag.orcaSessionId || (id ? id.replace(/^orca_session_id:/, "") : null);
          const info = {
            liveState: ag.state || "unknown",
            agentType: ag.agentType || null,
            worktreeId: wt.worktreeId || null,
            displayName: wt.displayName || null,
          };
          if (id) sessionMap.set(id, info);
          if (shortId) sessionMap.set(shortId, info);
        }
      }
      return { ok: strict ? res?.ok === true : res?.ok !== false, worktrees, sessionMap };
    },

    async readMessages(chatOrSessionId, limit = 20) {
      if (!chatOrSessionId) return { ok: true, messages: [] };
      const res = await runOrca(["agent", "read", chatOrSessionId, "--limit", String(limit), "--json"], 10000);
      if (res?.ok === false) return { ok: false, messages: [], error: formatOrcaError(res.error, "orca_read_failed") };
      const rawEntries =
        res?.result?.messages ||
        res?.result?.entries ||
        res?.result?.turns ||
        res?.messages ||
        res?.entries ||
        [];
      const messages = normalizeReadEntries(rawEntries);
      return {
        ok: true,
        agent: res?.result?.agent || null,
        state: res?.result?.state || res?.state || null,
        messages,
      };
    },

    async inspectSessionHealth(chatOrSessionId) {
      if (!chatOrSessionId) {
        return {
          ok: true,
          hasError: false,
          state: "unbound",
          agent: null,
          errorText: "",
          lastAssistantText: "",
          isTransient: false,
          trailingRetryFailures: 0,
          entriesCount: 0,
        };
      }
      const res = await runOrca(["agent", "read", chatOrSessionId, "--limit", "15", "--json"], 10000);
      if (res?.ok === false) {
        return {
          ok: false,
          hasError: false,
          state: "unknown",
          agent: null,
          errorText: "",
          lastAssistantText: "",
          isTransient: false,
          trailingRetryFailures: 0,
          entriesCount: 0,
          error: formatOrcaError(res.error, "orca_read_failed"),
        };
      }
      const sessionState = String(res?.result?.state || res?.state || "unknown").toLowerCase();
      const agentId = res?.result?.agent || null;
      const rawEntries =
        res?.result?.entries ||
        res?.result?.messages ||
        res?.result?.turns ||
        res?.entries ||
        res?.messages ||
        [];
      const entries = normalizeReadEntries(rawEntries);
      const validEntries = entries.filter((e) => {
        if (e.kind === "error" || e.role === "error") return true;
        if (e.kind === "tool" || e.role === "tool") return true;
        if (e.role === "user" || e.role === "owner" || e.role === "assistant") return true;
        return Boolean(e.text.trim());
      });
      const lastAssistantEntry = [...validEntries].reverse().find(
        (e) => e.role === "assistant" && e.kind !== "error" && e.text.trim(),
      );
      const lastAssistantText = lastAssistantEntry ? lastAssistantEntry.text.trim().slice(0, 280) : "";

      if (sessionState === "working" || sessionState === "running") {
        return {
          ok: true,
          hasError: false,
          state: sessionState,
          agent: agentId,
          errorText: "",
          lastAssistantText,
          isTransient: false,
          trailingRetryFailures: 0,
          entriesCount: validEntries.length,
        };
      }

      const lastEntry = validEntries.length > 0 ? validEntries[validEntries.length - 1] : null;
      const lastIsError = Boolean(lastEntry && (lastEntry.kind === "error" || lastEntry.role === "error"));
      const stateIsError = sessionState === "error" || sessionState === "failed";
      const hasError = lastIsError || stateIsError;

      let errorText = "";
      if (hasError) {
        if (lastIsError && lastEntry.text.trim()) {
          errorText = lastEntry.text.trim();
        } else {
          const prevErr = [...validEntries].reverse().find((e) => (e.kind === "error" || e.role === "error") && e.text.trim());
          errorText = prevErr?.text.trim() || formatOrcaError(res?.result?.error || res?.error, "会话异常中断");
        }
      }

      // 统计末尾连续「user("继续") 紧跟 error」零进展轮数，避免服务重启绕过两轮止损
      let trailingRetryFailures = 0;
      if (hasError) {
        let i = validEntries.length - 1;
        while (i >= 1) {
          const cur = validEntries[i];
          const prev = validEntries[i - 1];
          if (
            (cur.kind === "error" || cur.role === "error") &&
            (prev.role === "user" || prev.role === "owner") &&
            RETRY_PROMPT_RE.test(prev.text.trim())
          ) {
            trailingRetryFailures += 1;
            i -= 2;
            continue;
          }
          break;
        }
      }

      return {
        ok: true,
        hasError,
        state: sessionState,
        agent: agentId,
        errorText,
        lastAssistantText,
        isTransient: hasError ? isTransientBusyError(errorText) : false,
        trailingRetryFailures,
        entriesCount: validEntries.length,
      };
    },

    async launchSession({ mode = "pm", hostId, modelId, effort, prompt, verifiedWorktree, creating, beforeLaunch }) {
      if ((!creating || mode === "direct") && !verifiedWorktree) return {ok:false,blocked:true,error:"未核实目标工作区"};
      const targetWorktree = verifiedWorktree || pmWorkspace;
      const guardedPrompt = typeof prompt === "string" && prompt.trim() && !prompt.includes("严禁设置 pendingGate: null 后裸停")
        ? `${prompt.trim()}\n${PENDING_GATE_GUARD_LINE}`
        : prompt;
      const args = [
        "agent",
        "launch",
        "--agent",
        hostId,
        "--worktree",
        targetWorktree,
        "--surface",
        "chat",
        ...(guardedPrompt ? ["--prompt",guardedPrompt] : []),
        "--json",
      ];
      if (modelId && modelId !== "default") {
        args.push("--model", modelId);
        if (effort) args.push("--effort", effort);
      }

      if (beforeLaunch && !beforeLaunch()) return {ok:false, blocked:true, error:"主控路由或项目状态已变化"};
      const res = await runOrca(args, 25000);
      const handles = extractSessionHandle(res);
      const evidence = handles.sessionId ? sendEvidence(res,handles.sessionId) : null;
      const r = res.result;
      if (r?.outcome?.kind === "structured") {
        // structured 描述启动方式。启动操作号不能充当消息号，也不能单凭启动成功换绑。
        const o = r.outcome;
        const matches = value => typeof value==="string" && value.replace(/^orca_session_id:/,"")===handles.chatId;
        const text = v => typeof v==="string" && v.trim().length>0;
        const ack = Boolean(res.ok===true && !evidence?.conflict && r.worktreeId===targetWorktree &&
          text(r.operationId) && text(o.tabId) && matches(o.sessionId) && matches(o.handle) &&
          r.itemId==null && !r.botId && !r.home && !r.homeOf && !o.botId && !o.home && !o.homeOf && o.itemId==null &&
          r.receipt && Object.hasOwn(r.receipt,"mode") && r.receipt.mode!=="terminal" &&
          (guardedPrompt ? r.prompt?.outcome==="journaled" : !r.prompt && !evidence?.requests.length));
        return {ok:ack, ...handles, evidence, raw:res, launchWorkspace:ack ? targetWorktree : null,
          receiptId:evidence?.requests[0], error:ack ? undefined : "结构化启动回执与目标工作区或指令不符"};
      }
      if (res?.ok === false || evidence?.conflict) {
        return { ok: false, error: formatOrcaError(res.error, "orca_launch_failed"), raw: res, evidence,
          ...(res.result?.outcome?.kind === "chat" ? handles : {}) };
      }
      if (res.ok !== true || res.result?.outcome?.kind === "terminal") {
        return { ok: false, error: "未确认独立侧聊", raw: { uncertain: true } };
      }
      return { ok: true, mode, targetWorktree, evidence, ...handles,
        receiptId: res.result?.receipt?.requestId || res.result?.requestId, raw: res };
    },

    readReplies(cursor, receipts) {
      if (!receipts.length) return null;
      const db = new DatabaseSync(mailFile, { readOnly: true });
      try {
        const latest = db.prepare("SELECT max(sequence) n FROM messages").get().n;
        if (!latest || latest <= cursor) return null;
        const rows = db.prepare(`SELECT id, from_handle AS sender, to_handle AS recipient, reply_to AS receipt, created_at AS at
          FROM messages WHERE sequence>? AND sequence<=? AND reply_to IN (SELECT value FROM json_each(?))
          ORDER BY sequence`).all(cursor, latest, JSON.stringify(receipts));
        return { latest, rows };
      } finally { db.close(); }
    },

    async sendManager({from,title,id,prompt,hostId}) {
      const sent = await this.sendSpecialist({from,role:"项目经理",title,id,prompt,hostId});
      if (!sent.sessionId) return sent;
      const itemId = await managerItem(sent.botId,sent.sessionId);
      return {...sent, itemId, chatId:sent.sessionId.split(":")[1],ok:Boolean(sent.ok && itemId)};
    },

    async sendSpecialist({ from, role, session, title, id, prompt, hostId }) {
      const list = await runOrca(["bot", "list", "--json"]);
      const matches = (list.result?.bots || list.bots || []).filter(b => b.name === role && !b.paused);
      const host=hostId || (role==="审核" ? "codex":"antigravity");
      if (!list.ok || matches.length !== 1 || matches[0].agent !== host || (session && !await verifiedChat(matches[0].id, session, role))) return { ok: false, error: "岗位路由不可用" };
      const subject = "[" + title + "] " + role + " · " + id;
      // 即使调用方显式启用旧受管入口，也不能用数据库里的主控号代发。
      const caller = await runOrca(["status","--json"]);
      if (!caller.ok || caller.result?.target?.kind!=="local" || caller.result?.caller?.live!==true ||
          caller.result.caller.orcaSessionId!==from) {
        return {ok:false,refusal:"no_active_sender_terminal",error:"当前进程没有主控身份（no_active_sender_terminal），已停发"};
      }
      const args = ["orchestration", "send", "--to", "bot:" + matches[0].id,
        "--chat", session ? session.replace(/^orca_session_id:/, "") : "new",
        "--type", "handoff", "--subject", subject,
        "--body", prompt, "--full", "--json"];
      const raw = await runOrca(args, 20000);
      const r = raw.result || raw;
      const msg = r.message || r;
      const receiptId = r.message?.id || r.messageId || (raw.result && msg.id) || raw.error?.data?.requestId;
      const botId = matches[0].id;
      if (!receiptId && !raw.result && raw.ok===false && !raw.uncertain &&
          raw.error?.code==="no_active_sender_terminal" && !raw.error.data?.messageId && !raw.error.data?.sessionId &&
          !raw.error.data?.orcaSessionId && !raw.error.data?.receipt && !raw.error.data?.accepted) {
        return {ok:false,botId,refusal:raw.error.code,error:"服务缺少有效发件身份（no_active_sender_terminal），已停发"};
      }
      if (!receiptId) {
        // 缺回包时只寻找原投递的唯一候选，继续冻结，等人工提供原号。
        const db = new DatabaseSync(mailFile,{readOnly:true});
        try {
          const rows = db.prepare("SELECT m.to_handle AS sessionId,m.id FROM messages m JOIN bot_requests b ON m.id=b.message_id WHERE m.subject=? AND m.from_handle=? AND b.to_bot_id=? AND m.type='handoff'").all(subject,from,botId);
          if (rows.length === 1) return {ok:false,botId,sessionId:rows[0].sessionId,receiptId:rows[0].id};
        } finally {db.close();}
        return {ok:false,botId};
      }
      if (raw.ok !== true) return { ok: false, receiptId, botId };
      try {
        const route = mailRoute(receiptId, from, botId);
        const ok = Boolean(route && await verifiedChat(botId, route.sessionId, role));
        return { ok, receiptId, botId, sessionId: route?.sessionId, sequence: route?.sequence };
      } catch { return { ok: false, receiptId, botId }; }
    },

    async sendMessage(sessionId, text) {
      if (!sessionId) return { ok: false, error: "session_not_bound" };
      const res = await runOrca(["agent", "send", sessionId, text, "--json"], 20000);
      const evidence = sendEvidence(res,sessionId);
      const receiptId = evidence.requests[0] || null;
      const r=res.result || res;
      // 已入队不代表已提交。只允许按原请求等待核销，绝不重投。
      const typed = r.status!=null || evidence.deliveries.length || r.mutation!=null || r.receipt?.kind!=null;
      const submitted = r.status==="accepted" && r.receipt?.delivery==="admitted_submitted" &&
        r.receipt.requestId===receiptId && [sessionId,sessionId.split(":")[1]].includes(r.receipt.orcaSessionId) &&
        (r.receipt.kind==null || r.receipt.kind==="chat");
      if (res.ok !== true || evidence.conflict || (typed && !submitted)) {
        return {ok:false,receiptId,evidence,raw:res,error:formatOrcaError(res.error,"发送回执待核验")};
      }
      return {ok:true,receiptId,evidence};
    },
  };
}
