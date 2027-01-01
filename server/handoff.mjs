import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function readState(project) {
  if (project.cachedOffline || project.readOnlyLegacy) return null;
  const dir = path.join(project.paths.main, ".workbench");
  const file = path.join(dir, "state.json");
  try {
    if (fs.lstatSync(dir).isSymbolicLink() || !fs.lstatSync(file).isFile()) return null;
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    return state.slug && state.slug !== project.slug ? null : state;
  } catch { return null; }
}

export function boundary(state, task = {}) {
  const main = state.tracks?.main || {};
  const step = String(main.stage || "").match(/step\s*(\d+(?:\.\d+)?)/i)?.[1];
  const stage = main.majorStage || state.majorStage || (step ? "Step " + step :
    /已打回返修，等待主控处理/.test(main.stage) ? null : main.stage);
  return JSON.stringify([main.majorVersion ?? state.majorVersion ?? state.filmVersion ?? main.version ?? null,
    stage || null, main.batchId ?? state.batchId ?? null, task.version, task.stage, task.batch]);
}

export function waitKind(state) {
  const statuses = [state?.tracks?.main?.status,state?.status];
  for (const kind of ["generation","upload","render"]) {
    if (statuses.includes("waiting_"+kind)) return kind;
  }
  return waiting(state) ? "approval" : null;
}

export function switchBlocked(state, gates=[]) {
  return [state?.status,state?.tracks?.main?.status].includes("waiting_approval") ||
    gates.some(g=>g.kind !== "blocked_resolution") ||
    Boolean(state?.pendingGate && state.pendingGate.kind !== "blocked_resolution") ||
    (waitKind(state) === "approval" && !gates.length && ![state?.status,state?.tracks?.main?.status].includes("blocked"));
}

export function waiting(state) {
  const statuses = ["waiting_generation", "waiting_upload", "waiting_render", "waiting_approval", "needs_user", "blocked"];
  return Boolean(state?.pendingGate || statuses.includes(state?.tracks?.main?.status) || statuses.includes(state?.status));
}

export function hasFlight(state) {
  const active = a => ["working", "running", "queued", "submitted", "pending", "processing", "unknown", "waiting_generation", "waiting_upload", "waiting_render"].includes(a?.status ?? a?.state);
  const pending = value => Array.isArray(value) ? value.length : value && (typeof value !== "object" || Object.keys(value).length);
  return Boolean([state.tracks?.main?.status, state.status].some(s => ["waiting_generation", "waiting_upload", "waiting_render"].includes(s)) ||
    state.remote?.activeStage || pending(state.inFlight) || pending(state.tracks?.main?.inFlight) ||
    state.agents?.some(active) || state.budgets?.paidCalls?.some(active) ||
    Object.values(state.budgets || {}).some(b => b?.reserved > 0));
}

export function writeHandoff(project, state, jobs, strikes, reason) {
  const dir = project.paths.main;
  const file = path.join(dir, "HANDOFF.md");
  const start = "<!-- video-workbench:start -->", end = "<!-- video-workbench:end -->";
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error("交接路径不安全");
  const prev = stat ? fs.readFileSync(file, "utf8") : "";
  const first = prev.indexOf(start), last = prev.indexOf(end);
  if ((first < 0) !== (last < 0) || last < first || first !== prev.lastIndexOf(start) || last !== prev.lastIndexOf(end)) throw Error("交接区标记冲突");
  const text = v => String(v ?? "缺测").replace(/[<>\r\n]/g, " ").slice(0, 280);
  const main = state.tracks?.main || {};
  const balances = Object.entries(state.budgets || {}).filter(([, b]) => b && typeof b === "object" && "limit" in b)
    .map(([name, b]) => text(name) + " 余额 " + ([b.limit, b.used, b.reserved].every(Number.isFinite) ? b.limit - b.used - b.reserved : "缺测"));
  const routes = jobs.filter(j => j.session && !["failed", "cancelled"].includes(j.status));
  const pending = jobs.filter(j => !["done", "failed", "rejected", "transferred", "paused", "manual", "cancelled"].includes(j.status) && !j.next);
  const counts = Object.entries(strikes).filter(([, n]) => n).map(([k, n]) => k.slice(0, 10) + " × " + n);
  const events = [...(state.agents || []), ...(state.budgets?.paidCalls || []), ...(main.inFlight || [])];
  const lines = [
    start, "## 制片台交接 · " + text(project.slug) + " · " + new Date().toISOString(),
    "- 原因 " + text(reason) + "，版本、阶段、批次 " + text(boundary(state)),
    "- 主控旧回执 " + text(project.orca?.sessionId) + "，项目事项 " + text(project.orca?.itemId),
    "- 决策见 DECISIONS.md 和 reviews/ 原签批，待签 " + text(state.pendingGate?.scope || "无显式门禁") + "。交接不代表批准。",
    ...(project.decisions || []).slice(-5).map(d => "- 已记决策 " + [d.date, d.scope, d.decision].map(text).join(" · ")),
    "- 预算 " + (balances.join("，") || "以 .workbench/state.json 的 budgets 为准，余额缺测"),
    "- 未决事项 " + text(main.pending || main.detail || state.pendingGate?.title) + "，下一步 " + text(main.nextStep || state.nextStep || "核验断点再继续"),
    "- 返修计数 " + (counts.join("，") || "暂无受管打回记录") + "，在途任务见 .workbench/state.json 的 agents、remote、budgets.paidCalls 和 tracks.main.inFlight，核清前禁止重投。",
    ...events.map(a => "- 记录 " + (typeof a === "string" ? text(a) : [a?.taskId || a?.dispatchId || a?.id, a?.role, a?.status, a?.verdict, a?.reportPath || a?.path, a?.sessionId].map(text).join(" · "))),
    ...pending.map(j => "- 未结 " + [j.role, j.taskId || j.id, j.status, j.session || j.previous, j.receiptId, j.to].map(text).join(" · ")),
    ...routes.filter(j => j.result).slice(-10).map(j => "- 验收 " + [j.role, j.status, j.result, j.session].map(text).join(" · ")),
    "- 保留所有旧侧聊，迟到回执按任务号回原通道，未核销的费用和工作不得重新提交。", end,
  ].join("\n");
  const tmp = path.join(dir, ".workbench", "handoff-" + randomUUID());
  fs.writeFileSync(tmp, first < 0 ? prev + "\n" + lines + "\n" : prev.slice(0, first) + lines + prev.slice(last + end.length), { flag: "wx", mode: 0o600 });
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.mtimeMs !== stat?.mtimeMs) throw Error("交接文件已变更");
  fs.renameSync(tmp, file);
}
