import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { matrixDefaults } from "../web/matrix.mjs";
import { createUsageReader } from "./usage.mjs";
import { readState } from "./handoff.mjs";
import { createRooms } from "./rooms.mjs";
import { createDispatch } from "./dispatch.mjs";
import { openWorkbenchDb } from "./db.mjs";
import {
  DOC_ALLOWED_EXT_RE,
  DOC_MAX_BYTES,
  MARKDOWN_EXT_RE,
  OPEN_LOCAL_ALLOWED_EXT_RE,
  renderDocPageHtml,
} from "./doc-viewer.mjs";
import { createGateSigner, normalizeSignScope } from "./gate-signer.mjs";
import {
  buildLanEndpoints,
  createLanAuthManager,
  isAllowedHostAndOrigin,
  isDirectLoopbackRequest,
  isLoopbackHost,
  isValidListenHost,
  resolveSafeBaseUrl,
} from "./lan-auth.mjs";
import { createOrcaBridge, PENDING_GATE_GUARD_LINE, triggerPrefixForAgent } from "./orca-bridge.mjs";
import { renderQrSvg } from "./qr-svg.mjs";
import { createRemoteProbe } from "./remote-probe.mjs";
import { COLLECTIONS, directWorktreeForRoot, getConfiguredRoots, isExternalVolumeMounted, scanAllProjects, sortSummaries } from "./scanner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".pdf": "application/pdf",
  ".csv": "text/csv; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".srt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

const FORBIDDEN_MEDIA_RE = /(\.env($|\.)|secret|token|credential|id_rsa|private[-_]?key|(?:回执|receipt|drafts?)(?:[-_][^/]*)?\.json$|\.key$|\.pem$)/i;
const SAFE_UPLOAD_REL_RE = /^\.workbench\/uploads\/[A-Za-z0-9._-]+$/;
const SAFE_CACHE_FRAME_REL_RE = /^\.workbench\/cache\/frames\/[A-Za-z0-9._-]+$/;

const ATTACHMENT_IMAGE_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".heif": "image/heif",
};
const ATTACHMENT_DOC_MIME = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".csv": "text/csv",
  ".srt": "text/plain",
  ".vtt": "text/vtt",
};
const ATTACHMENT_ALLOWED_MIME = { ...ATTACHMENT_IMAGE_MIME, ...ATTACHMENT_DOC_MIME };
const ATTACHMENT_MAX_FILES = 6;
const ATTACHMENT_MAX_FILE_BYTES = 20 * 1024 * 1024;
const ATTACHMENT_MAX_BODY_BYTES = 36 * 1024 * 1024;
const ATTACHMENT_MAX_REF_COUNT = 8;

function isAllowedWorkbenchMedia(relPath) {
  const normalized = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized.includes("..")) return false;
  if (!SAFE_UPLOAD_REL_RE.test(normalized) && !SAFE_CACHE_FRAME_REL_RE.test(normalized)) return false;
  const base = path.posix.basename(normalized);
  if (base.startsWith(".") || FORBIDDEN_MEDIA_RE.test(base)) return false;
  return true;
}

function formatUploadTimestamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function sanitizeUploadStem(rawName = "", fallback = "attachment") {
  const base = path.basename(String(rawName || "").replace(/\\/g, "/"));
  const ext = path.extname(base);
  const stemRaw = ext ? base.slice(0, -ext.length) : base;
  const cleaned = stemRaw
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function sanitizeSingleLine(val, maxLen = 160) {
  return String(val ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, maxLen);
}

function sanitizeFrameMeta(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  if (raw.sourceRelPath) out.sourceRelPath = sanitizeSingleLine(raw.sourceRelPath, 240);
  if (raw.mode) out.mode = sanitizeSingleLine(raw.mode, 32);
  if (raw.aspect) out.aspect = sanitizeSingleLine(raw.aspect, 16);
  if (Number.isFinite(Number(raw.fps)) && Number(raw.fps) > 0) out.fps = Number(raw.fps);
  if (Number.isFinite(Number(raw.currentTimeSec)) && Number(raw.currentTimeSec) >= 0) {
    out.currentTimeSec = +Number(raw.currentTimeSec).toFixed(3);
  }
  if (raw.localFrame != null && Number.isFinite(Number(raw.localFrame))) {
    out.localFrame = Math.max(0, Math.round(Number(raw.localFrame)));
  }
  if (raw.globalFrame != null && Number.isFinite(Number(raw.globalFrame))) {
    out.globalFrame = Math.max(0, Math.round(Number(raw.globalFrame)));
  }
  if (raw.chunkId) out.chunkId = sanitizeSingleLine(raw.chunkId, 48);
  if (raw.shotId) out.shotId = sanitizeSingleLine(raw.shotId, 48);
  if (raw.withRuler) out.withRuler = true;
  if (raw.label) out.label = sanitizeSingleLine(raw.label, 120);
  return Object.keys(out).length > 0 ? out : null;
}

function hasHeicFtypHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (buf.subarray(4, 8).toString("ascii") !== "ftyp") return false;
  const brand = buf.subarray(8, 12).toString("ascii").toLowerCase();
  return /^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1)$/.test(brand);
}

function formatFrameTimecode(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(Math.floor(s % 60)).padStart(2, "0");
  const cs = String(Math.floor((s % 1) * 100)).padStart(2, "0");
  return `${mm}:${ss}.${cs}`;
}

function resolveProjectAttachments(projectRoot, rawAttachments) {
  if (rawAttachments === undefined || rawAttachments === null) return { ok: true, items: [] };
  if (!Array.isArray(rawAttachments)) return { ok: false, error: "invalid_attachments" };
  if (rawAttachments.length === 0) return { ok: true, items: [] };
  if (rawAttachments.length > ATTACHMENT_MAX_REF_COUNT) {
    return { ok: false, error: "too_many_attachments" };
  }
  const uploadsDir = path.join(projectRoot, ".workbench", "uploads");
  let uploadsReal = null;
  try {
    const dirStat = fs.lstatSync(uploadsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, error: "attachment_path_forbidden" };
    }
    uploadsReal = fs.realpathSync(uploadsDir);
  } catch {
    return { ok: false, error: "attachment_not_found" };
  }

  const items = [];
  for (const raw of rawAttachments) {
    const relPath = String(raw?.relPath || "").trim().replace(/\\/g, "/");
    if (!SAFE_UPLOAD_REL_RE.test(relPath) || relPath.includes("..")) {
      return { ok: false, error: "attachment_path_forbidden" };
    }
    const fileName = path.posix.basename(relPath);
    if (fileName.startsWith(".") || FORBIDDEN_MEDIA_RE.test(fileName)) {
      return { ok: false, error: "attachment_path_forbidden" };
    }
    const ext = path.posix.extname(fileName).toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(ATTACHMENT_ALLOWED_MIME, ext)) {
      return { ok: false, error: "unsupported_attachment_type" };
    }
    const absCandidate = path.join(projectRoot, relPath);
    let st;
    try {
      st = fs.lstatSync(absCandidate);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, error: "attachment_path_forbidden" };
      }
    } catch {
      return { ok: false, error: "attachment_not_found" };
    }
    const absReal = fs.realpathSync(absCandidate);
    if (!isSubPath(uploadsReal, absReal)) {
      return { ok: false, error: "attachment_path_forbidden" };
    }
    const kind = raw?.kind === "canvas_frame" ? "canvas_frame" : "upload";
    const originalName = raw?.originalName ? sanitizeSingleLine(raw.originalName, 120) : fileName;
    const frameMeta = sanitizeFrameMeta(raw?.frameMeta);
    items.push({
      fileName,
      originalName,
      relPath,
      absPath: absReal,
      mimeType: ATTACHMENT_ALLOWED_MIME[ext],
      sizeBytes: st.size,
      isImage: Boolean(ATTACHMENT_IMAGE_MIME[ext]),
      kind,
      frameMeta,
    });
  }
  return { ok: true, items };
}

function formatAttachmentPromptBlock(resolvedAttachments = []) {
  if (!Array.isArray(resolvedAttachments) || resolvedAttachments.length === 0) return "";
  const lines = [];
  resolvedAttachments.forEach((item, idx) => {
    const k = idx + 1;
    if (item.kind === "canvas_frame") {
      const fm = item.frameMeta || {};
      const parts = [
        `[画布抓帧 #${k}] 产物：${fm.sourceRelPath || "当前画布"}（${fm.aspect || fm.mode || "默认"}）`,
      ];
      if (fm.currentTimeSec != null) parts.push(`时间码：${formatFrameTimecode(fm.currentTimeSec)}`);
      if (fm.localFrame != null) parts.push(`段内帧：F${fm.localFrame}`);
      if (fm.globalFrame != null) parts.push(`全局帧：F${fm.globalFrame}`);
      if (fm.chunkId) parts.push(`分段：${fm.chunkId}`);
      if (fm.shotId) parts.push(`镜号：${fm.shotId}`);
      if (fm.withRuler) parts.push("已叠五分区甜区标尺");
      lines.push(parts.join("｜"));
      lines.push(`  截图路径：${item.absPath}（请先用读图工具查看该帧截图再定位修改）`);
    } else {
      lines.push(`[主人附件 #${k}] 文件：${item.originalName || item.fileName}｜路径：${item.absPath}（请先用读图/读文件工具读取该文件）`);
    }
  });
  return `\n\n${lines.join("\n")}`;
}

function summarizeAttachmentsForEvent(resolvedAttachments = []) {
  return resolvedAttachments.map((a) => ({
    fileName: a.fileName,
    originalName: a.originalName || a.fileName,
    relPath: a.relPath,
    kind: a.kind,
    isImage: a.isImage,
    sizeBytes: a.sizeBytes,
    ...(a.frameMeta ? { frameMeta: a.frameMeta } : {}),
  }));
}

function publicProject(project) {
  const select = (obj, keys) => Object.fromEntries(keys.filter(k => obj?.[k] !== undefined).map(k => [k, obj[k]]));
  const safe = (obj, keys) => select(obj, keys.filter(k => ["number","string","boolean"].includes(typeof obj?.[k]) &&
    !/orca_session_id:|msg_[a-z0-9]+/i.test(obj[k])));
  const rows = (list,keys) => Array.isArray(list) ? list.map(row=>safe(row,keys)) : [];
  const copy = safe(project, ["slug","title","skill","generation","readOnlyLegacy","cachedOffline","status","isBlockedPause",
    "currentStageLabel","pendingGatesCount","updatedAt","hasSessionAlert","sessionAlertState","hasIdleStall"]);
  copy.colors=safe(project.colors,["background","subtitle","outline"]);
  copy.canvas=safe(project.canvas,["width","height","fps"]);
  copy.paths=safe(project.paths,["main","archival","minitool"]);
  copy.tracksSummary=(project.tracksSummary || []).map(t=>({...safe(t,["id","label","status","detail"]),versions:t.versions}));
  // 画幅清单、签批原件和设计令牌均可能包含制片过程的内部字段。
  function displayTokens(tokens) {
    const zones={};
    for (const k of ["bottomClear","header","leftTag","subject","subtitle","topClear","watermark","youtubeBadge"]) {
      const value=tokens?.safe?.[k];
      if (Array.isArray(value) && value.every(Number.isFinite)) zones[k]=value;
      else if (value && typeof value==="object") zones[k]=safe(value,["x","y","left","top","right","bottom","x0","y0","x1","y1","w","h","width","height"]);
    }
    const bounds=tokens?.subtitle?.xBounds;
    return {canvas:safe(tokens?.canvas,["width","height","fps"]),safe:zones,
      subtitle:{xBounds:Array.isArray(bounds)&&bounds.every(Number.isFinite)?bounds:undefined}};
  }
  if (project.profiles) {
    copy.designTokens=displayTokens(project.designTokens);
    copy.profiles={};
    for (const k of ["9x16","16x9"]) {
      const profile=project.profiles[k];
      if (profile) copy.profiles[k]={exists:Boolean(profile.exists),canvas:safe(profile.canvas,["width","height","fps"]),designTokens:displayTokens(profile.designTokens)};
    }
  }
  if (project.steps) copy.steps=project.steps.map(step=>{
    const evidence={};
    for (const role of ["user","independent"]) {
      const review=step.reviewEvidence?.[role];
      if (review) evidence[role]=safe(review,["scope","decision","role"]);
    }
    return {...safe(step,["id","group","label","status","gateScope","defaultLens"]),reviewEvidence:Object.keys(evidence).length?evidence:null,
      details:{chunks:rows(step.details?.chunks,["id","state","signature"])}};
  });
  Object.assign(copy,select(project,["chunkRanges","shots","ttsCompliance","cabinets"]));
  if (project.pendingGates) copy.pendingGates=project.pendingGates.map(g=>({
    ...safe(g,["gateId","scope","title","kind","version","reviewId","description","canonicalApproveText","signature","autoSynthesized","qrImageUrl","taskSpaceName"]),
    artifacts:rows(g.artifacts,["relPath","path","label","url"]),
    candidateModels:rows(g.candidateModels,["agent","model","providerFamily","effort","costHint"]),
    routeOptions:rows(g.routeOptions,["id","value","title","label","summary","description"]),
  }));
  const orca = project.orca;
  copy.orca = orca && { mode: orca.mode, liveState: orca.liveState, sessionId: orca.sessionId?.slice(-8) };
  if (project.lastRejectedGate) copy.lastRejectedGate = { ...safe(project.lastRejectedGate, ["scope","rejectedAt"]), note: "请在本机查看返修意见" };
  if (project.agents) {
    copy.messages = [];
    copy.handoff = [];
    copy.decisions = [];
    copy.agents = project.agents.map(a => safe(a, ["role","stage","label","agent","model","effort","providerFamily","status","verdict","updatedAt"]));
    copy.remote = { ...safe(project.remote, ["host","activeStage","framesDone","totalFrames","lastProbedAt"]),
      services:safe(project.remote?.services,["tts8000","asr8001"]),processes:[],logTail:[] };
    copy.budgets = { paidCalls:[], twoStrikeAlerts:[] };
    for (const [k,b] of Object.entries(project.budgets || {})) {
      if (Number.isFinite(b?.limit) || b?.limit === null) copy.budgets[k] = safe(b,["limit","used","reserved"]);
    }
    if (project.sessionAlert) copy.sessionAlert = { ...safe(project.sessionAlert,["state","agent","isTransient","consecutiveFailures","maxAttempts","attempt","nextRetryAt"]), errorText:"会话异常，请在本机查看" };
    if (project.idleStall) copy.idleStall = safe(project.idleStall, ["state","stage","detectedAt"]);
  }
  return copy;
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const req = res.req;
  const privateFields = req?.method === "POST" && req.url.startsWith("/api/projects/") && !isDirectLoopbackRequest(req);
  const body = JSON.stringify(obj, privateFields ? (k,v) =>
    ["sessionId","chatId","requestId","receiptId","reference","ref","receipt","raw"].includes(k) ? undefined : v : undefined);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req, limitBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) {
      throw new Error("payload_too_large");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function toAsciiPinyin(text = "") {
  if (!/[\u4e00-\u9fff]/.test(text)) return text;
  try {
    const py = [
      "import ctypes, ctypes.util, sys",
      "cf = ctypes.cdll.LoadLibrary(ctypes.util.find_library('CoreFoundation'))",
      "cf.CFStringCreateWithCString.restype = ctypes.c_void_p",
      "cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]",
      "cf.CFStringCreateMutableCopy.restype = ctypes.c_void_p",
      "cf.CFStringCreateMutableCopy.argtypes = [ctypes.c_void_p, ctypes.c_long, ctypes.c_void_p]",
      "cf.CFStringTransform.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_bool]",
      "cf.CFStringGetCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]",
      "raw = sys.argv[1].encode('utf-8')",
      "s = cf.CFStringCreateWithCString(None, raw, 0x08000100)",
      "m = cf.CFStringCreateMutableCopy(None, 0, s)",
      "t = cf.CFStringCreateWithCString(None, b'Any-Latin; Latin-ASCII', 0x08000100)",
      "cf.CFStringTransform(m, None, t, False)",
      "buf = ctypes.create_string_buffer(max(512, len(raw) * 4))",
      "cf.CFStringGetCString(m, buf, len(buf), 0x08000100)",
      "print(buf.value.decode('utf-8', 'ignore'))",
    ].join("; ");
    return execFileSync("python3", ["-c", py, String(text).slice(0, 80)], {
      encoding: "utf8",
      timeout: 3000,
    }).trim();
  } catch {
    return text;
  }
}

function slugify(input = "") {
  const cleaned = String(input || "")
    .trim()
    .replace(/[，。！？、；：""''（）【】《》].*$/u, "")
    .replace(/^(请帮我|帮我|开始)?(制作|拍摄|做一期|做个|做)/u, "")
    .replace(/(科普视频|短视频|拆解视频|视频)$/u, "")
    .trim();
  const ascii = toAsciiPinyin(cleaned || input);
  const s = String(ascii || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return s || `proj-${Date.now().toString(36)}`;
}

function isSubPath(parentReal, childReal) {
  const rel = path.relative(parentReal, childReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isPathForbidden(relPath) {
  const normalized = String(relPath || "").replace(/\\/g, "/");
  const segments = normalized.split("/");
  // 禁止目录穿越及访问 .workbench 内部运行状态文件
  if (segments.some((s) => s === ".." || s.toLowerCase() === ".workbench")) return true;
  if (segments.some((s) => FORBIDDEN_MEDIA_RE.test(s))) return true;
  return FORBIDDEN_MEDIA_RE.test(normalized);
}

function isEmptyOrphanDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const entries = fs.readdirSync(dirPath).filter((name) => name !== ".DS_Store");
    return entries.length === 0;
  } catch {
    return false;
  }
}

function logServerError(req, pathname, status, slug, errObj) {
  const level = status >= 500 ? "ERROR" : "WARN";
  const errStr = typeof errObj === "string" ? errObj : JSON.stringify(errObj ?? "unknown_error");
  console.error(`[video-workbench] ${new Date().toISOString()} ${level} ${req.method} ${pathname} status=${status} slug=${slug || "-"} error=${errStr}`);
}

function streamFileWithRange(req, res, filePath, extraHeaders = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      sendJson(res, 404, { ok: false, error: "not_found" });
      return;
    }
  } catch {
    sendJson(res, 404, { ok: false, error: "not_found" });
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const total = stat.size;
  const range = req.headers.range;

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m) {
      res.writeHead(416, { "content-range": `bytes */${total}` });
      res.end();
      return;
    }
    const start = m[1] ? Number(m[1]) : 0;
    const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
      res.writeHead(416, { "content-range": `bytes */${total}` });
      res.end();
      return;
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      "content-type": contentType,
      "content-length": chunkSize,
      "content-range": `bytes ${start}-${end}/${total}`,
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    "content-type": contentType,
    "content-length": total,
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  fs.createReadStream(filePath).pipe(res);
}

