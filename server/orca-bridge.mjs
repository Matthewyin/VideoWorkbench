import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PM_WORKSPACE = process.env.WORKBENCH_PM_WORKSPACE || "folder:pm-workspace";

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
        error: installedRes?.ok === false ? installedRes.error : undefined,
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
      if (res?.ok === false) return { ok: false, messages: [], error: res.error };
      const rawEntries =
        res?.result?.messages ||
        res?.result?.entries ||
        res?.result?.turns ||
        res?.messages ||
        res?.entries ||
        [];
      const messages = Array.isArray(rawEntries)
        ? rawEntries.map((m, idx) => ({
            id: m.id || m.requestId || `msg-${idx}`,
            role: m.role || m.sender || "assistant",
            text: typeof m.text === "string" ? m.text : typeof m.content === "string" ? m.content : JSON.stringify(m.content || ""),
            timestamp: m.timestamp || m.createdAt || null,
            state: m.state || null,
          }))
        : [];
      return { ok: true, state: res?.result?.state || res?.state || null, messages };
    },

    async launchSession({ mode = "pm", worktreePath, hostId, modelId, effort, prompt }) {
      const targetWorktree = mode === "pm" ? pmWorkspace : `path:${worktreePath}`;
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
        prompt,
        "--json",
      ];
      if (modelId) {
        args.push("--model", modelId);
        if (effort) args.push("--effort", effort);
      }

      const res = await runOrca(args, 25000);
      if (res?.ok === false) {
        return { ok: false, error: res.error || "orca_launch_failed", raw: res };
      }
      const handles = extractSessionHandle(res);
      return { ok: true, mode, targetWorktree, ...handles, raw: res };
    },

    async sendMessage(sessionId, text) {
      if (!sessionId) return { ok: false, error: "session_not_bound" };
      const res = await runOrca(["agent", "send", sessionId, text, "--json"], 20000);
      if (res?.ok === false) {
        return { ok: false, error: res.error || "orca_send_failed", raw: res };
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
