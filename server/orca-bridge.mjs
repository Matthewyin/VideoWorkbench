import { execFile } from "node:child_process";
import path from "node:path";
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

function resolveDirectWorktreeSelector(worktrees, worktreePath, targetKind) {
  const list = Array.isArray(worktrees) ? worktrees : [];
  if (list.length === 0) {
    return `path:${worktreePath}`;
  }
  const normTarget = worktreePath ? path.resolve(worktreePath) : "";
  if (normTarget) {
    // 1. 优先精确匹配已注册工作区，其次匹配其父目录
    const exact = list.find((wt) => wt.path && path.resolve(wt.path) === normTarget);
    if (exact) return exact.worktreeId || `path:${exact.path}`;
    const parent = list.find((wt) => wt.path && isSameOrParentPath(wt.path, normTarget));
    if (parent) return parent.worktreeId || `path:${parent.path}`;
  }
  // 2. 外置盘目录未直接注册时，按目录名匹配本机同名已注册工作区（优先主工作区）
  const kind = targetKind || (worktreePath ? path.basename(worktreePath) : "");
  if (kind) {
    const matched = list.filter((wt) => wt.path && path.basename(path.resolve(wt.path)) === kind);
    const main = matched.find(
      (wt) => !String(wt.worktreeId || "").includes("::workspace:") && !String(wt.path || "").includes("::workspace:"),
    );
    const picked = main || matched[0];
    if (picked) return picked.worktreeId || `path:${picked.path}`;
  }
  return `path:${worktreePath}`;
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

export function createOrcaBridge({
  orcaBin = process.env.WORKBENCH_ORCA_BIN || process.env.ORCA_CLI_COMMAND || "orca",
  pmWorkspace = process.env.WORKBENCH_PM_WORKSPACE || PM_WORKSPACE,
} = {}) {
  let cachedAgents = null;
  let cachedAt = 0;

  async function runOrca(args, timeout = 15000) {
    try {
      const { stdout, stderr } = await execFileAsync(orcaBin, args, {
        timeout,
        maxBuffer: 8 * 1024 * 1024,
      });
      const text = stdout.trim();
      if (!text) return { ok: false, error: stderr.trim() || "empty_orca_output" };
      try {
        return JSON.parse(text);
      } catch {
        return { ok: true, raw: text };
      }
    } catch (err) {
      const out = String(err.stdout || "").trim();
      if (out) {
        try {
          return JSON.parse(out);
        } catch {
          // 忽略非 JSON 输出
        }
      }
      return { ok: false, error: err.stderr?.trim() || err.message || "orca_cli_failed" };
    }
  }

  return {
    pmWorkspace,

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

    async getWorktreeStatuses() {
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
      return { ok: res?.ok !== false, worktrees, sessionMap };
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

    async launchSession({ mode = "pm", worktreePath, targetKind, hostId, modelId, effort, prompt }) {
      let targetWorktree = pmWorkspace;
      if (mode === "direct") {
        let worktrees = [];
        try {
          const statusRes = await this.getWorktreeStatuses();
          if (Array.isArray(statusRes?.worktrees)) worktrees = statusRes.worktrees;
        } catch {
          worktrees = [];
        }
        targetWorktree = resolveDirectWorktreeSelector(worktrees, worktreePath, targetKind);
      }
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
        "--prompt",
        guardedPrompt,
        "--json",
      ];
      if (modelId && modelId !== "default") {
        args.push("--model", modelId);
        if (effort) args.push("--effort", effort);
      }

      const res = await runOrca(args, 25000);
      if (res?.ok === false) {
        return { ok: false, error: formatOrcaError(res.error, "orca_launch_failed"), raw: res };
      }
      const handles = extractSessionHandle(res);
      return { ok: true, mode, targetWorktree, ...handles, raw: res };
    },

    async sendMessage(sessionId, text) {
      if (!sessionId) return { ok: false, error: "session_not_bound" };
      const res = await runOrca(["agent", "send", sessionId, text, "--json"], 20000);
      if (res?.ok === false) {
        return { ok: false, error: formatOrcaError(res.error, "orca_send_failed"), raw: res };
      }
      const r = res?.result || res;
      const receiptId =
        r.requestId ||
        r.receipt?.requestId ||
        r.receiptId ||
        r.id ||
        res?.id ||
        null;
      return { ok: true, receiptId: receiptId ? String(receiptId) : null, raw: res };
    },
  };
}