function appendDecisionRow(projectDir, { scope, decision, decider, note = "" }) {
  const decPath = path.join(projectDir, "DECISIONS.md");
  const dateStr = new Date().toISOString().slice(0, 10);
  if (!fs.existsSync(decPath)) {
    fs.writeFileSync(
      decPath,
      "# 制作决策记录\n\n| 日期 / 编号 | 适用范围及版本 | 决定和理由 | 决定人 / 原始依据 | 被替代项 | 受影响镜头、文件与复核范围 |\n| --- | --- | --- | --- | --- | --- |\n",
      "utf8",
    );
  }
  const safeCell = (s) => String(s || "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const line = `| ${dateStr} | ${safeCell(scope)} | ${safeCell(decision)} | ${safeCell(decider)} | 无 | ${safeCell(note)} |\n`;
  fs.appendFileSync(decPath, line, "utf8");
}

function buildLaunchPrompt({ skill, brief, slug, projectPath, stateDir, repoRoot = REPO_ROOT, hostId, options = {} }) {
  const prefix = hostId === "codex" ? "$" : "/";
  const parts = [`${prefix}${skill}`, `项目 slug: ${slug}`];
  if (projectPath) {
    parts.push(`项目目录: ${projectPath}`);
  }
  if (options.supplementForLegacySlug) {
    parts.push(`这是对历史旧片 ${options.supplementForLegacySlug} 的独立单补任务（${options.supplementKind || "archival"}），严禁修改旧片主目录。`);
  }
  if (options.tier) parts.push(`档位: ${options.tier}`);
  if (options.voiceMode) parts.push(`声音路线: ${options.voiceMode}`);
  if (options.aspect) parts.push(options.aspect === "dual" ? "16:9 与 9:16 双画幅同出，每幅交无水印和水印版" : `画幅 ${options.aspect}`);
  if (!options.supplementForLegacySlug) {
    const scenic = skill === "scenic-history-video";
    if (scenic) parts.push("老照片短片同画幅交付，每版不超过 60 秒");
    if (skill === "cooking-process-video" && options.aspect === "dual") parts.push("双画幅预算 ×2，付款前单独确认");
    const channels = {
      wechatArticle: "公众号口播长文 news", xhsTopic: "小红书 3:4 主题图文",
      ...(scenic ? { wechatPhotos: "公众号 9:16 装裱贴图 newspic", xhsArchival: "小红书 3:4 老照片图文" } : {}),
      youtube: "YouTube Studio 水印版中英双语草稿",
    };
    for (const [key, label] of Object.entries(channels)) parts.push(`${options[key] ? "启用" : "关闭"}${label}`);
    parts.push("仅存草稿，禁止发布");
  }
  if (options.architecture) parts.push("启用 --architecture");
  if (options.with3d) parts.push("启用 --with-3d");
  if (options.minitool) parts.push("启用 Step 6.5 小红书互动小工具");
  if (options.supplementKind === "minitool" && options.supplementForLegacySlug) {
    parts.push(`展品 slug 为 ${options.supplementForLegacySlug}，先在 ${stateDir}/source 制作，通过审核后使用 shared/register-exhibit.mjs 注册到 ${projectPath}。禁止在展品目录创建 .workbench 或其他非交付文件。`);
  }
  const wbGuide = stateDir
    ? `\n\n【制片台联动要求】工作台已在 ${stateDir}/.workbench/state.json 建立旁路跟踪：阶段推进、派发子 Agent 或挂起人工门禁时，请调用 \`python3 ${path.join(repoRoot, "scripts/wb_state.py")} patch --project "${stateDir}" --json '...'\` 同步实时进度与待拍板门禁；主人确认引擎门禁落签时共用 \`python3 ${path.join(repoRoot, "scripts/wb_sign.py")}\`。${PENDING_GATE_GUARD_LINE}`
    : `\n\n【制片台联动要求】${PENDING_GATE_GUARD_LINE}`;
  return `${parts.join("；")}\n\n需求：${brief}${wbGuide}`;
}

function buildFailoverPrompt({ proj, hostId, oldSessionId, note, repoRoot = REPO_ROOT }) {
  const prefix = triggerPrefixForAgent(hostId);
  const projectDir = proj.paths.main;
  const wbStateScript = path.join(repoRoot, "scripts/wb_state.py");
  const wbSignScript = path.join(repoRoot, "scripts/wb_sign.py");
  const lines = [
    `${prefix}${proj.skill}`,
    `项目 slug: ${proj.slug}`,
    `项目目录: ${projectDir}`,
    `当前阶段: ${proj.currentStageLabel || proj.status || "未知"}`,
    `交接类型: 跨模型原地接力续跑${oldSessionId ? `（原会话 ${oldSessionId} 异常中断或由主人手动切换）` : ""}`,
    "",
    "【原地接力硬性纪律】",
    "1. 严禁重新初始化、覆盖或删除已有文件与已落签回执。",
    "2. 请先只读读取项目目录下的 `.workbench/state.json`、`DECISIONS.md`、`HANDOFF.md`（若存在）、`reviews/` 及最新产物，核清已完成工序与当前断点。",
    "3. 直接从断点继续执行后续步骤，严禁重跑已通过且已落签的步骤；仅存草稿，禁止发布。",
    `4. 继续调用 \`python3 ${wbStateScript} patch --project "${projectDir}" --json '...'\` 同步实时进度与门禁；引擎门禁落签共用 \`python3 ${wbSignScript}\`。`,
    `5. ${PENDING_GATE_GUARD_LINE}`,
  ];
  if (note) {
    lines.push("", `【主人补充要求】${note}`);
  }
  return lines.join("\n");
}

function loadOrCreateCsrfToken(dataDir) {
  const tokenPath = path.join(dataDir, "csrf-token");
  try {
    if (fs.existsSync(tokenPath)) {
      const existing = fs.readFileSync(tokenPath, "utf8").trim();
      if (/^[0-9a-f]{48}$/.test(existing)) return existing;
    }
  } catch {
    // 读取失败时回退生成新令牌
  }
  const generated = crypto.randomBytes(24).toString("hex");
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(tokenPath, generated, { mode: 0o600 });
  } catch {
    // 写入失败仍保留内存令牌确保服务可用
  }
  return generated;
}

export function createWorkbenchServer({
  repoRoot = REPO_ROOT,
  dataDir = process.env.WORKBENCH_DATA_DIR || path.join(REPO_ROOT, ".data"),
  host = process.env.HOST || "127.0.0.1",
  port = Number(process.env.PORT || 18420),
  orcaBin = process.env.WORKBENCH_ORCA_BIN || process.env.ORCA_CLI_COMMAND || "orca",
  openBin = process.env.WORKBENCH_OPEN_BIN || (process.platform === "darwin" ? "open" : "xdg-open"),
  allowLan = false,
  statePollMs = 2500,
  runtimePollMs = 8000,
  autoRetryDelayMs = 12000,
  idleStallGraceMs = 15000,
  usageReader = createUsageReader(),
  roomClock, roomRun,
  managed = false,
  mailFile,
} = {}) {
  if (!isValidListenHost(host)) {
    throw new Error(`Refusing to bind invalid host "${host}". Only loopback, 0.0.0.0, ::, or a local network interface address is allowed.`);
  }

  const lanEnabled = !isLoopbackHost(host) || Boolean(allowLan);
  const lanAuth = createLanAuthManager({ dataDir });
  const db = openWorkbenchDb(dataDir);
  const orcaBridge = createOrcaBridge({ orcaBin, mailFile });
  const gateSigner = createGateSigner({ repoRoot });
  const remoteProbe = createRemoteProbe();
  const csrfToken = loadOrCreateCsrfToken(dataDir);
  const webRoot = path.join(repoRoot, "web");

  let lastScan = null;
  let lastScanAt = 0;
  let watchers = [];
  const projectWatchers = new Map();
  const sseClients = new Set();
  let broadcastTimer = null;
  let runtimeTimer = null;
  let stateWatchTimer = null;
  let lastBroadcastFingerprint = "";
  let closed = false;
  let healthPollBusy = false;
  const sessionHealthMap = new Map();
  const sessionIdleMap = new Map();
  const lastSessionMessageAtMap = new Map();
  const retryTimers = new Map();
  const rooms=createRooms({db,orcaBin,mailFile,now:roomClock,run:roomRun,usage:usageReader,
    projects:()=>[...(lastScan?.detailsBySlug.values()||[])],changed:()=>scheduleRefreshBroadcast("rooms")});
  const dispatch = createDispatch({
    rooms,
    db, managed, bridge: orcaBridge, signer: gateSigner, usage: usageReader,
    projects: () => [...(lastScan?.detailsBySlug.values() || [])],
    changed: () => scheduleRefreshBroadcast("dispatch"),
  });

  function getRecoverySettings() {
    const saved = db.getKv("recovery_settings", null);
    return {
      autoRetryBusy: managed && saved?.autoRetryBusy !== false,
      available: managed,
      maxAutoRetries: 2,
    };
  }

  function cancelRetryTimer(slug) {
    const timer = retryTimers.get(slug);
    if (timer) {
      clearTimeout(timer);
      retryTimers.delete(slug);
    }
  }

  function getPublicSessionAlert(slug) {
    const entry = sessionHealthMap.get(slug);
    if (!entry || (entry.state !== "retrying" && entry.state !== "stalled_error")) return null;
    return {
      state: entry.state,
      sessionId: entry.sessionId,
      agent: entry.agent || null,
      errorText: entry.errorText || "",
      isTransient: Boolean(entry.isTransient),
      consecutiveFailures: entry.consecutiveFailures || 0,
      maxAttempts: entry.maxAttempts || 2,
      attempt: entry.consecutiveFailures || 0,
      nextRetryAt: entry.nextRetryAt || null,
      detectedAt: entry.detectedAt || null,
      lastCheckedAt: entry.lastCheckedAt || null,
    };
  }

  function applySessionAlertsOverlay(scanned) {
    if (!scanned) return scanned;
    const detailsBySlug = new Map();
    for (const [slug, detail] of scanned.detailsBySlug.entries()) {
      const alert = getPublicSessionAlert(slug);
      const idleStall = sessionIdleMap.get(slug) || null;
      detailsBySlug.set(slug, { ...detail, sessionAlert: alert, idleStall });
    }
    const projects = sortSummaries(
      scanned.projects.map((p) => {
        const alert = getPublicSessionAlert(p.slug);
        const idleStall = sessionIdleMap.get(p.slug) || null;
        return {
          ...p,
          hasSessionAlert: Boolean(alert),
          sessionAlertState: alert?.state || null,
          hasIdleStall: Boolean(idleStall),
        };
      }),
    );
    return { ...scanned, projects, detailsBySlug };
  }

  function emitProjectUpdatedNow(reason, slug = null) {
    if (closed) return;
    lastScanAt = 0;
    try {
      const scanned = refreshScan({ force: true });
      syncProjectWatchers(scanned);
      lastBroadcastFingerprint = computeProjectsFingerprint(scanned);
      broadcastSse("project_updated", {
        reason,
        ...(slug ? { slug } : {}),
        externalVolumeMounted: scanned.externalVolumeMounted,
        count: scanned.projects.length,
        at: new Date().toISOString(),
      });
    } catch {
      // 避免广播异常影响常驻服务
    }
  }

  function broadcastSse(eventName, payload) {
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(data);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function computeProjectsFingerprint(scanned) {
    const items = [...scanned.detailsBySlug.values()]
      .sort((a, b) => String(a.slug || "").localeCompare(String(b.slug || "")))
      .map((p) => ({
        slug: p.slug || "",
        status: p.status || "",
        currentStageLabel: p.currentStageLabel || "",
        updatedAt: p.updatedAt || "",
        pendingGates: (Array.isArray(p.pendingGates) ? p.pendingGates : []).map((g) => ({
          gateId: g.gateId || "",
          scope: g.scope || "",
          kind: g.kind || "",
          title: g.title || "",
          signature: g.signature || "",
          descLen: String(g.description || "").length,
          artCount: Array.isArray(g.artifacts) ? g.artifacts.length : 0,
        })),
        lastRejectedAt: p.lastRejectedGate?.rejectedAt || "",
        agentsCount: Array.isArray(p.agents) ? p.agents.length : 0,
        agents: (Array.isArray(p.agents) ? p.agents : []).map((a) => ({
          status: a.status || a.state || "",
          verdict: a.verdict || "",
          updatedAt: a.updatedAt || "",
        })),
        sessionAlert: p.sessionAlert ? {
          state: p.sessionAlert.state,
          consecutiveFailures: p.sessionAlert.consecutiveFailures,
          errorText: p.sessionAlert.errorText,
          nextRetryAt: p.sessionAlert.nextRetryAt,
        } : null,
        idleStall: p.idleStall ? {
          state: p.idleStall.state,
          stage: p.idleStall.stage,
          lastAssistantText: p.idleStall.lastAssistantText,
        } : null,
        processDocsCount: Array.isArray(p.cabinets?.processDocs) ? p.cabinets.processDocs.length : 0,
        videosCount: Array.isArray(p.cabinets?.videos) ? p.cabinets.videos.length : 0,
      }));
    return crypto.createHash("sha256").update(JSON.stringify(items)).digest("hex");
  }

  function syncProjectWatchers(scanned) {
    const desired = new Set();
    for (const p of scanned.detailsBySlug.values()) {
      // 跳过历史旧片和离线缓存项目，严禁全盘递归监听海量素材库
      if (p.readOnlyLegacy || p.cachedOffline) continue;
      const mainDir = p.paths?.main;
      if (!mainDir) continue;
      for (const candidate of [mainDir, path.join(mainDir, ".workbench"), path.join(mainDir, "reviews")]) {
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
            desired.add(fs.realpathSync(candidate));
          }
        } catch {
          // 忽略外置盘瞬时移除或无权限目录
        }
      }
    }

    for (const [watchedDir, w] of projectWatchers) {
      if (!desired.has(watchedDir)) {
        try {
          w.close();
        } catch {
          // 忽略关闭错误
        }
        projectWatchers.delete(watchedDir);
      }
    }

    for (const dir of desired) {
      if (projectWatchers.has(dir)) continue;
      try {
        const w = fs.watch(dir, { recursive: false }, () => {
          scheduleRefreshBroadcast("project_fs_change");
        });
        w.on("error", () => {});
        projectWatchers.set(dir, w);
      } catch {
        // 跳过不支持 watch 的目录
      }
    }
  }

  function refreshScan({ force = false, orcaSessionMap = null } = {}) {
    const now = Date.now();
    if (!force && lastScan && now - lastScanAt < 1500) return applySessionAlertsOverlay(lastScan);
    lastScan = scanAllProjects({ db, orcaSessionMap, remoteProbe });
    lastScanAt = now;
    return applySessionAlertsOverlay(lastScan);
  }

  function scheduleRefreshBroadcast(reason = "fs_change") {
    // 写后立即失效扫描缓存，确保紧随其后的无 refresh 参数 GET 读取最新磁盘状态
    lastScanAt = 0;
    if (broadcastTimer) clearTimeout(broadcastTimer);
    broadcastTimer = setTimeout(() => {
      try {
        const scanned = refreshScan({ force: true });
        syncProjectWatchers(scanned);
        lastBroadcastFingerprint = computeProjectsFingerprint(scanned);
        broadcastSse("project_updated", {
          reason,
          externalVolumeMounted: scanned.externalVolumeMounted,
          count: scanned.projects.length,
          at: new Date().toISOString(),
        });
      } catch {
        // 避免监听异常崩掉常驻服务
      }
    }, 350);
  }

  function setupWatchers() {
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // 忽略关闭错误
      }
    }
    watchers = [];
    const roots = getConfiguredRoots(db);
    for (const r of roots) {
      if (!r.mounted) continue;
      const watchTargets = [r.realPath];
      const projectsSubdir = path.join(r.realPath, "projects");
      try {
        if (fs.existsSync(projectsSubdir) && fs.statSync(projectsSubdir).isDirectory()) {
          watchTargets.push(fs.realpathSync(projectsSubdir));
        }
      } catch {
        // 忽略探测异常
      }
      for (const target of watchTargets) {
        try {
          const watcher = fs.watch(target, { recursive: false }, () => {
            scheduleRefreshBroadcast("root_change");
          });
          watcher.on("error", () => {});
          watchers.push(watcher);
        } catch {
          // 跳过不支持 watch 的目录
        }
      }
    }
  }

  function startStateWatchLoop() {
    if (stateWatchTimer) return;
    const interval = Number(statePollMs);
    if (!Number.isFinite(interval) || interval <= 0) return;
    stateWatchTimer = setInterval(() => {
      if (sseClients.size === 0) return;
      try {
        const scanned = refreshScan({ force: true });
        syncProjectWatchers(scanned);
        const fp = computeProjectsFingerprint(scanned);
        if (fp !== lastBroadcastFingerprint) {
          lastBroadcastFingerprint = fp;
          broadcastSse("project_updated", {
            reason: "state_diff",
            externalVolumeMounted: scanned.externalVolumeMounted,
            count: scanned.projects.length,
            at: new Date().toISOString(),
          });
        }
      } catch {
        // 避免巡检异常影响常驻服务
      }
    }, interval);
    stateWatchTimer.unref?.();
  }

  function scheduleAutoRetry({ slug, sessionId, attempt, maxAttempts, errorText }) {
    cancelRetryTimer(slug);
    const delay = Math.max(0, Number(autoRetryDelayMs) || 0);
    const timer = setTimeout(async () => {
      retryTimers.delete(slug);
      if (closed) return;
      try {
        const latestScanned = refreshScan({ force: true });
        const latestProj = latestScanned.detailsBySlug.get(slug);
        if (
          !latestProj ||
          latestProj.readOnlyLegacy ||
          latestProj.cachedOffline ||
          latestProj.pendingGates.length > 0 ||
          latestProj.orca?.sessionId !== sessionId
        ) {
          sessionHealthMap.delete(slug);
          emitProjectUpdatedNow("session_retry_cancelled", slug);
          return;
        }
        const curEntry = sessionHealthMap.get(slug);
        if (!curEntry || curEntry.sessionId !== sessionId || curEntry.state !== "retrying") {
          return;
        }
        const settings = getRecoverySettings();
        if (!settings.autoRetryBusy) {
          sessionHealthMap.set(slug, {
            ...curEntry,
            state: "stalled_error",
            nextRetryAt: null,
            lastCheckedAt: new Date().toISOString(),
          });
          emitProjectUpdatedNow("session_stalled_error", slug);
          return;
        }

        const recheck = await orcaBridge.inspectSessionHealth(sessionId);
        if (closed) return;
        if (!recheck.ok) return;
        if (!recheck.hasError) {
          sessionHealthMap.delete(slug);
          emitProjectUpdatedNow("session_recovered", slug);
          return;
        }

        const sendRes = await dispatch.manager(latestProj, { kind: "auto", text: "继续", attempt });
        if (closed) return;
        if (fs.existsSync(path.join(latestProj.paths.main, ".workbench", "state.json"))) {
          await gateSigner.recordEvent(latestProj.paths.main, "session_auto_retry", {
            attempt,
            maxAttempts,
            error: recheck.errorText || errorText,
            sessionId,
            ok: sendRes.ok,
            receiptId: sendRes.receiptId || null,
          });
        }
        const nextState = !sendRes.ok && attempt >= maxAttempts ? "stalled_error" : "retrying";
        sessionHealthMap.set(slug, {
          ...curEntry,
          state: nextState,
          errorText: recheck.errorText || errorText,
          nextRetryAt: null,
          lastCheckedAt: new Date().toISOString(),
        });
        emitProjectUpdatedNow("session_auto_retry_sent", slug);
      } catch {
        // 避免定时器回调异常影响常驻服务
      }
    }, delay);
    timer.unref?.();
    retryTimers.set(slug, timer);
  }

  async function inspectActiveSessionsHealth(scanned) {
    if (closed || healthPollBusy) return;
    healthPollBusy = true;
    try {
      const settings = getRecoverySettings();
      const maxAttempts = settings.maxAutoRetries || 2;
      const candidates = [...scanned.detailsBySlug.values()]
        .filter((p) => (
          !p.readOnlyLegacy &&
          !p.cachedOffline &&
          p.pendingGates.length === 0 &&
          p.status === "running" &&
          Boolean(p.orca?.sessionId) && dispatch.canInspect(p)
        ))
        .slice(0, 3);
      const candidateSlugs = new Set(candidates.map((p) => p.slug));
      let changed = false;

      // 清理已不再活跃或已更换状态的旧告警与孤儿停机记录
      for (const [slug] of sessionHealthMap) {
        if (!candidateSlugs.has(slug)) {
          cancelRetryTimer(slug);
          sessionHealthMap.delete(slug);
          changed = true;
        }
      }
      for (const [slug] of sessionIdleMap) {
        if (!candidateSlugs.has(slug)) {
          sessionIdleMap.delete(slug);
          changed = true;
        }
      }

      for (const proj of candidates) {
        if (closed) return;
        const slug = proj.slug;
        const sessionId = proj.orca.sessionId;
        const prev = sessionHealthMap.get(slug);
        if (prev && prev.sessionId !== sessionId) {
          cancelRetryTimer(slug);
          sessionHealthMap.delete(slug);
          changed = true;
        }
        const prevIdle = sessionIdleMap.get(slug);
        if (prevIdle && prevIdle.sessionId !== sessionId) {
          sessionIdleMap.delete(slug);
          changed = true;
        }
        // 等待退避重试期间不重复递增计数或重复挂载定时器
        if (retryTimers.has(slug)) continue;

        const health = await orcaBridge.inspectSessionHealth(sessionId);
        if (closed) return;
        if (!health.ok) continue;

        const nowIso = new Date().toISOString();
        if (!health.hasError) {
          if (sessionHealthMap.has(slug)) {
            cancelRetryTimer(slug);
            sessionHealthMap.delete(slug);
            changed = true;
          }
          // 侦测「会话已明确 done 但无门禁、无运行中子 Agent 且静置超宽限期」的孤儿停机
          if (health.state === "done") {
            const hasRunningSubagent = Array.isArray(proj.agents)
              && proj.agents.some((a) => a?.status === "running" || a?.state === "running");
            const updatedMs = Date.parse(proj.updatedAt || "");
            const lastSentMs = lastSessionMessageAtMap.get(slug) || 0;
            const latestActivityMs = Math.max(Number.isFinite(updatedMs) ? updatedMs : 0, lastSentMs);
            const graceMs = Math.max(0, Number(idleStallGraceMs) || 0);
            const idleElapsed = latestActivityMs > 0 ? Date.now() - latestActivityMs : graceMs + 1;
            if (!hasRunningSubagent && idleElapsed >= graceMs) {
              const curIdle = sessionIdleMap.get(slug);
              const nextIdle = {
                state: "idle_without_gate",
                sessionId,
                stage: proj.currentStageLabel || "",
                lastAssistantText: health.lastAssistantText || "",
                detectedAt: curIdle?.detectedAt || nowIso,
              };
              const sameIdle = curIdle
                && curIdle.sessionId === nextIdle.sessionId
                && curIdle.stage === nextIdle.stage
                && curIdle.lastAssistantText === nextIdle.lastAssistantText;
              if (!sameIdle) {
                sessionIdleMap.set(slug, nextIdle);
                changed = true;
              }
            } else if (sessionIdleMap.has(slug)) {
              sessionIdleMap.delete(slug);
              changed = true;
            }
          } else if (sessionIdleMap.has(slug)) {
            sessionIdleMap.delete(slug);
            changed = true;
          }
          continue;
        }
        if (sessionIdleMap.has(slug)) {
          sessionIdleMap.delete(slug);
          changed = true;
        }

        const current = sessionHealthMap.get(slug);
        const memFailures = current && current.sessionId === sessionId ? (current.consecutiveFailures || 0) : 0;
        const failures = Math.max(memFailures, health.trailingRetryFailures || 0);
        const detectedAt = current?.detectedAt || nowIso;

        if (settings.autoRetryBusy && health.isTransient && failures < maxAttempts) {
          const nextAttempt = failures + 1;
          const nextRetryAt = new Date(Date.now() + Math.max(0, Number(autoRetryDelayMs) || 0)).toISOString();
          sessionHealthMap.set(slug, {
            state: "retrying",
            sessionId,
            agent: health.agent || proj.orca?.hostId || null,
            errorText: health.errorText || "服务繁忙，正在尝试恢复",
            isTransient: true,
            consecutiveFailures: nextAttempt,
            maxAttempts,
            nextRetryAt,
            detectedAt,
            lastCheckedAt: nowIso,
          });
          scheduleAutoRetry({
            slug,
            sessionId,
            attempt: nextAttempt,
            maxAttempts,
            errorText: health.errorText || "",
          });
          changed = true;
        } else {
          cancelRetryTimer(slug);
          const nextEntry = {
            state: "stalled_error",
            sessionId,
            agent: health.agent || proj.orca?.hostId || null,
            errorText: health.errorText || "会话异常中断",
            isTransient: Boolean(health.isTransient),
            consecutiveFailures: failures,
            maxAttempts,
            nextRetryAt: null,
            detectedAt,
            lastCheckedAt: nowIso,
          };
          const sameStalled =
            current &&
            current.state === "stalled_error" &&
            current.sessionId === sessionId &&
            current.errorText === nextEntry.errorText &&
            current.consecutiveFailures === nextEntry.consecutiveFailures;
          sessionHealthMap.set(slug, nextEntry);
          if (!sameStalled) changed = true;
        }
      }

      if (changed && !closed) {
        emitProjectUpdatedNow("session_health_changed");
      }
    } catch {
      // 避免健康巡检异常影响常驻服务
    } finally {
      healthPollBusy = false;
    }
  }

  function startRuntimeLoop() {
    if (runtimeTimer) return;
    const pollMs = Number(runtimePollMs);
    if (!Number.isFinite(pollMs) || pollMs <= 0) return;
    runtimeTimer = setInterval(async () => {
      if (closed) return;
      const scanned = refreshScan({ force: false });
      // 即使没有打开网页，也持续检测本地活跃主控会话健康状态以自动救活临时繁忙
      await rooms.tick().catch(()=>{});
      if(closed)return;
      await dispatch.drain();
      if (closed) return;
      await inspectActiveSessionsHealth(scanned);
      if (closed || sseClients.size === 0) return;

      const activeRemote = [...scanned.detailsBySlug.values()].filter(
        (p) => !p.readOnlyLegacy && !p.cachedOffline && p.status === "running",
      );
      let orcaRes = null;
      if (activeRemote.length > 0 || scanned.projects.some((p) => p.orca?.sessionId)) {
        try {
          orcaRes = await orcaBridge.getWorktreeStatuses();
        } catch {
          orcaRes = null;
        }
      }
      // 仅在有 SSE 客户端连接且存在活跃远端项目时，按节流执行只读 SSH 探针
      const probeUpdates = {};
      for (const proj of activeRemote.slice(0, 2)) {
        const stage = String(proj.currentStageLabel || "");
        if (/Step [2345]|渲染|配音|样张|总装/.test(stage)) {
          const info = await remoteProbe.probeProject({
            slug: proj.slug,
            projectDir: proj.paths.main,
            activeStage: stage,
            force: false,
          });
          probeUpdates[proj.slug] = info;
        }
      }
      broadcastSse("runtime_tick", {
        at: new Date().toISOString(),
        orcaOk: orcaRes ? orcaRes.ok : null,
        probes: probeUpdates,
      });
    }, pollMs);
    runtimeTimer.unref?.();
  }

  function resolveRootForMedia(rootKey, scanned) {
    if (!rootKey) return null;
    if (scanned.detailsBySlug.has(rootKey)) {
      const p = scanned.detailsBySlug.get(rootKey);
      return p.paths.main;
    }
    if (rootKey.endsWith("-archival")) {
      const base = rootKey.slice(0, -"-archival".length);
      const p = scanned.detailsBySlug.get(base);
      if (p?.paths?.archival) return p.paths.archival;
    }
    const foundRoot = scanned.roots.find((r) => r.path === rootKey || r.realPath === rootKey);
    if (foundRoot?.mounted) return foundRoot.realPath;
    return null;
  }

  function isContainedInWatchedRoots(targetReal, scanned) {
    for (const r of scanned.roots) {
      if (!r.mounted) continue;
      if (isSubPath(r.realPath, targetReal)) return true;
    }
    return false;
  }

  function resolveAuthorizedTarget(rootKey, relPath, scanned, { allowWorkbenchMedia = false } = {}) {
    if (!rootKey || !relPath) return { ok: false, status: 400, error: "missing_params" };
    const wbMediaAllowed = allowWorkbenchMedia && isAllowedWorkbenchMedia(relPath);
    if (!wbMediaAllowed && isPathForbidden(relPath)) return { ok: false, status: 403, error: "forbidden_path" };

    const baseDir = resolveRootForMedia(rootKey, scanned);
    if (!baseDir) return { ok: false, status: 404, error: "root_not_found" };

    const candidate = path.resolve(baseDir, relPath);
    if (!fs.existsSync(candidate)) return { ok: false, status: 404, error: "file_not_found" };
    if (wbMediaAllowed) {
      try {
        const lst = fs.lstatSync(candidate);
        if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false, status: 403, error: "forbidden_path" };
      } catch {
        return { ok: false, status: 404, error: "file_not_found" };
      }
    }
    const baseReal = fs.realpathSync(baseDir);
    const targetReal = fs.realpathSync(candidate);

    if (!isSubPath(baseReal, targetReal) || !isContainedInWatchedRoots(targetReal, scanned)) {
      return { ok: false, status: 403, error: "path_outside_whitelist" };
    }
    const finalRel = path.relative(baseReal, targetReal).replace(/\\/g, "/");
    if (wbMediaAllowed) {
      if (!isAllowedWorkbenchMedia(finalRel)) {
        return { ok: false, status: 403, error: "forbidden_sensitive_file" };
      }
    } else if (isPathForbidden(path.basename(targetReal)) || isPathForbidden(finalRel)) {
      return { ok: false, status: 403, error: "forbidden_sensitive_file" };
    }
    return { ok: true, baseDir, baseReal, targetReal };
  }

  function runOpenLocal(targetReal) {
    return new Promise((resolve, reject) => {
      execFile(openBin, [targetReal], { timeout: 8000 }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  function getEffectiveListenPort() {
    const addr = server.address();
    return typeof addr === "object" && addr ? addr.port : port;
  }

  function buildLanInfoPayload(req, requestedBase = "") {
    const effectivePort = getEffectiveListenPort();
    const endpoints = buildLanEndpoints(effectivePort);
    const isLoopback = isDirectLoopbackRequest(req);
    const payload = {
      ok: true,
      listenHost: host,
      lanReachable: !isLoopbackHost(host),
      lanEnabled,
      isLoopback,
      endpoints,
    };
    // 仅本机屏幕直连可获取明文口令与新扫码票据，避免通过局域网 HTTP 暴露
    if (isLoopback) {
      const selectedBaseUrl = resolveSafeBaseUrl(requestedBase, endpoints);
      payload.accessCode = lanAuth.getAccessCode();
      payload.envLocked = lanAuth.isEnvLocked();
      payload.qrExpiresInSec = lanAuth.qrTicketTtlSec;
      payload.selectedBaseUrl = selectedBaseUrl;
      if (selectedBaseUrl) {
        const ticket = lanAuth.issueQrTicket();
        const qrLoginUrl = `${selectedBaseUrl.replace(/\/+$/, "")}/api/auth/qr-login?ticket=${ticket}`;
        payload.qrLoginUrl = qrLoginUrl;
        payload.qrSvg = renderQrSvg(qrLoginUrl, { size: 220, margin: 4 });
      }
    }
    return payload;
  }

  const server = http.createServer(async (req, res) => {
    let pathname = "/";
    try {
      // 固定合法基准地址仅用于解析 pathname 与 searchParams，Host/Origin 合法性交由下方白名单校验
      const reqUrl = new URL(req.url || "/", "http://localhost");
      pathname = decodeURIComponent(reqUrl.pathname);

      // 安全边界：动态 Host 与 Origin 校验（仅对只读 GET /sandbox/* 放行沙盒 iframe 携带的 Origin: null）
      const allowSandboxNullOrigin = req.method === "GET" && pathname.startsWith("/sandbox/") && req.headers.origin === "null";
      if (!isAllowedHostAndOrigin(req, { lanEnabled, allowSandboxNullOrigin })) {
        return sendJson(res, 403, { ok: false, error: "origin_forbidden" });
      }

      // 0a. GET /api/auth/status（登录前可访问）
      if (req.method === "GET" && pathname === "/api/auth/status") {
        return sendJson(res, 200, {
          ok: true,
          authenticated: lanAuth.isRequestAuthenticated(req, { lanEnabled }),
          isLoopback: isDirectLoopbackRequest(req),
          lanEnabled,
          csrfToken,
        });
      }

      // 0b. GET /api/auth/qr-login?ticket=...（一次性扫码票据消费并写 30 天 Cookie）
      if (req.method === "GET" && pathname === "/api/auth/qr-login") {
        const ticket = reqUrl.searchParams.get("ticket") || "";
        if (lanAuth.consumeQrTicket(ticket)) {
          res.writeHead(302, {
            location: "/",
            "set-cookie": lanAuth.issueSessionCookieHeader(),
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          res.end();
          return;
        }
        res.writeHead(302, {
          location: "/?qr_error=expired",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end();
        return;
      }

      // 0c. POST /api/auth/login（校验 CSRF、限流、口令）
      if (req.method === "POST" && pathname === "/api/auth/login") {
        const token = req.headers["x-workbench-csrf"];
        if (!token || token !== csrfToken) {
          logServerError(req, pathname, 403, "-", "csrf_invalid");
          return sendJson(res, 403, { ok: false, error: "csrf_invalid" });
        }
        const clientIp = req.socket?.remoteAddress || "unknown";
        const limit = lanAuth.checkLoginRateLimit(clientIp);
        if (!limit.allowed) {
          return sendJson(res, 429, {
            ok: false,
            error: "too_many_attempts",
            message: "口令尝试次数过多，请 5 分钟后再试",
            retryAfterSec: limit.retryAfterSec,
          });
        }
        const body = await readJsonBody(req);
        const inputCode = body?.accessCode ?? body?.code ?? "";
        if (!lanAuth.verifyAccessCode(inputCode)) {
          lanAuth.recordLoginFailure(clientIp);
          const after = lanAuth.checkLoginRateLimit(clientIp);
          if (!after.allowed) {
            return sendJson(res, 429, {
              ok: false,
              error: "too_many_attempts",
              message: "口令尝试次数过多，请 5 分钟后再试",
              retryAfterSec: after.retryAfterSec,
            });
          }
          return sendJson(res, 401, {
            ok: false,
            error: "invalid_access_code",
            message: "访问口令不正确，请核对本机顶栏口令",
          });
        }
        lanAuth.clearLoginFailures(clientIp);
        return sendJson(
          res,
          200,
          { ok: true, authenticated: true, csrfToken },
          { "set-cookie": lanAuth.issueSessionCookieHeader() },
        );
      }

      // 未登录外部请求一律拦截其余全部 /api/* 路由；浏览器新标签页直开 /api/doc 时跳转登录页
      if (pathname.startsWith("/api/") && !lanAuth.isRequestAuthenticated(req, { lanEnabled })) {
        if (req.method === "GET" && pathname === "/api/doc" && String(req.headers.accept || "").includes("text/html")) {
          res.writeHead(302, {
            location: "/",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          res.end();
          return;
        }
        return sendJson(res, 401, {
          ok: false,
          error: "auth_required",
          message: "请先验证局域网访问口令",
        });
      }

      // 重置口令与调起本机应用仅允许本机直连触发
      if (req.method === "POST" && pathname === "/api/lan-info/rotate" && !isDirectLoopbackRequest(req)) {
        return sendJson(res, 403, {
          ok: false,
          error: "loopback_only",
          message: "仅允许在本机浏览器重置访问口令",
        });
      }
      if (req.method === "POST" && pathname === "/api/open-local" && !isDirectLoopbackRequest(req)) {
        return sendJson(res, 403, {
          ok: false,
          error: "loopback_only",
          message: "仅在本机浏览器访问时可调起本地应用",
        });
      }

      // 写操作强制校验 CSRF Token
      if (req.method === "POST" || req.method === "PUT" || req.method === "DELETE") {
        const token = req.headers["x-workbench-csrf"];
        if (!token || token !== csrfToken) {
          logServerError(req, pathname, 403, "-", "csrf_invalid");
          return sendJson(res, 403, { ok: false, error: "csrf_invalid" });
        }
      }

      // 0d. POST /api/auth/logout
      if (req.method === "POST" && pathname === "/api/auth/logout") {
        return sendJson(res, 200, { ok: true }, { "set-cookie": lanAuth.clearSessionCookieHeader() });
      }

      // 0e. GET /api/lan-info
      if (req.method === "GET" && pathname === "/api/lan-info") {
        return sendJson(res, 200, buildLanInfoPayload(req, reqUrl.searchParams.get("base") || ""));
      }

      // 0f. POST /api/lan-info/rotate（仅限本机直连）
      if (req.method === "POST" && pathname === "/api/lan-info/rotate") {
        const body = await readJsonBody(req);
        const rotated = lanAuth.rotateAccessCode();
        if (!rotated.ok) {
          return sendJson(res, 400, rotated);
        }
        return sendJson(res, 200, buildLanInfoPayload(req, body?.base || ""));
      }

      // 1. GET /api/bootstrap
      if (req.method === "GET" && pathname === "/api/bootstrap") {
        const scanned = refreshScan({ force: false });
        const counts = { total: scanned.projects.length, needsYou: 0, running: 0, archived: 0, legacy: 0 };
        for (const p of scanned.projects) {
          if (p.status === "needs_user") counts.needsYou++;
          else if (p.status === "running") counts.running++;
          else if (p.status === "legacy") counts.legacy++;
          else counts.archived++;
        }
        return sendJson(res, 200, {
          ok: true,
          csrfToken,
          version: "1.0.0",
          serverTime: new Date().toISOString(),
          storageRoots: scanned.roots,
          externalVolumeMounted: scanned.externalVolumeMounted,
          pmWorkspace: orcaBridge.pmWorkspace,
          remote: remoteProbe.getDefaultRemoteSummary(),
          isLoopback: isDirectLoopbackRequest(req),
          lanEnabled,
          lanReachable: !isLoopbackHost(host),
          pendingStarts: isDirectLoopbackRequest(req) ? dispatch.pendingStarts() : [],
          recoverySettings: getRecoverySettings(),
          counts,
        });
      }

      // 1b. POST /api/settings/recovery（临时繁忙自动退避重试开关）
      if (req.method === "POST" && pathname === "/api/settings/recovery") {
        const body = await readJsonBody(req);
        if (typeof body?.autoRetryBusy !== "boolean") {
          logServerError(req, pathname, 400, "-", "invalid_recovery_settings");
          return sendJson(res, 400, { ok: false, error: "invalid_recovery_settings" });
        }
        if (body.autoRetryBusy && !managed) return sendJson(res, 409, { ok: false, error: "自动恢复尚未核实，保持关闭" });
        const next = { autoRetryBusy: body.autoRetryBusy, maxAutoRetries: 2 };
        db.setKv("recovery_settings", next);
        emitProjectUpdatedNow("recovery_settings_updated");
        return sendJson(res, 200, { ok: true, recoverySettings: next });
      }

      // 2. GET /api/agents
      if (req.method === "GET" && pathname === "/api/agents") {
        const refresh = reqUrl.searchParams.get("refresh") === "1";
        const agents = await orcaBridge.getAgents({ refresh });
        return sendJson(res, 200, agents);
      }

      // 3. GET /api/projects
      if (req.method === "GET" && pathname === "/api/projects") {
        const scanned = refreshScan({ force: reqUrl.searchParams.get("refresh") === "1" });
        return sendJson(res, 200, {
          ok: true,
          externalVolumeMounted: scanned.externalVolumeMounted,
          projects: isDirectLoopbackRequest(req) ? scanned.projects : scanned.projects.map(publicProject),
        });
      }

      if (req.method === "POST" && pathname === "/api/projects/launch/confirm") {
        if (!isDirectLoopbackRequest(req)) return sendJson(res,403,{ok:false,error:"loopback_only"});
        refreshScan({force:true});
        return sendJson(res,200,await dispatch.confirmStart(await readJsonBody(req)));
      }

      // 本机专员续派和原路回执共用既有的来源、登录与 CSRF 校验。
      const work = /^\/api\/projects\/([^/]+)\/work\/(dispatch|event|usage|handoff|finish)$/.exec(pathname);
      if (work && req.method === (work[2] === "usage" ? "GET" : "POST")) {
        const local = isDirectLoopbackRequest(req);
        if (!local && req.method === "POST") return sendJson(res, 403, { ok: false, error: "loopback_only" });
        const p = refreshScan({ force: req.method === "POST" }).detailsBySlug.get(work[1]);
        if (!p) return sendJson(res, 404, { ok: false, error: "project_not_found" });
        if (req.method === "GET") return sendJson(res, 200, { ok: true, usage: dispatch.overview(p, local) });
        if (p.readOnlyLegacy || p.cachedOffline) return sendJson(res, 409, { ok: false, error: "项目只读或离线" });
        const body = await readJsonBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) return sendJson(res, 400, { ok: false, error: "无效事件" });
        if (work[2]==="finish") {
          const result=await rooms.accept(p,body);
          await rooms.tick();
          scheduleRefreshBroadcast("rooms");
          return sendJson(res,200,result);
        }
        if (work[2]==="handoff") {
          const {hostId,modelId,effort,mode}=p.orca;
          const sent=await dispatch.manager(p,{kind:"handoff",body,response:res,launch:{
            mode,hostId,modelId,effort,
          }});
          return sendJson(res,sent.ok?200:502,{ok:sent.ok,error:sent.error,status:sent.ok?"done":"unknown"});
        }
        const result = work[2] === "dispatch" ? await dispatch.specialist(p, body)
          : body.action === "confirmed" ? await dispatch.confirm(p, body) : dispatch.event(p, body);
        scheduleRefreshBroadcast("dispatch");
        if (work[2] === "event") await dispatch.drain();
        return sendJson(res, 200, result);
      }

      // 4. GET /api/projects/:slug/messages
      const msgMatch = /^\/api\/projects\/([^/]+)\/messages$/.exec(pathname);
      if (req.method === "GET" && msgMatch) {
        const slug = msgMatch[1];
        const scanned = refreshScan({ force: false });
        const proj = scanned.detailsBySlug.get(slug);
        if (!proj) return sendJson(res, 404, { ok: false, error: "project_not_found" });
        if (!isDirectLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: "loopback_only" });
        if (dispatch.overview(proj, false).conflict) return sendJson(res, 409, { ok: false, error: "会话归属冲突" });
        const limit = Math.min(100, Math.max(1, Number(reqUrl.searchParams.get("limit") || 20)));
        const targetId = proj.orca?.sessionId || proj.orca?.chatId;
        const msgRes = await orcaBridge.readMessages(targetId, limit);
        return sendJson(res, 200, msgRes);
      }

      // 4b. GET /api/projects/:slug
      const projMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
      if (req.method === "GET" && projMatch) {
        const slug = projMatch[1];
        const scanned = refreshScan({ force: reqUrl.searchParams.get("refresh") === "1" });
        const proj = scanned.detailsBySlug.get(slug);
        if (!proj) return sendJson(res, 404, { ok: false, error: "project_not_found" });
        const local = isDirectLoopbackRequest(req);
        const copy = { ...(local ? proj : publicProject(proj)), usage: dispatch.overview(proj, local) };
        const chatTarget = proj.orca?.sessionId || proj.orca?.chatId;
        if (local && !copy.usage.conflict && chatTarget && reqUrl.searchParams.get("withMessages") === "1") {
          const msgRes = await orcaBridge.readMessages(chatTarget, 20);
          copy.messages = msgRes.messages || [];
        }
        return sendJson(res, 200, { ok: true, project: copy });
      }

      // 5. POST /api/projects/launch
      if (req.method === "POST" && pathname === "/api/projects/launch") {
        const body = await readJsonBody(req);
        const { skill, brief, mode = "pm", hostId, modelId, effort, options: requested = {} } = body;
        if (!requested || typeof requested !== "object" || Array.isArray(requested)) {
          logServerError(req, pathname, 400, body?.slug, "invalid_options");
          return sendJson(res, 400, { ok: false, error: "invalid_options" });
        }
        const defaults = matrixDefaults(skill);
        const options = requested.supplementForLegacySlug ? requested : { ...defaults, ...requested };
        if (("aspect" in options && !["9x16", "16x9", "dual"].includes(options.aspect)) ||
            Object.keys(defaults).some((k) => k !== "aspect" && k in options && typeof options[k] !== "boolean")) {
          logServerError(req, pathname, 400, body?.slug, "invalid_matrix");
          return sendJson(res, 400, { ok: false, error: "invalid_matrix" });
        }
        if (!skill || !brief || !hostId) {
          logServerError(req, pathname, 400, body?.slug, "missing_required_fields");
          return sendJson(res, 400, { ok: false, error: "missing_required_fields" });
        }
        const scanned = refreshScan({ force: false });
        const supplementSlug = options.supplementForLegacySlug || null;
        const supplementKind = options.supplementKind || "archival";
        const slug = body.slug
          ? slugify(body.slug)
          : supplementSlug
            ? (supplementKind === "archival" ? `${supplementSlug}-archival` : `${supplementSlug}-${supplementKind}`)
            : slugify(brief);

        let projectPath;
        let collectionDir;
        let launchRoot;
        if (supplementSlug && supplementKind === "minitool") {
          const mtRoot = scanned.roots.find((r) => r.kind === "minitool" && r.mounted);
          const hall = Object.keys(COLLECTIONS).find((name) => COLLECTIONS[name][1] === skill);
          if (!hall || typeof supplementSlug !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(supplementSlug)) {
            logServerError(req, pathname, 400, slug, "invalid_minitool_target");
            return sendJson(res, 400, { ok: false, error: "invalid_minitool_target" });
          }
          if (!mtRoot) {
            logServerError(req, pathname, 400, slug, "no_minitool_root");
            return sendJson(res, 400, { ok: false, error: "no_minitool_root" });
          }
          launchRoot = mtRoot;
          collectionDir = path.join(mtRoot.realPath, hall);
          projectPath = path.join(collectionDir, "exhibits", supplementSlug);
          if (!fs.existsSync(path.join(collectionDir, "collection.json")) ||
              [collectionDir, path.dirname(projectPath), projectPath].some((dir) => fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())) {
            logServerError(req, pathname, 400, slug, "invalid_collection");
            return sendJson(res, 400, { ok: false, error: "invalid_collection" });
          }
        } else {
          const targetKind = skill === "scenic-history-video" ? "travel" : "video";
          const root = scanned.roots.find((r) => r.kind === targetKind && r.mounted) ||
            (mode !== "direct" && scanned.roots.find((r) => r.mounted));
          if (!root) {
            logServerError(req, pathname, 400, slug, "no_mounted_root");
            return sendJson(res, 400, { ok: false, error: "no_mounted_root" });
          }
          launchRoot = root;
          const projSub = path.join(root.realPath, "projects");
          projectPath = fs.existsSync(projSub) ? path.join(projSub, slug) : path.join(root.realPath, slug);
        }

        // 若单补目标指向旧片主目录，严禁改动
        if (supplementSlug) {
          const legacyProj = scanned.detailsBySlug.get(supplementSlug);
          if (legacyProj && path.resolve(projectPath) === path.resolve(legacyProj.paths.main)) {
            logServerError(req, pathname, 400, slug, "legacy_project_read_only");
            return sendJson(res, 400, { ok: false, error: "legacy_project_read_only" });
          }
        }

        const hasNonEmptyDir = fs.existsSync(projectPath) && !isEmptyOrphanDir(projectPath);
        if (!supplementSlug && (scanned.detailsBySlug.has(slug) || hasNonEmptyDir)) {
          logServerError(req, pathname, 409, slug, "project_already_exists");
          return sendJson(res, 409, {
            ok: false,
            error: "project_already_exists",
            message: `项目 "${slug}" 已存在，请直接在片库打开或在高级参数中更换项目短名`,
          });
        }
        // 新片没有旧会话可供追溯，必须在生成提示词和登记投递之前核实工作区。
        let verifiedWorktree;
        if (mode === "direct") {
          const mapped = directWorktreeForRoot(launchRoot);
          if (mapped !== null) {
            verifiedWorktree = await orcaBridge.handoffWorkspace(
              collectionDir || path.dirname(projectPath), null, mapped, launchRoot.realPath);
          }
          if (!verifiedWorktree || fs.lstatSync(projectPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
            return sendJson(res, 409, { ok: false, error: "无法核实新片直跑工作区，请检查本机登记和项目目录，未启动会话" });
          }
        }
        // 展品只能通过注册工具写入，单补工作状态与待审源文件留在工作台。
        const stateDir = collectionDir ? path.resolve(dataDir, "supplements", path.basename(collectionDir), supplementSlug) : projectPath;
        const prompt = buildLaunchPrompt({ skill, brief, slug, projectPath, stateDir, repoRoot, hostId, options });

        const init={stateDir,projectPath,slug,skill,title:brief.slice(0,32),options:supplementSlug?undefined:options};
        // 先启动 Orca 会话，确认成功后再落盘创建目录，避免启动失败残留空壳目录
        const launchRes = await dispatch.manager({ slug, paths: { main: stateDir } }, { kind: "launch", body, response: res, launch: {
          mode,init,
          verifiedWorktree,
          hostId,
          modelId,
          effort,
          prompt,
        } });
        if (!launchRes.ok) {
          const errMsg = launchRes.error || "orca_launch_failed";
          logServerError(req, pathname, 502, slug, errMsg);
          return sendJson(res, 502, { ok: false, error: errMsg });
        }

        await dispatch.initProject(init,{mode,hostId,modelId,effort,sessionId:launchRes.sessionId,
          chatId:launchRes.chatId,itemId:launchRes.itemId});

        scheduleRefreshBroadcast("project_launched");
        return sendJson(res, 200, {
          ok: true,
          slug,
          sessionId: launchRes.sessionId,
          chatId: launchRes.chatId,
          projectPath,
          ...(collectionDir ? { stateDir } : {}),
        });
      }

      // 5b. POST /api/projects/:slug/attachments（上传图片、审片文稿或画布抓帧至 .workbench/uploads/）
      const attachMatch = /^\/api\/projects\/([^/]+)\/attachments$/.exec(pathname);
      if (req.method === "POST" && attachMatch) {
        const slug = attachMatch[1];
        const scanned = refreshScan({ force: false });
        const proj = scanned.detailsBySlug.get(slug);
        if (!proj) {
          logServerError(req, pathname, 404, slug, "project_not_found");
          return sendJson(res, 404, { ok: false, error: "project_not_found" });
        }
        if (proj.readOnlyLegacy) {
          logServerError(req, pathname, 400, slug, "legacy_project_read_only");
          return sendJson(res, 400, { ok: false, error: "legacy_project_read_only" });
        }
        const body = await readJsonBody(req, ATTACHMENT_MAX_BODY_BYTES);
        const files = body?.files;
        if (!Array.isArray(files) || files.length === 0) {
          return sendJson(res, 400, { ok: false, error: "invalid_attachments" });
        }
        if (files.length > ATTACHMENT_MAX_FILES) {
          return sendJson(res, 400, {
            ok: false,
            error: "too_many_attachments",
            message: `单次最多上传 ${ATTACHMENT_MAX_FILES} 个附件`,
          });
        }

        const prepared = [];
        for (const f of files) {
          if (!f || typeof f !== "object") {
            return sendJson(res, 400, { ok: false, error: "invalid_attachments" });
          }
          const origName = sanitizeSingleLine(f.name || "attachment", 120);
          const rawExt = path.extname(path.basename(origName.replace(/\\/g, "/"))).toLowerCase();
          if (!rawExt || !Object.prototype.hasOwnProperty.call(ATTACHMENT_ALLOWED_MIME, rawExt)) {
            return sendJson(res, 400, {
              ok: false,
              error: "unsupported_attachment_type",
              message: `不支持的文件类型：${rawExt || origName}`,
            });
          }
          const b64 = String(f.dataBase64 || "").replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
          if (!b64) {
            return sendJson(res, 400, { ok: false, error: "empty_attachment" });
          }
          const buf = Buffer.from(b64, "base64");
          if (buf.length === 0) {
            return sendJson(res, 400, { ok: false, error: "empty_attachment" });
          }
          if (buf.length > ATTACHMENT_MAX_FILE_BYTES) {
            return sendJson(res, 413, {
              ok: false,
              error: "payload_too_large",
              message: "单个附件解码后不能超过 20 MB",
            });
          }
          const kind = f.kind === "canvas_frame" ? "canvas_frame" : "upload";
          prepared.push({
            origName,
            ext: rawExt,
            buf,
            kind,
            frameMeta: sanitizeFrameMeta(f.frameMeta),
          });
        }

        const wbDir = path.join(proj.paths.main, ".workbench");
        const uploadsDir = path.join(wbDir, "uploads");
        fs.mkdirSync(uploadsDir, { recursive: true });
        if (fs.lstatSync(wbDir).isSymbolicLink() || fs.lstatSync(uploadsDir).isSymbolicLink()) {
          return sendJson(res, 403, { ok: false, error: "attachment_path_forbidden" });
        }

        const ts = formatUploadTimestamp();
        const savedList = [];
        for (const item of prepared) {
          const rand = crypto.randomBytes(3).toString("hex");
          const stem = sanitizeUploadStem(item.origName, item.kind === "canvas_frame" ? "frame" : "attachment");
          let fileName = `${ts}-${rand}-${stem}${item.ext}`;
          let ext = item.ext;
          let fullPath = path.join(uploadsDir, fileName);
          fs.writeFileSync(fullPath, item.buf, { mode: 0o644 });

          // 桌面端无法解码 HEIC/HEIF 时，借助 macOS 内置 sips 兜底转为 JPEG 便于缩略图预览与读图
          if ((ext === ".heic" || ext === ".heif") && hasHeicFtypHeader(item.buf) && fs.existsSync("/usr/bin/sips")) {
            const jpgName = `${ts}-${rand}-${stem}.jpg`;
            const jpgPath = path.join(uploadsDir, jpgName);
            try {
              execFileSync("/usr/bin/sips", ["-s", "format", "jpeg", fullPath, "--out", jpgPath], {
                timeout: 15000,
                stdio: "ignore",
              });
              if (fs.existsSync(jpgPath) && fs.statSync(jpgPath).size > 0) {
                try { fs.unlinkSync(fullPath); } catch { /* 忽略清理异常 */ }
                fileName = jpgName;
                ext = ".jpg";
                fullPath = jpgPath;
              }
            } catch {
              try { if (fs.existsSync(jpgPath)) fs.unlinkSync(jpgPath); } catch { /* 忽略清理异常 */ }
            }
          }

          const relPath = `.workbench/uploads/${fileName}`;
          const finalStat = fs.statSync(fullPath);
          savedList.push({
            fileName,
            originalName: item.origName,
            relPath,
            previewUrl: `/api/media?root=${encodeURIComponent(slug)}&path=${encodeURIComponent(relPath)}`,
            mimeType: ATTACHMENT_ALLOWED_MIME[ext],
            sizeBytes: finalStat.size,
            isImage: Boolean(ATTACHMENT_IMAGE_MIME[ext]),
            kind: item.kind,
            frameMeta: item.frameMeta,
          });
        }

        return sendJson(res, 200, { ok: true, attachments: savedList });
      }

      // 6. POST /api/projects/:slug/gates/decide
      const decideMatch = /^\/api\/projects\/([^/]+)\/gates\/decide$/.exec(pathname);
      if (req.method === "POST" && decideMatch) {
        const slug = decideMatch[1];
        const body = await readJsonBody(req);
        const { scope, action, note, decisionText, selectedOption, selectedModel, inputsJson, signature, attachments: rawAttachments } = body;
        if (!scope || !action) {
          logServerError(req, pathname, 400, slug, "missing_scope_or_action");
          return sendJson(res, 400, { ok: false, error: "missing_scope_or_action" });
        }
        const scanned = refreshScan({ force: true });
        const proj = scanned.detailsBySlug.get(slug);
        if (!proj) {
          logServerError(req, pathname, 404, slug, "project_not_found");
          return sendJson(res, 404, { ok: false, error: "project_not_found" });
        }

        // 旧片主目录严禁写入
        if (proj.readOnlyLegacy) {
          logServerError(req, pathname, 400, slug, "legacy_project_read_only");
          return sendJson(res, 400, { ok: false, error: "legacy_project_read_only" });
        }

        const projectDir = proj.paths.main;
        const original = readState(proj);
        const gate = original?.pendingGate || null;
        const current = proj.pendingGates.find(g => g.scope === scope);
        const expected = {
          provider_selection: "select_option", route_selection: "select_option",
          browser_handoff: "resume_handoff", blocked_resolution: "unblock",
          engine_approval: "approve", general_confirm: "approve", external_qr: "approve",
        }[current?.kind];
        if (proj.cachedOffline || !original || !current || !expected || (action !== expected && (action !== "reject" || expected === "unblock")) ||
            body.gateId !== current.gateId || (current.signature && signature !== current.signature) ||
            (current.version != null && body.version !== current.version) ||
            (current.reviewId != null && body.reviewId !== current.reviewId) ||
            (signature && !current.signature) || inputsJson != null ||
            (body.customMode != null && typeof body.customMode !== "boolean")) {
          return sendJson(res, 400, { ok: false, error: "请按当前门禁的操作、批次和签名重新核对" });
        }
        if (action === "select_option" && !body.customMode && selectedOption !== "__custom__") {
          const valid = current.kind === "provider_selection"
            ? (isDirectLoopbackRequest(req) ? current : publicProject(proj).pendingGates.find(g=>g.scope===scope))
                .candidateModels.some(m => JSON.stringify(m) === JSON.stringify(selectedModel)) && !selectedOption
            : current.routeOptions.some((opt,i) => String(opt.id || opt.value || i) === selectedOption) && !selectedModel;
          if (!valid) return sendJson(res, 400, { ok: false, error: "选项与当前门禁不符" });
        }
        async function patchDecision(patch, sent) {
          if (sent?.binding) return dispatch.bindApproval(proj, sent.binding, gate, patch);
          if (["needs_user","waiting_approval"].includes(original.status)) patch.status = "running";
          if (["needs_user","waiting_approval"].includes(original.tracks?.main?.status)) patch.tracks = { main: { status: "running" } };
          const patched = await gateSigner.patchState(projectDir, patch, { gate, session: original.orca?.pmSessionId || original.orca?.sessionId });
          if (!patched.ok) throw Object.assign(Error("门禁落盘冲突，请核对原回执，勿重发"), { dispatchStatus: 409 });
        }
        const sessionId = proj.orca?.sessionId || null;
        const attRes = resolveProjectAttachments(projectDir, rawAttachments);
        if (!attRes.ok) {
          logServerError(req, pathname, 400, slug, attRes.error);
          return sendJson(res, 400, { ok: false, error: attRes.error });
        }
        const resolvedAttachments = attRes.items;
        const attachmentBlock = formatAttachmentPromptBlock(resolvedAttachments);
        const eventAttachments = resolvedAttachments.length > 0 ? summarizeAttachmentsForEvent(resolvedAttachments) : null;

        if (action === "unblock") {
          const cleanNote = String(note || "").trim();
          const msgBase = cleanNote
            ? `【解除暂停 · 下一步指令】${cleanNote}`
            : "【解除暂停 · 继续推进】请从当前暂停节点继续推进下一步；若需我确认预算、核销旧单或选择方案，请直接在 .workbench/state.json 挂出明确的 pendingGate 供我在工作台拍板，切勿置空 pendingGate 裸停。";
          const msg = `${msgBase}${attachmentBlock}`;
          let sendRes = null;
          if (sessionId) {
            sendRes = await dispatch.manager(proj, { kind: action, body, response: res, text: msg });
            if (!sendRes.ok) {
              const errMsg = sendRes.error || "orca_send_failed";
              logServerError(req, pathname, 502, slug, errMsg);
              return sendJson(res, 502, { ok: false, error: errMsg });
            }
          }
          appendDecisionRow(projectDir, {
            scope: "unblock",
            decision: msgBase,
            decider: "user (workbench)",
            note: eventAttachments ? `unblocked (含 ${eventAttachments.length} 个附件)` : "unblocked",
          });
          if (fs.existsSync(path.join(projectDir, ".workbench", "state.json"))) {
            await patchDecision({
              status: "running",
              pendingGate: null,
              lastRejectedGate: null,
              tracks: { main: { status: "running" } },
            }, sendRes);
            await gateSigner.recordEvent(projectDir, "gate_unblocked", {
              note: cleanNote || null,
              sessionMessage: msg,
              ...(eventAttachments ? { attachments: eventAttachments } : {}),
            });
          }
          sessionIdleMap.delete(slug);
          lastSessionMessageAtMap.set(slug, Date.now());
          scheduleRefreshBroadcast("gate_unblocked");
          return sendJson(res, 200, { ok: true, sentToSession: Boolean(sessionId), receiptId: sendRes?.receiptId || null });
        }

        if (action === "approve") {
          const matchedGate = (proj.pendingGates || []).find((g) => g.scope === scope) || null;
          const signScope = normalizeSignScope(scope);
          const enginePhrase = gateSigner.canonicalApproveTextForScope(signScope);
          const rawDecision = String(decisionText || matchedGate?.canonicalApproveText || "").trim();
          const displayPhrase = rawDecision || enginePhrase;
          const cleanNote = String(note || "").trim();
          const sessionMsg = `${cleanNote ? `【自定义确认 · ${scope}】${cleanNote}` : displayPhrase}${attachmentBlock}`;
          const signNote = cleanNote
            ? (displayPhrase !== enginePhrase ? `${displayPhrase}；补充说明：${cleanNote}` : cleanNote)
            : (displayPhrase !== enginePhrase ? displayPhrase : "");

          const effectiveSignature = signature || matchedGate?.signature || null;
          let effectiveInputsJson = null;
          if (!effectiveSignature && effectiveInputsJson === null && !/^C[0-9]+$/.test(signScope)) {
            effectiveInputsJson = {
              gateId: matchedGate?.gateId || scope,
              scope,
              title: matchedGate?.title || "",
              kind: matchedGate?.kind || "general_confirm",
            };
          }

          // 先做零写入只读预检，拦截非法 scope / signature / 缺失分段文件，避免报错时误唤醒 Orca 会话
          const preRes = await gateSigner.computeSignature({
            projectDir,
            slug,
            scope: signScope,
            inputsJson: effectiveInputsJson,
            signature: effectiveSignature,
          });
          if (!preRes.ok) {
            logServerError(req, pathname, 400, slug, preRes.error || "sign_precheck_failed");
            return sendJson(res, 400, { ok: false, error: preRes.error || "sign_precheck_failed", detail: preRes });
          }

          let refId = null;
          let sent;
          if (sessionId) {
            const latest = readState(proj);
            if (!latest || JSON.stringify(latest.pendingGate || null) !== JSON.stringify(gate)) {
              return sendJson(res, 409, { ok: false, error: "审批预检期间门禁已变更" });
            }
            const sendRes = await dispatch.manager(proj, { kind: action, body: { ...body, signature: preRes.signature },
              approval: { scope: signScope, signature: preRes.signature, gate, note: signNote }, response: res, text: sessionMsg });
            if (!sendRes.ok) {
              const errMsg = sendRes.error || "orca_send_failed";
              logServerError(req, pathname, 502, slug, errMsg);
              return sendJson(res, 502, { ok: false, error: errMsg });
            }
            sent = sendRes;
            refId = sendRes.receiptId;
          } else {
            refId = gateSigner.generateLocalReceiptRef("wb-local");
          }

          const latestGate = refreshScan({force:true}).detailsBySlug.get(slug)?.pendingGates.find(g=>g.scope===scope);
          if (!latestGate || JSON.stringify(latestGate) !== JSON.stringify(current) ||
              JSON.stringify(readState(proj)?.pendingGate || null) !== JSON.stringify(gate)) {
            return sendJson(res,409,{ok:false,error:"待签内容已变化，保留原回执，禁止重发"});
          }
          const signRes = await gateSigner.sign({
            projectDir,
            slug,
            scope: signScope,
            ref: refId,
            role: "user",
            decisionText: enginePhrase,
            signature: preRes.signature,
            note: signNote,
          });
          if (!signRes.ok) {
            logServerError(req, pathname, 400, slug, signRes.error || "sign_failed");
            return sendJson(res, 400, { ok: false, error: signRes.error || "sign_failed", detail: signRes });
          }

          if (fs.existsSync(path.join(projectDir, ".workbench", "state.json"))) {
            await patchDecision({ pendingGate: null, lastRejectedGate: null }, sent);
            await gateSigner.recordEvent(projectDir, "gate_approved", {
              scope,
              ...(signScope !== scope ? { signScope } : {}),
              ref: refId,
              decisionText: enginePhrase,
              ...(displayPhrase !== enginePhrase ? { displayPhrase } : {}),
              ...(cleanNote ? { note: cleanNote } : {}),
              ...(cleanNote || eventAttachments ? { sessionMessage: sessionMsg } : {}),
              ...(eventAttachments ? { attachments: eventAttachments } : {}),
            });
          }

          scheduleRefreshBroadcast("gate_approved");
          return sendJson(res, 200, { ok: true, receipt: { ...signRes, sentToSession: Boolean(sessionId), ref: refId } });
        }

        if (action === "reject") {
          const cleanNote = String(note || "").trim();
          if (!cleanNote && resolvedAttachments.length === 0) {
            logServerError(req, pathname, 400, slug, "reject_note_required");
            return sendJson(res, 400, {
              ok: false,
              error: "reject_note_required",
              message: "打回返修必须填写镜号或具体修改意见",
            });
          }
          const reworkLead = cleanNote || "请查看附带的画面/文件并据此返修。";
          const reworkSummary = `【打回返修 · ${scope}】${reworkLead}`;
          const reworkText = `${reworkSummary}${attachmentBlock}`;
          let sendRes = null;
          if (sessionId) {
            sendRes = await dispatch.manager(proj, { kind: action, body, response: res, text: reworkText });
            if (!sendRes.ok) {
              const errMsg = sendRes.error || "orca_send_failed";
              logServerError(req, pathname, 502, slug, errMsg);
              return sendJson(res, 502, { ok: false, error: errMsg });
            }
          }
          appendDecisionRow(projectDir, {
            scope,
            decision: reworkSummary,
            decider: "user (workbench)",
            note: eventAttachments ? `rejected (含 ${eventAttachments.length} 个附件)` : "rejected",
          });
          if (fs.existsSync(path.join(projectDir, ".workbench", "state.json"))) {
            const matchedGate = (proj.pendingGates || []).find((g) => g.scope === scope) || null;
            const rejectedSig = signature || matchedGate?.signature || null;
            const rejectedGateId = body.gateId || matchedGate?.gateId || null;
            const stageLabel = `${scope} · 已打回返修，等待主控处理`;
            const rejectedAt = new Date().toISOString();
            await patchDecision({
              pendingGate: null,
              status: "running",
              currentStageLabel: stageLabel,
              tracks: { main: { status: "running" } },
              lastRejectedGate: {
                scope,
                gateId: rejectedGateId,
                note: reworkLead,
                signature: rejectedSig,
                rejectedAt,
              },
              rejectedScopes: {
                [scope]: { signature: rejectedSig, note: reworkLead, rejectedAt },
              },
            }, sendRes);
            await gateSigner.recordEvent(projectDir, "gate_rejected", {
              scope,
              gateId: rejectedGateId,
              note: reworkLead,
              rejectedAt,
              ...(eventAttachments ? { attachments: eventAttachments } : {}),
            });
          }
          scheduleRefreshBroadcast("gate_rejected");
          return sendJson(res, 200, { ok: true, sentToSession: Boolean(sessionId), receiptId: sendRes?.receiptId || null });
        }

        if (action === "select_option" || action === "resume_handoff") {
          const isCustom = action === "select_option" && Boolean(body.customMode === true || selectedOption === "__custom__");
          const cleanNote = String(note || "").trim();
          if (isCustom && !cleanNote && resolvedAttachments.length === 0) {
            logServerError(req, pathname, 400, slug, "custom_note_required");
            return sendJson(res, 400, {
              ok: false,
              error: "custom_note_required",
              message: "选择「自定义指定」时请先在输入框填写具体方案",
            });
          }
          // 自定义模式强制忽略任何预设模型或选项字段，避免指令冲突
          const msgBase = isCustom
            ? `【自定义指定 · ${scope}】${cleanNote || "请查看附带的画面/文件并按此方案执行。"}`
            : action === "select_option"
              ? `【选择确认 · ${scope}】${selectedOption || ""} ${selectedModel ? JSON.stringify(selectedModel) : ""} ${note || ""}`.trim()
              : `【已完成接力 · ${scope}】继续执行。${note || ""}`.trim();
          const msg = `${msgBase}${attachmentBlock}`;
          let sendRes = null;
          if (sessionId) {
            sendRes = await dispatch.manager(proj, { kind: action, body, response: res, text: msg });
            if (!sendRes.ok) {
              const errMsg = sendRes.error || "orca_send_failed";
              logServerError(req, pathname, 502, slug, errMsg);
              return sendJson(res, 502, { ok: false, error: errMsg });
            }
          }
          appendDecisionRow(projectDir, {
            scope,
            decision: msgBase,
            decider: "user (workbench)",
            note: isCustom ? "custom" : (selectedOption || ""),
          });
          if (fs.existsSync(path.join(projectDir, ".workbench", "state.json"))) {
            await patchDecision({ pendingGate: null, lastRejectedGate: null }, sendRes);
            await gateSigner.recordEvent(
              projectDir,
              action,
              isCustom
                ? { scope, customMode: true, note: cleanNote, ...(eventAttachments ? { attachments: eventAttachments } : {}) }
                : { scope, selectedOption, selectedModel, note, ...(eventAttachments ? { attachments: eventAttachments } : {}) },
            );
          }
          scheduleRefreshBroadcast(action);
          return sendJson(res, 200, { ok: true, sentToSession: Boolean(sessionId), receiptId: sendRes?.receiptId || null });
        }

        logServerError(req, pathname, 400, slug, "unsupported_action");
        return sendJson(res, 400, { ok: false, error: "unsupported_action" });
      }

      // 7. POST /api/projects/:slug/message
      const sendMatch = /^\/api\/projects\/([^/]+)\/message$/.exec(pathname);
      if (req.method === "POST" && sendMatch) {
        const slug = sendMatch[1];
        const body = await readJsonBody(req);
        const text = String(body.text || "").trim();
        if (!text) {
          logServerError(req, pathname, 400, slug, "empty_message");
          return sendJson(res, 400, { ok: false, error: "empty_message" });
        }
        const scanned = refreshScan({ force: true });
        const proj = scanned.detailsBySlug.get(slug);
        if (!proj) {
          logServerError(req, pathname, 404, slug, "project_not_found");
          return sendJson(res, 404, { ok: false, error: "project_not_found" });
        }
        if (!proj.orca?.sessionId) {
          logServerError(req, pathname, 409, slug, "session_not_bound");
          return sendJson(res, 409, { ok: false, error: "session_not_bound" });
        }
        const sendRes = await dispatch.manager(proj, { kind: "message", body, response: res, text });
        if (!sendRes.ok) {
          logServerError(req, pathname, 502, slug, sendRes.error || "orca_send_failed");
          return sendJson(res, 502, sendRes);
        }
        sessionIdleMap.delete(slug);
        lastSessionMessageAtMap.set(slug, Date.now());
        return sendJson(res, 200, { ok: true, receiptId: sendRes.receiptId });
      }

      // 7a. POST /api/projects/:slug/session/message（轻量发消息/传图/附带画布帧给主控）
      const sessionMsgMatch = /^\/api\/projects\/([^/]+)\/session\/message$/.exec(pathname);
      if (req.method === "POST" && sessionMsgMatch) {
        const slug = sessionMsgMatch[1];
        const body = await readJsonBody(req);
        const scanned = refreshScan({ force: true });
        const proj = scanned.detailsBySlug.get(slug);
        if (!proj) {
          logServerError(req, pathname, 404, slug, "project_not_found");
          return sendJson(res, 404, { ok: false, error: "project_not_found" });
        }
        if (proj.readOnlyLegacy) {
          logServerError(req, pathname, 400, slug, "legacy_project_read_only");
          return sendJson(res, 400, { ok: false, error: "legacy_project_read_only" });
        }
        const sessionId = proj.orca?.sessionId || null;
        if (!sessionId) {
          logServerError(req, pathname, 400, slug, "no_active_session");
          return sendJson(res, 400, { ok: false, error: "no_active_session", message: "该项目尚未绑定活跃的主控会话" });
        }
        const attRes = resolveProjectAttachments(proj.paths.main, body?.attachments);
        if (!attRes.ok) {
          logServerError(req, pathname, 400, slug, attRes.error);
          return sendJson(res, 400, { ok: false, error: attRes.error });
        }
        const cleanText = String(body?.text || "").trim();
        if (!cleanText && attRes.items.length === 0) {
          logServerError(req, pathname, 400, slug, "message_empty");
          return sendJson(res, 400, { ok: false, error: "message_empty", message: "请输入消息或先附带画面/文件" });
        }
        const lead = cleanText || "请查看附带的画面/文件并按此跟进处理。";
        const fullMessage = `${lead}${formatAttachmentPromptBlock(attRes.items)}`;
        const sendRes = await dispatch.manager(proj, { kind: "message", body, response: res, text: fullMessage });
        if (!sendRes.ok) {
          const errMsg = sendRes.error || "orca_send_failed";
          logServerError(req, pathname, 502, slug, errMsg);
          return sendJson(res, 502, { ok: false, error: errMsg });
        }
        await gateSigner.recordEvent(proj.paths.main, "owner_message", {
          sessionId,
          text: cleanText,
          lead,
          attachments: summarizeAttachmentsForEvent(attRes.items),
          receiptId: sendRes.receiptId || null,
        });
        sessionIdleMap.delete(slug);
        lastSessionMessageAtMap.set(slug, Date.now());
        return sendJson(res, 200, {
          ok: true,
          requestId: sendRes.receiptId || null,
          sentAttachmentsCount: attRes.items.length,
        });
      }

      // 7b. POST /api/projects/:slug/session/retry（手动一键唤醒原会话）
      const retryMatch = /^\/api\/projects\/([^/]+)\/session\/retry$/.exec(pathname);
      if (req.method === "POST" && retryMatch) {
        const slug = retryMatch[1];
        const body = await readJsonBody(req);
        const scanned = refreshScan({ force: true });
        const proj = scanned.detailsBySlug.get(slug);
        if (!proj) {
          logServerError(req, pathname, 404, slug, "project_not_found");
          return sendJson(res, 404, { ok: false, error: "project_not_found" });
        }
        if (proj.readOnlyLegacy) {
          logServerError(req, pathname, 400, slug, "legacy_project_read_only");
          return sendJson(res, 400, { ok: false, error: "legacy_project_read_only" });
        }
        const sessionId = proj.orca?.sessionId || null;
        if (!sessionId) {
          logServerError(req, pathname, 409, slug, "session_not_bound");
          return sendJson(res, 409, { ok: false, error: "session_not_bound" });
        }
        const cleanPrompt = String(body?.prompt ?? "继续").trim() || "继续";
        cancelRetryTimer(slug);
        const sendRes = await dispatch.manager(proj, { kind: "retry", body, response: res, text: cleanPrompt });
        if (!sendRes.ok) {
          const errMsg = sendRes.error || "orca_send_failed";
          logServerError(req, pathname, 502, slug, errMsg);
          return sendJson(res, 502, { ok: false, error: errMsg });
        }
        if (fs.existsSync(path.join(proj.paths.main, ".workbench", "state.json"))) {
          await gateSigner.recordEvent(proj.paths.main, "session_manual_retry", {
            sessionId,
            prompt: cleanPrompt,
            receiptId: sendRes.receiptId || null,
          });
        }
        sessionHealthMap.delete(slug);
        sessionIdleMap.delete(slug);
        lastSessionMessageAtMap.set(slug, Date.now());
        emitProjectUpdatedNow("session_manual_retry", slug);
        return sendJson(res, 200, { ok: true, receiptId: sendRes.receiptId || null });
      }

      // 7c. POST /api/projects/:slug/session/switch-model（一键换宿主/模型原地接力续跑）
      const switchMatch = /^\/api\/projects\/([^/]+)\/session\/switch-model$/.exec(pathname);
      if (req.method === "POST" && switchMatch) {
        const slug = switchMatch[1];
        const body = await readJsonBody(req);
        const hostId = String(body?.hostId || "").trim();
        if (!hostId) {
          logServerError(req, pathname, 400, slug, "missing_host_id");
          return sendJson(res, 400, { ok: false, error: "missing_host_id" });
        }
        const scanned = refreshScan({ force: true });
        const proj = scanned.detailsBySlug.get(slug);
        if (!proj) {
          logServerError(req, pathname, 404, slug, "project_not_found");
          return sendJson(res, 404, { ok: false, error: "project_not_found" });
        }
        if (proj.readOnlyLegacy) {
          logServerError(req, pathname, 400, slug, "legacy_project_read_only");
          return sendJson(res, 400, { ok: false, error: "legacy_project_read_only" });
        }
        const rawMode = String(body?.mode || proj.orca?.mode || "direct").trim();
        const targetMode = rawMode === "pm" || rawMode === "direct" ? rawMode : "direct";
        const modelId = body?.modelId ? String(body.modelId).trim() : null;
        const effort = body?.effort ? String(body.effort).trim() : null;
        const note = body?.note ? String(body.note).trim() : "";
        const oldSessionId = proj.orca?.sessionId || null;

        const prompt = buildFailoverPrompt({ proj, hostId, oldSessionId, note, repoRoot });
        const launchRes = await dispatch.manager(proj, { kind: "switch", body, response: res, launch: {
          mode: targetMode,
          hostId,
          modelId,
          effort,
          prompt,
        } });
        if (!launchRes.ok) {
          const errMsg = launchRes.error || "orca_launch_failed";
          logServerError(req, pathname, 502, slug, errMsg);
          return sendJson(res, 502, { ok: false, error: errMsg });
        }

        // 仅在新会话确认启动成功后才取消旧定时器并切换绑定，避免启动失败破坏原会话
        cancelRetryTimer(slug);
        const statePath = path.join(proj.paths.main, ".workbench", "state.json");
        if (fs.existsSync(statePath)) {
          let diskState = null;
          try {
            diskState = JSON.parse(fs.readFileSync(statePath, "utf8"));
          } catch {
            diskState = null;
          }
          const diskGate = diskState?.pendingGate && typeof diskState.pendingGate === "object"
            ? diskState.pendingGate
            : null;
          const diskGateIsBlocked = Boolean(diskGate && (diskGate.kind === "blocked_resolution" || diskGate.scope === "unblock"));
          const wasBlockedHold = Boolean(
            proj.isBlockedPause ||
            diskState?.status === "blocked" ||
            diskState?.tracks?.main?.status === "blocked" ||
            diskGateIsBlocked ||
            proj.pendingGates?.some((g) => g.kind === "blocked_resolution" || g.scope === "unblock"),
          );
          const shouldClearBlockedGate = wasBlockedHold && (!diskGate || diskGateIsBlocked);
          const switched = await gateSigner.patchState(proj.paths.main, {
            status: "running",
            ...(wasBlockedHold ? { tracks: { main: { status: "running" } } } : {}),
            ...(shouldClearBlockedGate ? { pendingGate: null, lastRejectedGate: null } : {}),
            orca: {
              mode: targetMode,
              sessionId: launchRes.sessionId,
              chatId: launchRes.chatId,
              itemId: launchRes.itemId,
              hostId,
              modelId,
              effort,
              previousSessionId: oldSessionId,
              ...(diskState?.orca?.pmSessionId ? { pmSessionId: launchRes.sessionId, pmChatId: launchRes.chatId, pmItemId: launchRes.itemId } : {}),
            },
          }, { gate: diskGate, session: diskState?.orca?.sessionId || diskState?.orca?.pmSessionId ? oldSessionId : null });
          if (!switched.ok) return sendJson(res, 409, { ok: false, error: "新会话已受理，原门禁或绑定变更，请核对" });
          await gateSigner.recordEvent(proj.paths.main, "session_switched", {
            previousSessionId: oldSessionId,
            sessionId: launchRes.sessionId,
            chatId: launchRes.chatId,
            hostId,
            modelId,
            effort,
            mode: targetMode,
            ...(note ? { note } : {}),
          });
        }

        db.upsertSession({
          slug,
          mode: targetMode,
          sessionId: launchRes.sessionId,
          chatId: launchRes.chatId,
          itemId: launchRes.itemId,
          hostId,
          modelId,
          effort,
          projectPath: proj.paths.main,
          skill: proj.skill,
        });

        appendDecisionRow(proj.paths.main, {
          scope: "session-failover",
          decision: `主控会话接力切换至 ${hostId}${modelId ? ` / ${modelId}` : ""}${effort ? ` (${effort})` : ""}`,
          decider: "user (workbench)",
          note: [
            oldSessionId ? `原会话 ${oldSessionId}` : "",
            launchRes.sessionId ? `新会话 ${launchRes.sessionId}` : "",
            note,
          ].filter(Boolean).join("；"),
        });

        sessionHealthMap.delete(slug);
        sessionIdleMap.delete(slug);
        lastSessionMessageAtMap.set(slug, Date.now());
        emitProjectUpdatedNow("session_switched", slug);
        return sendJson(res, 200, {
          ok: true,
          sessionId: launchRes.sessionId,
          chatId: launchRes.chatId,
          hostId,
          modelId,
          effort,
        });
      }

      // 8a. POST /api/projects/:slug/remote/probe
      const probeMatch = /^\/api\/projects\/([^/]+)\/remote\/probe$/.exec(pathname);
      if (req.method === "POST" && probeMatch) {
        const slug = probeMatch[1];
        const scanned = refreshScan({ force: false });
        const proj = scanned.detailsBySlug.get(slug);
        if (!proj) return sendJson(res, 404, { ok: false, error: "project_not_found" });
        const info = await remoteProbe.probeProject({
          slug,
          projectDir: proj.paths.main,
          activeStage: proj.currentStageLabel,
          force: true,
        });
        return sendJson(res, 200, { ok: true, remote: info });
      }

      // 8b. POST /api/projects/:slug/remote/pull-frame
      const pullMatch = /^\/api\/projects\/([^/]+)\/remote\/pull-frame$/.exec(pathname);
      if (req.method === "POST" && pullMatch) {
        const slug = pullMatch[1];
        const body = await readJsonBody(req);
        const scanned = refreshScan({ force: false });
        const proj = scanned.detailsBySlug.get(slug);
        if (!proj) return sendJson(res, 404, { ok: false, error: "project_not_found" });
        if (proj.readOnlyLegacy) return sendJson(res, 400, { ok: false, error: "legacy_project_read_only" });
        const pullRes = await remoteProbe.pullFrame({
          slug,
          projectDir: proj.paths.main,
          remoteRelPath: body.remoteRelPath,
        });
        return sendJson(res, pullRes.ok ? 200 : 400, pullRes);
      }

      // 9. POST / DELETE /api/roots
      if (pathname === "/api/roots" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (!body.path || !path.isAbsolute(body.path)) {
          return sendJson(res, 400, { ok: false, error: "absolute_path_required" });
        }
        db.addCustomRoot(path.resolve(body.path), body.kind || "video", body.label || null);
        setupWatchers();
        scheduleRefreshBroadcast("roots_updated");
        return sendJson(res, 200, { ok: true, roots: getConfiguredRoots(db) });
      }
      if (pathname === "/api/roots" && req.method === "DELETE") {
        const body = await readJsonBody(req);
        if (!body.path) return sendJson(res, 400, { ok: false, error: "path_required" });
        db.removeCustomRoot(path.resolve(body.path));
        setupWatchers();
        scheduleRefreshBroadcast("roots_updated");
        return sendJson(res, 200, { ok: true, roots: getConfiguredRoots(db) });
      }

      // 10a. GET /api/media?root=<idOrSlug>&path=<relPath>
      if (req.method === "GET" && pathname === "/api/media") {
        const rootKey = reqUrl.searchParams.get("root") || "";
        const relPath = reqUrl.searchParams.get("path") || "";
        const scanned = refreshScan({ force: false });
        const resolved = resolveAuthorizedTarget(rootKey, relPath, scanned, { allowWorkbenchMedia: true });
        if (!resolved.ok) return sendJson(res, resolved.status, { ok: false, error: resolved.error });
        const { baseReal, targetReal } = resolved;
        if (!isDirectLoopbackRequest(req) && /\/(?:HANDOFF\.md|DECISIONS\.md|reviews\/[^/]+-(?:user|independent)\.(?:json|md))$/i.test(targetReal)) {
          return sendJson(res, 403, { ok: false, error: "loopback_only" });
        }
        if (/\.html?$/i.test(targetReal)) {
          const headers = { "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: 'self'; base-uri 'none'; frame-ancestors 'self'" };
          if (path.basename(targetReal) !== "article.html") return streamFileWithRange(req, res, targetReal, headers);
          // 仅重写同目录普通图片名，实际取图仍须通过媒体接口的路径与敏感文件检查。
          const folder = path.relative(baseReal, path.dirname(targetReal));
          const html = fs.readFileSync(targetReal, "utf8").replace(/(<img\b[^>]*?\ssrc\s*=\s*)(["'])([^"']*)\2/gi,
            (_, prefix, quote, src) => {
              if (!/^[\w\p{L}-][\w\p{L}. -]*\.(png|jpe?g|webp)$/iu.test(src) || isPathForbidden(src)) return prefix + quote + "data:," + quote;
              const url = `/api/media?root=${encodeURIComponent(rootKey)}&path=${encodeURIComponent(path.join(folder, src))}`;
              return prefix + quote + url + quote;
            });
          res.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" });
          return res.end(html);
        }
        return streamFileWithRange(req, res, targetReal);
      }

      // 10a-2. GET /api/doc?root=<slug>&path=<relPath>（零依赖排版阅读页）
      if (req.method === "GET" && pathname === "/api/doc") {
        const rootKey = reqUrl.searchParams.get("root") || "";
        const relPath = reqUrl.searchParams.get("path") || "";
        const scanned = refreshScan({ force: false });
        const resolved = resolveAuthorizedTarget(rootKey, relPath, scanned);
        if (!resolved.ok) return sendJson(res, resolved.status, { ok: false, error: resolved.error });
        const { targetReal } = resolved;
        if (!isDirectLoopbackRequest(req) && /\/(?:HANDOFF\.md|DECISIONS\.md|reviews\/[^/]+-(?:user|independent)\.(?:json|md))$/i.test(targetReal)) {
          return sendJson(res, 403, { ok: false, error: "loopback_only" });
        }

        if (!DOC_ALLOWED_EXT_RE.test(targetReal)) {
          return sendJson(res, 403, {
            ok: false,
            error: "doc_extension_forbidden",
            message: "仅支持阅读 Markdown 与纯文本文稿",
          });
        }
        let stat;
        try {
          stat = fs.statSync(targetReal);
        } catch {
          return sendJson(res, 404, { ok: false, error: "file_not_found" });
        }
        if (!stat.isFile()) {
          return sendJson(res, 404, { ok: false, error: "file_not_found" });
        }
        if (stat.size > DOC_MAX_BYTES) {
          return sendJson(res, 413, {
            ok: false,
            error: "doc_too_large",
            message: "文稿超过 5 MiB 阅读上限，请用本地应用打开",
          });
        }

        const content = fs.readFileSync(targetReal, "utf8");
        const projKey = rootKey.endsWith("-archival") ? rootKey.slice(0, -"-archival".length) : rootKey;
        const proj = scanned.detailsBySlug.get(rootKey) || scanned.detailsBySlug.get(projKey);
        const filmTitle = proj?.title || projKey;
        const cleanRel = path.relative(resolved.baseReal, targetReal).replace(/\\/g, "/");
        const html = renderDocPageHtml({
          root: rootKey,
          relPath: cleanRel,
          filmTitle,
          content,
          isLoopback: isDirectLoopbackRequest(req),
          isMarkdown: MARKDOWN_EXT_RE.test(targetReal),
          isJson: /\.json$/i.test(targetReal),
          embed: reqUrl.searchParams.get("embed") === "1",
          isPathForbidden,
        });
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-disposition": "inline",
          "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'self'",
          "content-length": Buffer.byteLength(html),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(html);
        return;
      }

      // 10a-3. POST /api/open-local（仅本机回环调起默认应用打开安全文稿/媒体）
      if (req.method === "POST" && pathname === "/api/open-local") {
        const body = await readJsonBody(req);
        const rootKey = String(body?.root || "").trim();
        const relPath = String(body?.path || "").trim();
        const scanned = refreshScan({ force: false });
        const resolved = resolveAuthorizedTarget(rootKey, relPath, scanned);
        if (!resolved.ok) return sendJson(res, resolved.status, { ok: false, error: resolved.error });
        const { targetReal } = resolved;

        let stat;
        try {
          stat = fs.statSync(targetReal);
        } catch {
          return sendJson(res, 404, { ok: false, error: "file_not_found" });
        }
        if (!stat.isFile() || !OPEN_LOCAL_ALLOWED_EXT_RE.test(targetReal)) {
          return sendJson(res, 403, {
            ok: false,
            error: "open_extension_forbidden",
            message: "该文件类型不支持直接调起本地应用",
          });
        }
        try {
          await runOpenLocal(targetReal);
          return sendJson(res, 200, { ok: true, opened: relPath });
        } catch (err) {
          logServerError(req, pathname, 500, rootKey, err.message || "open_local_failed");
          return sendJson(res, 500, {
            ok: false,
            error: "open_local_failed",
            message: "调起本机应用失败",
          });
        }
      }

      // 10b. GET /sandbox/:slug/*
      const sandboxMatch = /^\/sandbox\/([^/]+)(\/.*)?$/.exec(pathname);
      if (req.method === "GET" && sandboxMatch) {
        const slug = sandboxMatch[1];
        const sub = sandboxMatch[2] || "/index.html";
        const rel = sub === "/" ? "index.html" : sub.replace(/^\/+/, "");
        if (isPathForbidden(rel)) return sendJson(res, 403, { ok: false, error: "forbidden_path" });

        const scanned = refreshScan({ force: false });
        const proj = scanned.detailsBySlug.get(slug);
        const mtDir = proj?.paths?.minitool;
        if (!mtDir || !fs.existsSync(mtDir)) {
          return sendJson(res, 404, { ok: false, error: "sandbox_not_found" });
        }
        const useDist = proj.cabinets.minitool.sandboxRoot === "dist" || fs.existsSync(path.join(mtDir, "dist", "index.html"));
        const distDir = useDist ? path.join(mtDir, "dist") : mtDir;
        const candidate = path.resolve(distDir, rel);
        if (!fs.existsSync(candidate)) return sendJson(res, 404, { ok: false, error: "sandbox_asset_not_found" });
        const distReal = fs.realpathSync(distDir);
        const targetReal = fs.realpathSync(candidate);
        if (!isSubPath(distReal, targetReal) || !isContainedInWatchedRoots(targetReal, scanned) || isPathForbidden(path.relative(distReal, targetReal))) {
          return sendJson(res, 403, { ok: false, error: "sandbox_traversal_forbidden" });
        }
        return streamFileWithRange(req, res, targetReal, {
          "content-security-policy": "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'none'; frame-ancestors 'self'",
          "access-control-allow-origin": "*",
          "cache-control": "no-cache",
          "vary": "Origin",
        });
      }

      // 11. GET /api/events (SSE)
      if (req.method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        sseClients.add(res);
        const scanned = refreshScan({ force: false });
        syncProjectWatchers(scanned);
        if (!lastBroadcastFingerprint) {
          lastBroadcastFingerprint = computeProjectsFingerprint(scanned);
        }
        res.write(
          `event: snapshot\ndata: ${JSON.stringify({
            externalVolumeMounted: scanned.externalVolumeMounted,
            count: scanned.projects.length,
            at: new Date().toISOString(),
          })}\n\n`,
        );
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      // 本机已安装的免费可商用开源字库白名单直供（SIL OFL 1.1：霞鹜文楷 + 思源黑体）
      const fontDir = process.env.WORKBENCH_FONT_DIR || path.join(homedir(), "Library/Fonts");
      const ALLOWED_LOCAL_FONTS = {
        "LxgwWenKai-Regular.ttf": path.join(fontDir, "LxgwWenKai-Regular.ttf"),
        "NotoSansSC-Regular.otf": path.join(fontDir, "NotoSansSC-Regular.otf"),
        "NotoSansSC-Bold.otf": path.join(fontDir, "NotoSansSC-Bold.otf"),
      };
      if (req.method === "GET" && pathname.startsWith("/fonts/")) {
        const fontName = pathname.slice("/fonts/".length);
        const fontPath = Object.prototype.hasOwnProperty.call(ALLOWED_LOCAL_FONTS, fontName)
          ? ALLOWED_LOCAL_FONTS[fontName]
          : null;
        if (!fontPath || !fs.existsSync(fontPath)) {
          return sendJson(res, 404, { ok: false, error: "font_not_found" });
        }
        return streamFileWithRange(req, res, fontPath, {
          "cache-control": "public, max-age=86400",
        });
      }

      // 静态托管 web/
      if (req.method === "GET" && !pathname.startsWith("/api/")) {
        const clean = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        if (clean.includes("..")) return sendJson(res, 403, { ok: false, error: "forbidden" });
        const candidate = path.join(webRoot, clean);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          const ext = path.extname(candidate).toLowerCase();
          const staticHeaders = [".html", ".css", ".mjs", ".js"].includes(ext)
            ? { "cache-control": "no-cache" }
            : {};
          return streamFileWithRange(req, res, candidate, staticHeaders);
        }
        if (pathname === "/favicon.ico") {
          res.writeHead(204);
          res.end();
          return;
        }
        const fallbackIndex = path.join(webRoot, "index.html");
        if (fs.existsSync(fallbackIndex)) {
          return streamFileWithRange(req, res, fallbackIndex, { "cache-control": "no-cache" });
        }
        return sendJson(res, 404, { ok: false, error: "web_not_built_yet" });
      }

      return sendJson(res, 404, { ok: false, error: "not_found" });
    } catch (err) {
      if (err.dispatchStatus) return sendJson(res, err.dispatchStatus, { ok: false, error: err.message });
      if (err.message === "payload_too_large") {
        return sendJson(res, 413, { ok: false, error: "payload_too_large" });
      }
      logServerError(req, pathname, 500, "-", err.message || String(err));
      return sendJson(res, 500, { ok: false, error: "internal_error", detail: err.message });
    }
  });

  return {
    server,
    db,
    csrfToken, rooms,
    async listen() {
      setupWatchers();
      try {
        const initScanned = refreshScan({ force: true });
        syncProjectWatchers(initScanned);
        lastBroadcastFingerprint = computeProjectsFingerprint(initScanned);
      } catch {
        // 忽略首扫异常，等待后续请求或巡检恢复
      }
      rooms.observe();
      startRuntimeLoop();
      startStateWatchLoop();
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      const addr = server.address();
      return { host, port: typeof addr === "object" && addr ? addr.port : port };
    },
    async close() {
      closed = true;
      if (stateWatchTimer) clearInterval(stateWatchTimer);
      if (runtimeTimer) clearInterval(runtimeTimer);
      if (broadcastTimer) clearTimeout(broadcastTimer);
      for (const timer of retryTimers.values()) {
        clearTimeout(timer);
      }
      retryTimers.clear();
      sessionHealthMap.clear();
      sessionIdleMap.clear();
      lastSessionMessageAtMap.clear();
      for (const w of projectWatchers.values()) {
        try {
          w.close();
        } catch {
          // 忽略
        }
      }
      projectWatchers.clear();
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          // 忽略
        }
      }
      for (const c of sseClients) {
        try {
          c.end();
        } catch {
          // 忽略
        }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await rooms.settle()?.catch(()=>{});
      db.close();
    },
  };
}

// 仅在直接作为主入口执行时启动监听
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || 18420);
  const app = createWorkbenchServer({ host, port });
  app.listen().then((addr) => {
    const modeNote = isLoopbackHost(addr.host) ? " (loopback only)" : ` (LAN enabled on ${addr.host}:${addr.port})`;
    const displayHost = isLoopbackHost(addr.host) ? addr.host : "127.0.0.1";
    console.log(`[video-workbench] listening on http://${displayHost}:${addr.port}${modeNote}`);
  }).catch((err) => {
    console.error(`[video-workbench] failed to start: ${err.message}`);
    process.exit(1);
  });
}
