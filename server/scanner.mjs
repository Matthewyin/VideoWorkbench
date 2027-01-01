import { landscapeSafe } from "../web/matrix.mjs";
import { normalizeSignScope } from "./gate-signer.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";

function getExternalRoot() {
  const raw = process.env.WORKBENCH_EXTERNAL_ROOT;
  return raw && raw.trim() ? raw.trim() : "";
}

function getDefaultRootDefs() {
  const home = homedir();
  const defs = [
    { path: path.join(home, "Coding/travel"), kind: "travel", external: false },
    { path: path.join(home, "Coding/video"), kind: "video", external: false },
  ];
  const extRoot = getExternalRoot();
  if (extRoot) {
    defs.unshift({ path: path.join(extRoot, "travel"), kind: "travel", external: true });
    defs.push({ path: path.join(extRoot, "video"), kind: "video", external: true });
    defs.push({ path: path.join(extRoot, "video/xhs-minitools"), kind: "minitool", external: true });
  }
  return defs;
}

const IGNORE_DIR_NAMES = new Set([
  "bgm-library",
  "tts-voice-library",
  "video-template-library",
  "node_modules",
  "tests",
  "shared",
  "audits",
  "out",
  "assets",
  "episodes",
  "tuishu-pipeline",
  "xhs-minitools",
  "projects",
  "travel",
  "旅行活动与实游",
  "百家姓",
]);

const PROJECT_MARKERS = [
  ".workbench",
  "render-manifest.json",
  "9x16/render-manifest.json",
  "16x9/render-manifest.json",
  "teardown.json",
  "design-tokens.json",
  "scenic.json",
  "archival.json",
  "timeline.json",
  "timeline_manifest.json",
  "research",
  "output",
  "发布稿.md",
  "发布文案",
  "公众号贴图",
  "公众号长文",
  "小红书主题图文",
  "小红书图文",
  "小红书老照片图文",
  "youtube-drafts.json",
  "render-manifest-16x9.json",
  "DECISIONS.md",
  "HANDOFF.md",
  "work",
];

const wideTokens = {
  canvas: { width: 1920, height: 1080, fps: 30 },
  safe: landscapeSafe,
  subtitle: { font: "NotoSansSC-Bold", size: 42, minSize: 36, maxWidth: 1680, center: [960, 976], outlinePx: 2, maxChars: 26, minSeconds: 0.9 },
  colors: { background: null, subtitle: null, outline: null },
  motion: { easing: {}, durationsFrames: {} },
};

const FALLBACK_TOKENS = {
  "scenic-16x9": { ...wideTokens, map: { labelMinPx: 26, zoomEasing: "smoothstep" } },
  "artifact-16x9": {
    ...wideTokens,
    colors: { ...wideTokens.colors, annotation: null },
    motion: { easing: {}, durationsFrames: { handoffRange: [24, 30] } },
    labels: { header: 34, component: 32, ruler: 30 },
  },
  scenic: {
    canvas: { width: 1080, height: 1920, fps: 30 },
    safe: {
      topClear: [0, 200],
      header: [205, 265],
      leftTag: [42, 560],
      watermark: [645, 208, 1040, 260],
      subject: [36, 280, 1044, 1410],
      subtitle: [1420, 1490],
      bottomClear: [1500, 1920],
    },
    subtitle: { font: "NotoSansSC-Bold", size: 41, minSize: 36, maxWidth: 996, center: [540, 1455], outlinePx: 2, maxChars: 16, minSeconds: 0.9 },
    colors: { background: "#254F60", subtitle: "#FFF8E7", outline: "#141414" },
  },
  artifact: {
    canvas: { width: 1080, height: 1920, fps: 30 },
    safe: {
      topClear: [0, 200],
      header: [205, 265],
      leftTag: [48, 560],
      watermark: [645, 208, 1040, 260],
      subject: [36, 280, 1044, 1410],
      subtitle: [1420, 1490],
      bottomClear: [1500, 1920],
    },
    subtitle: { font: "NotoSansSC-Bold", size: 41, minSize: 36, maxWidth: 996, center: [540, 1455], outlinePx: 2, maxChars: 16, minSeconds: 0.9 },
    colors: { background: "#1E2226", subtitle: "#F5F3EB", outline: "#141414", annotation: "#D9A441" },
  },
  "cooking-9x16": {
    canvas: { width: 1080, height: 1920, fps: 24 },
    safe: {
      topClear: [0, 200],
      header: [205, 265],
      leftTag: [42, 560],
      watermark: [645, 208, 1040, 260],
      subject: [36, 280, 1044, 1410],
      subtitle: [1420, 1490],
      bottomClear: [1500, 1920],
      subtitleEndExclusive: true,
    },
    subtitle: { font: "NotoSansSC-Bold", size: 34, minSize: 31, xBounds: [48, 1032], dualBaseline: "alphabetic", hanPerSecondMax: 12 },
    colors: { background: "#2A1F19", subtitle: "#FFF8E7", outline: "#141414" },
  },
  "cooking-16x9": {
    canvas: { width: 1920, height: 1080, fps: 24 },
    safe: { ...landscapeSafe, subtitleEndExclusive: true },
    subtitle: { font: null, size: 36, minSize: 32, xBounds: [96, 1824], dualBaseline: "alphabetic", hanPerSecondMax: 12 },
    contrastMin: 4.5,
    colors: {},
    motion: { easing: {}, durationsFrames: {} },
  },
};

function safeReadJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function safeReadText(filePath, maxBytes = 512 * 1024) {
  try {
    if (!fs.existsSync(filePath)) return "";
    const stat = fs.statSync(filePath);
    if (stat.size > maxBytes) {
      const fd = fs.openSync(filePath, "r");
      const buf = Buffer.alloc(maxBytes);
      fs.readSync(fd, buf, 0, maxBytes, 0);
      fs.closeSync(fd);
      return buf.toString("utf8");
    }
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function safeReaddir(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isExternalPath(p) {
  const str = String(p || "");
  if (!str) return false;
  const extRoot = getExternalRoot();
  if (extRoot && path.resolve(str).startsWith(path.resolve(extRoot))) return true;
  const volumesPrefix = `${path.sep}Volumes${path.sep}`;
  return str.startsWith(volumesPrefix);
}

function mediaUrl(rootKey, relPath) {
  return `/api/media?root=${encodeURIComponent(rootKey)}&path=${encodeURIComponent(relPath.replace(/\\/g, "/"))}`;
}

function docUrl(rootKey, relPath) {
  return `/api/doc?root=${encodeURIComponent(rootKey)}&path=${encodeURIComponent(relPath.replace(/\\/g, "/"))}`;
}

const KEY_PROCESS_DOC_RE = /(口播正文|口播稿|分镜规划|创作策划|资料笔记|审核记录|发布稿|DECISIONS|HANDOFF)/i;
const FORBIDDEN_DOC_RE = /(\.env($|\.)|secret|token|credential|id_rsa|private[-_]?key|\.key$|\.pem$)/i;

// 只读扫描项目过程文稿与审核报告（跳过内部派单提示词 _orca_spec_*.md 与敏感文件名）
function collectProcessDocs(mainDir, slug, archivalDir) {
  const docs = [];
  const seen = new Set();

  function scanFolder(baseDir, rootKey, subDir) {
    const baseReal = realpathSafe(baseDir);
    const targetDir = subDir ? path.join(baseDir, subDir) : baseDir;
    for (const entry of safeReaddir(targetDir)) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith(".")) continue;
      if (!/\.md$/i.test(entry.name)) continue;
      if (/^_orca_spec_.*\.md$/i.test(entry.name)) continue;
      if (FORBIDDEN_DOC_RE.test(entry.name)) continue;
      const relPath = subDir ? path.posix.join(subDir, entry.name) : entry.name;
      const dedupeKey = `${rootKey}:${relPath}`;
      if (seen.has(dedupeKey)) continue;
      const fullPath = path.join(baseDir, relPath);
      const real = realpathSafe(fullPath);
      if (!real.startsWith(baseReal + path.sep)) continue;
      const st = safeStat(fullPath);
      if (!st || !st.isFile()) continue;
      seen.add(dedupeKey);
      docs.push({
        name: entry.name,
        relPath,
        root: rootKey,
        sizeBytes: st.size,
        updatedAt: st.mtime.toISOString(),
        docUrl: docUrl(rootKey, relPath),
      });
    }
  }

  scanFolder(mainDir, slug, "");
  scanFolder(mainDir, slug, "research");
  scanFolder(mainDir, slug, "reviews");
  if (archivalDir && fs.existsSync(archivalDir)) {
    scanFolder(archivalDir, `${slug}-archival`, "");
  }

  docs.sort((a, b) => {
    const pa = KEY_PROCESS_DOC_RE.test(a.name) ? 0 : 1;
    const pb = KEY_PROCESS_DOC_RE.test(b.name) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return String(b.updatedAt).localeCompare(String(a.updatedAt));
  });
  return docs;
}

function loadDefaultTemplates() {
  const agentsRoot = process.env.WORKBENCH_AGENTS_ROOT || path.join(homedir(), ".agents");
  const parsed = safeReadJson(path.join(agentsRoot, "references/video-production/templates/design-tokens.json"));
  return { ...FALLBACK_TOKENS, ...parsed };
}

function configuredDefaults() {
  let defaults = getDefaultRootDefs();
  const envRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  if (envRoots) {
    try {
      const parsed = JSON.parse(envRoots);
      if (Array.isArray(parsed)) {
        defaults = parsed.map((item) =>
          typeof item === "string"
            ? { path: item, kind: item.includes("minitool") ? "minitool" : item.includes("travel") ? "travel" : "video", external: isExternalPath(item) }
            : { path: item.path, worktreeId: item.worktreeId, kind: item.kind || "video", external: Boolean(item.external ?? isExternalPath(item.path)) },
        );
      }
    } catch {
      defaults = envRoots
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((p) => ({
          path: p,
          kind: p.includes("minitool") ? "minitool" : p.includes("travel") ? "travel" : "video",
          external: isExternalPath(p),
        }));
    }
  }

  return defaults;
}

// 跨盘直跑只接受服务端根目录声明。客户端新增的监控目录和请求参数不能授权映射。
export function directWorktreeForRoot(root) {
  const defaults = configuredDefaults();
  const entries = defaults.filter(r => realpathSafe(r.path) === root.realPath);
  if (!entries.some(r => r.worktreeId !== undefined)) return undefined;
  const id = entries[0].worktreeId;
  if (entries.length !== 1 || defaults.filter(r => r.worktreeId === id).length !== 1 ||
      entries[0].path !== root.path || root.custom ||
      typeof id !== "string" || !id.trim() || id !== id.trim()) return null;
  return id;
}

export function getConfiguredRoots(db) {
  const defaults = configuredDefaults();
  const custom = db ? db.listCustomRoots().map((r) => ({ path: r.path, kind: r.kind, external: isExternalPath(r.path), custom: true })) : [];
  const all = [...defaults, ...custom];

  // 按 realpath 去重，保留首个声明
  const seen = new Set();
  const deduped = [];
  for (const r of all) {
    const exists = fs.existsSync(r.path);
    const real = exists ? realpathSafe(r.path) : path.resolve(r.path);
    if (seen.has(real)) continue;
    seen.add(real);
    deduped.push({
      path: r.path,
      realPath: real,
      kind: r.kind,
      external: Boolean(r.external),
      custom: Boolean(r.custom),
      exists,
      mounted: exists,
    });
  }
  return deduped;
}

export function isExternalVolumeMounted(roots) {
  const extRoots = roots.filter((r) => r.external);
  if (extRoots.length === 0) {
    const extRoot = getExternalRoot();
    return extRoot ? fs.existsSync(extRoot) : false;
  }
  return extRoots.some((r) => r.mounted);
}

function hasProjectMarker(dirPath) {
  const base = path.basename(dirPath);
  if (base.startsWith(".") || base.startsWith("Git备份-") || IGNORE_DIR_NAMES.has(base)) return false;
  for (const m of PROJECT_MARKERS) {
    if (fs.existsSync(path.join(dirPath, m))) return true;
  }
  // 顶层含成片 mp4 的目录也视为历史旧片项目
  const entries = safeReaddir(dirPath);
  return entries.some((e) => e.isFile() && /\.(mp4|mov)$/i.test(e.name));
}

function inferSkill({ dirPath, slug, kind, renderManifest, scenicJson }) {
  const profile = String(renderManifest?.profile || "");
  if (profile.startsWith("scenic") || scenicJson) return "scenic-history-video";
  if (profile.startsWith("artifact") || /lamp|yucong|tongchema|铜车马|宫灯|玉琮|artifact/i.test(slug)) {
    return "artifact-teardown-video";
  }
  if (profile.startsWith("cooking") || /yangrou|zhajiangmian|shuan|cook|mian|菜|肉|面/i.test(slug)) {
    return "cooking-process-video";
  }
  if (kind === "travel" || fs.existsSync(path.join(dirPath, "公众号贴图"))) {
    return "scenic-history-video";
  }
  // 尝试从 docs/PHASE0-BRIEF.md 或 research 文件中判断
  if (fs.existsSync(path.join(dirPath, "docs", "V3-9X16-PLAN.md"))) return "cooking-process-video";
  if (fs.existsSync(path.join(dirPath, "models")) || fs.existsSync(path.join(dirPath, "blender"))) {
    return "artifact-teardown-video";
  }
  return "artifact-teardown-video";
}

function canonicalApproveText(scope = "") {
  if (scope === "voice") return "同意按此版锁轴";
  if (scope.startsWith("samples-") || scope.startsWith("visual-")) return "同意按此样张继续";
  if (/^C[0-9]+$/.test(scope)) return "同意按此预览继续";
  if (scope.startsWith("music-")) return "同意使用本片的配乐";
  if (scope === "title") return "同意使用此标题";
  if (scope.startsWith("cover-")) return "同意使用此封面";
  return "同意按此版继续";
}

function parseDecisionsMd(mdText) {
  const rows = [];
  if (!mdText) return rows;
  for (const line of mdText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("|") && !trimmed.startsWith("| ---") && !trimmed.startsWith("| 日期")) {
      const cells = trimmed.split("|").slice(1, -1).map((c) => c.trim());
      if (cells.length >= 4) {
        rows.push({
          date: cells[0],
          scope: cells[1],
          decision: cells[2],
          decider: cells[3],
          evidence: cells[5] || cells[4] || "",
        });
      }
    } else if (trimmed.startsWith("- ") && /20\d{2}-\d{2}-\d{2}/.test(trimmed)) {
      const m = trimmed.match(/^- (\d{4}-\d{2}-\d{2})[^：:]*[：:]\s*(.+)$/);
      if (m) {
        rows.push({
          date: m[1],
          scope: trimmed.slice(2, Math.min(trimmed.indexOf("：") > 0 ? trimmed.indexOf("：") : 40, 48)).trim(),
          decision: m[2].trim(),
          decider: "记录",
          evidence: "",
        });
      }
    }
  }
  return rows.slice(-40);
}

function parseHandoffMd(mdText) {
  if (!mdText) return [];
  const bullets = [];
  for (const line of mdText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("- ") || /^\d+\.\s+/.test(trimmed)) {
      bullets.push(trimmed.replace(/^(-|\d+\.)\s+/, ""));
    }
  }
  return bullets.slice(0, 30);
}

function parseSrtTime(tc) {
  const m = String(tc || "").trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

function countHanChars(text) {
  const m = String(text || "").match(/[\u4e00-\u9fff]/g);
  return m ? m.length : 0;
}

function parseSrt(srtText) {
  const items = [];
  if (!srtText) return items;
  const blocks = srtText.replace(/\r\n/g, "\n").trim().split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx < 0) continue;
    const [startRaw, endRaw] = lines[timeIdx].split("-->");
    const start = parseSrtTime(startRaw);
    const end = parseSrtTime(endRaw);
    const text = lines.slice(timeIdx + 1).join(" ").trim();
    items.push({ index: items.length + 1, start, end, durationSec: Math.max(0, +(end - start).toFixed(3)), text });
  }
  return items;
}

function buildTtsCompliance(projectDir, slug, skill) {
  const isCooking = skill === "cooking-process-video";
  const hanMax = isCooking ? 12.0 : Infinity;
  const maxChars = isCooking ? 28 : 16;
  const minSeconds = 0.9;

  const manifest = safeReadJson(path.join(projectDir, "tts", "manifest.json"));
  const segments = [];

  if (manifest && Array.isArray(manifest.segments) && manifest.segments.length > 0) {
    let idx = 1;
    for (const seg of manifest.segments) {
      const audioRel = seg.audio ? `tts/${seg.audio.replace(/^tts\//, "")}` : null;
      const audioUrl = audioRel && fs.existsSync(path.join(projectDir, audioRel)) ? mediaUrl(slug, audioRel) : null;
      if (Array.isArray(seg.subtitles) && seg.subtitles.length > 0) {
        for (const sub of seg.subtitles) {
          const text = String(sub.text || "").trim();
          const charCount = countHanChars(text) || text.replace(/[，。；：！？、“”‘’,.!?;:\s]/g, "").length;
          const durationSec = Number(sub.duration ?? (sub.end - sub.start) ?? 0);
          const hanPerSec = durationSec > 0 ? +(charCount / durationSec).toFixed(2) : 0;
          const violations = [];
          if (!isCooking && charCount > maxChars) violations.push(`超${maxChars}字(${charCount})`);
          if (durationSec > 0 && durationSec < minSeconds) violations.push(`停留过短(${durationSec.toFixed(2)}s<${minSeconds}s)`);
          if (isCooking && hanPerSec > hanMax) violations.push(`读速超标(${hanPerSec}>${hanMax}字/秒)`);
          segments.push({ index: idx++, text, charCount, durationSec: +durationSec.toFixed(3), hanPerSec, audioUrl, violations });
        }
      } else {
        const text = String(seg.text || "").trim();
        const charCount = countHanChars(text) || text.length;
        const durationSec = Number(seg.duration ?? (seg.end - seg.start) ?? 0);
        const hanPerSec = durationSec > 0 ? +(charCount / durationSec).toFixed(2) : 0;
        const violations = [];
        if (durationSec > 0 && durationSec < minSeconds) violations.push(`停留过短(${durationSec.toFixed(2)}s<${minSeconds}s)`);
        if (isCooking && hanPerSec > hanMax) violations.push(`读速超标(${hanPerSec}>${hanMax}字/秒)`);
        segments.push({ index: idx++, text, charCount, durationSec: +durationSec.toFixed(3), hanPerSec, audioUrl, violations });
      }
    }
  } else {
    // 回退解析 tts/narration.srt 或根目录任意 .srt
    let srtPath = path.join(projectDir, "tts", "narration.srt");
    if (!fs.existsSync(srtPath)) {
      const topSrt = safeReaddir(projectDir).find((e) => e.isFile() && e.name.endsWith(".srt"));
      if (topSrt) srtPath = path.join(projectDir, topSrt.name);
    }
    const items = parseSrt(safeReadText(srtPath));
    for (const it of items) {
      const charCount = countHanChars(it.text) || it.text.replace(/[，。；：！？、“”‘’,.!?;:\s]/g, "").length;
      const hanPerSec = it.durationSec > 0 ? +(charCount / it.durationSec).toFixed(2) : 0;
      const violations = [];
      if (!isCooking && charCount > maxChars) violations.push(`超${maxChars}字(${charCount})`);
      if (it.durationSec > 0 && it.durationSec < minSeconds) violations.push(`停留过短(${it.durationSec.toFixed(2)}s<${minSeconds}s)`);
      if (isCooking && hanPerSec > hanMax) violations.push(`读速超标(${hanPerSec}>${hanMax}字/秒)`);
      segments.push({ index: it.index, text: it.text, charCount, durationSec: it.durationSec, hanPerSec, audioUrl: null, violations });
    }
  }

  return {
    segments,
    violationCount: segments.filter((s) => s.violations.length > 0).length,
  };
}

function aspectFrom(value) {
  if (/16[x×:_-]9|1920[x×]1080|横[屏版幅]|landscape/i.test(value)) return "16x9";
  if (/9[x×:_-]16|1080[x×]1920|竖[屏版幅]|portrait|shorts/i.test(value)) return "9x16";
  return null;
}

function canvasAspect(canvas) {
  if (canvas?.width && canvas.height) return canvas.width > canvas.height ? "16x9" : "9x16";
  return null;
}

function secondsFrom(data, defaultFps) {
  if (!data) return null;
  const rate = data.fps || data.avg_frame_rate || data.r_frame_rate || data.canvas?.fps || defaultFps;
  const [numerator, denominator = 1] = String(rate).split("/").map(Number);
  const frames = Number(data.nb_frames ?? data.total_frames);
  if (frames > 0 && numerator > 0 && denominator > 0) return frames * denominator / numerator;
  const seconds = Number(data.durationSec ?? data.duration_sec ?? data.duration);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function normalizeManifestRel(raw, prefix = "") {
  const val = typeof raw === "string" ? raw : (raw && typeof raw.path === "string" ? raw.path : "");
  if (!val) return null;
  let clean = path.posix.normalize(val.replace(/\\/g, "/").trim());
  if (!clean || clean === "." || clean.startsWith("..") || path.isAbsolute(clean)) return null;
  if (prefix && !clean.startsWith(`${prefix}/`)) {
    clean = path.posix.join(prefix, clean);
  }
  return clean;
}

function toFiniteFrame(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function normalizeShotEntry(s, fallbackChunkId = null, fallbackAspect = null) {
  if (!s || typeof s !== "object") return null;
  const shotId = s.shotId || s.shot_id || s.id || null;
  const frameStart = toFiniteFrame(s.frameStart ?? s.frame_start ?? s.startFrame ?? s.start_frame ?? s.start);
  const frameEnd = toFiniteFrame(s.frameEnd ?? s.frame_end ?? s.endFrame ?? s.end_frame ?? s.end);
  if (!shotId || frameStart === null || frameEnd === null || frameEnd <= frameStart) return null;
  return {
    shotId: String(shotId),
    chunkId: s.chunkId || s.chunk_id || fallbackChunkId || null,
    aspect: aspectFrom(s.aspect) || fallbackAspect || null,
    frameStart,
    frameEnd,
  };
}

function extractTimelineMetadata(projectDir, slug, renderManifest, viewManifests, fallbackAspect) {
  const chunkRanges = [];
  const shots = [];
  const seenChunkKeys = new Set();
  const seenShotKeys = new Set();

  function ingestManifest(manifest, prefix = "", aspectHint = null) {
    if (!manifest || typeof manifest !== "object") return;
    const mAspect = aspectHint || aspectFrom(manifest.profile) || canvasAspect(manifest.canvas) || fallbackAspect || "9x16";
    const mFps = Number(manifest.canvas?.fps || manifest.fps) || null;
    if (Array.isArray(manifest.chunks)) {
      for (const c of manifest.chunks) {
        if (!c || typeof c !== "object") continue;
        const id = c.id ? String(c.id) : null;
        const frameStart = toFiniteFrame(c.frameStart ?? c.frame_start ?? c.startFrame ?? c.start_frame ?? c.start);
        const frameEnd = toFiniteFrame(c.frameEnd ?? c.frame_end ?? c.endFrame ?? c.end_frame ?? c.end);
        const previewRelPath = normalizeManifestRel(c.preview, prefix);
        const outputRelPath = normalizeManifestRel(c.output, prefix);
        const preview9x16RelPath = normalizeManifestRel(c.preview9x16 || c.preview_9x16, prefix);
        const preview16x9RelPath = normalizeManifestRel(c.preview16x9 || c.preview_16x9, prefix);
        const cAspect = aspectFrom(c.aspect) || mAspect;
        const dedupeKey = `${cAspect}:${id || ""}:${previewRelPath || ""}:${frameStart ?? ""}`;
        if (!seenChunkKeys.has(dedupeKey)) {
          seenChunkKeys.add(dedupeKey);
          const chunkShots = [];
          if (Array.isArray(c.shots)) {
            for (const rs of c.shots) {
              const norm = normalizeShotEntry(rs, id, cAspect);
              if (!norm) continue;
              chunkShots.push(norm);
              const sk = `${cAspect}:${norm.shotId}:${norm.frameStart}`;
              if (!seenShotKeys.has(sk)) {
                seenShotKeys.add(sk);
                shots.push(norm);
              }
            }
          }
          chunkRanges.push({
            id,
            aspect: cAspect,
            fps: mFps,
            frameStart,
            frameEnd,
            previewRelPath,
            outputRelPath,
            preview9x16RelPath,
            preview16x9RelPath,
            previewUrl: previewRelPath ? mediaUrl(slug, previewRelPath) : null,
            shots: chunkShots,
          });
        }
      }
    }
    if (Array.isArray(manifest.shots)) {
      for (const rs of manifest.shots) {
        const norm = normalizeShotEntry(rs, null, mAspect);
        if (!norm) continue;
        const sk = `${mAspect}:${norm.shotId}:${norm.frameStart}`;
        if (!seenShotKeys.has(sk)) {
          seenShotKeys.add(sk);
          shots.push(norm);
        }
      }
    }
  }

  ingestManifest(renderManifest, "", fallbackAspect);
  for (const aspect of ["9x16", "16x9"]) {
    if (viewManifests?.[aspect]) ingestManifest(viewManifests[aspect], aspect, aspect);
  }
  const timelineJson = safeReadJson(path.join(projectDir, "timeline.json"));
  if (Array.isArray(timelineJson?.shots)) {
    for (const rs of timelineJson.shots) {
      const norm = normalizeShotEntry(rs, null, fallbackAspect);
      if (!norm) continue;
      const sk = `${norm.aspect || fallbackAspect}:${norm.shotId}:${norm.frameStart}`;
      if (!seenShotKeys.has(sk)) {
        seenShotKeys.add(sk);
        shots.push(norm);
      }
    }
  }

  return { chunkRanges, shots };
}

function collectVideos(projectDir, slug, renderManifest, track, fallback, viewManifests = {}) {
  const videos = [];
  const seen = new Set();
  const qcByDir = new Map();
  function pushVideo(rel, meta = {}, manifest = renderManifest) {
    if (typeof rel !== "string" || !/\.(mp4|mov|webm)$/i.test(rel)) return;
    const relPath = path.posix.normalize(rel.replace(/\\/g, "/"));
    if (seen.has(relPath) || relPath.startsWith(".") || path.isAbsolute(relPath)) return;
    const full = path.join(projectDir, relPath);
    const st = safeStat(full);
    if (!st?.isFile() || !realpathSafe(full).startsWith(realpathSafe(projectDir) + path.sep)) return;
    seen.add(relPath);
    const name = path.basename(relPath);
    const aspect = aspectFrom(meta.aspect || meta.profile) || canvasAspect(meta.canvas || meta) ||
      aspectFrom(relPath) || aspectFrom(manifest?.profile) || canvasAspect(manifest?.canvas) || fallback;
    const hint = [meta.role, meta.kind, meta.track, relPath].filter(Boolean).join("/");
    const videoTrack = track === "archival" || /老照片|(?:^|\/)archival(?:[-_/]|$)/i.test(hint) ? "archival" : "main";
    const watermarked = meta.watermarked ?? meta.watermark ??
      (!/无水印|去水印|no[-_ ]?(?:watermark|wm)|clean/i.test(hint) && /水印|watermark|(?:^|[-_.])wm(?:[-_.]|$)/i.test(hint));
    const chunk = name.match(/^chunk[-_](\d+)(?:[-_]video)?\./i);
    const role = chunk || /(?:^|\/)chunks\//.test(relPath) ? "chunk_preview"
      : /preview|预演|预览|animatic/i.test(hint) ? "preview" : watermarked ? "watermark" : "master";
    const dir = path.dirname(full);
    const final = role === "master" || role === "watermark";
    if (final && !qcByDir.has(dir)) qcByDir.set(dir, safeReadJson(path.join(dir, "qc.json")));
    const qc = final && qcByDir.get(dir);
    const stream = watermarked ? qc?.watermark_video : qc?.main_video;
    const archival = videoTrack === "archival";
    // 正片目录里的短片仅使用自身机检与装配计划，不能继承正片时间轴。
    const ownManifest = archival && track !== "archival" ? null : viewManifests[aspect] || manifest;
    const fps = ownManifest?.canvas?.fps || ownManifest?.fps || 30;
    let durationSec = secondsFrom(stream, qc?.fps || fps) ?? secondsFrom(qc, fps);
    if (final && !durationSec) durationSec = secondsFrom(watermarked ? qc?.main_video : qc?.watermark_video, qc?.fps || fps);
    if (chunk && /^cooking/.test(ownManifest?.profile)) {
      const segment = ownManifest.chunks?.[Number(chunk[1])];
      if (segment) durationSec = secondsFrom({ total_frames: segment.end - segment.start }, fps);
    }
    if (archival && final && !durationSec) {
      for (const folder of [dir, path.dirname(dir)]) {
        if (!realpathSafe(folder).startsWith(realpathSafe(projectDir) + path.sep)) break;
        const inputs = safeReadJson(path.join(folder, "inputs.json"));
        durationSec = secondsFrom(inputs?.plan || inputs, fps);
        if (durationSec) break;
      }
    }
    durationSec ??= secondsFrom(meta, fps) ?? (final ? secondsFrom(ownManifest, fps) : null);
    videos.push({
      name, relPath, role, track: videoTrack, aspect, durationSec,
      overLimit: videoTrack === "archival" && durationSec > 60,
      url: mediaUrl(slug, relPath), sizeBytes: st.size, mtime: st.mtime.toISOString(),
      sha256: meta.sha256 || null, state: meta.state || "generated",
    });
  }

  function fromManifest(manifest, prefix = "") {
    if (!Array.isArray(manifest?.deliverables)) return;
    for (const d of manifest.deliverables) {
      if (typeof d?.path === "string") pushVideo(prefix + d.path, d, manifest);
    }
  }
  function scanDir(dir, depth = 0) {
    for (const e of safeReaddir(path.join(projectDir, dir))) {
      if (e.name.startsWith(".")) continue;
      const rel = path.join(dir, e.name);
      if (e.isFile()) pushVideo(rel);
      else if (depth && e.isDirectory() && !["chunks", "test"].includes(e.name)) scanDir(rel, depth - 1);
    }
  }
  fromManifest(renderManifest);
  for (const aspect of ["9x16", "16x9"]) {
    const alt = safeReadJson(path.join(projectDir, `render-manifest-${aspect}.json`));
    if (alt) fromManifest({ profile: aspect, ...alt });
    for (const prefix of [aspect, `profiles/${aspect}`]) {
      if (!fs.existsSync(path.join(projectDir, prefix))) continue;
      fromManifest(viewManifests[prefix] || safeReadJson(path.join(projectDir, prefix, "render-manifest.json")), prefix + "/");
      scanDir(prefix);
      scanDir(prefix + "/output", 1);
    }
  }
  scanDir("");
  scanDir("output", 3);
  scanDir("render/chunks");
  return videos;
}

function videoSummary(videos, aspects, archival = false) {
  const finals = videos.filter((v) => ["master", "watermark"].includes(v.role));
  const versions = aspects.map((aspect) => {
    const matches = finals.filter((v) => v.aspect === aspect);
    return {
      aspect,
      master: matches.some((v) => v.role === "master"),
      watermark: matches.some((v) => v.role === "watermark"),
      overLimit: matches.some((v) => v.overLimit),
    };
  });
  const complete = versions.every((v) => archival ? v.master || v.watermark : v.master && v.watermark);
  const status = versions.some((v) => v.overLimit) ? "blocked"
    : complete || (aspects.length === 1 && finals.length > 0) ? "ready" : finals.length ? "running" : "pending";
  return { versions, status };
}

function collectArchivalPhotos(projectDir, slug) {
  const photos = [];
  const manifest = safeReadJson(path.join(projectDir, "assets", "manifest.json"));
  const seen = new Set();

  if (manifest && Array.isArray(manifest.assets || manifest.photos || manifest.items)) {
    const list = manifest.assets || manifest.photos || manifest.items;
    for (const item of list) {
      const p = item.path || item.file;
      if (!p || !/\.(jpg|jpeg|png|webp)$/i.test(p)) continue;
      const cleanRel = p.startsWith("assets/") ? p : `assets/${p}`;
      if (!fs.existsSync(path.join(projectDir, cleanRel)) || seen.has(cleanRel)) continue;
      seen.add(cleanRel);
      photos.push({
        name: path.basename(cleanRel),
        relPath: cleanRel,
        url: mediaUrl(slug, cleanRel),
        photoId: item.photo_id || item.id || null,
        date: item.date || item.verified_time || null,
        license: item.license || item.license_evidence || null,
        caption: item.caption || item.title || path.basename(cleanRel),
      });
    }
  }

  if (photos.length === 0) {
    const assetsDir = path.join(projectDir, "assets");
    for (const e of safeReaddir(assetsDir)) {
      if (e.isFile() && /\.(jpg|jpeg|png|webp)$/i.test(e.name) && !e.name.startsWith(".")) {
        const cleanRel = `assets/${e.name}`;
        if (seen.has(cleanRel)) continue;
        seen.add(cleanRel);
        photos.push({
          name: e.name,
          relPath: cleanRel,
          url: mediaUrl(slug, cleanRel),
          photoId: null,
          date: null,
          license: null,
          caption: e.name,
        });
      }
    }
  }
  return photos.slice(0, 60);
}

// 白名单提取回执状态，草稿编号、原文和账户信息不进入快照。
function receiptStatus(data, expectedType) {
  if (!data) return "pending";
  const status = String(data.status || data.state || "").toLowerCase();
  const type = data.article_type || data.type;
  if (expectedType && type && type !== expectedType) return "receipt_present";
  if (data.pending || data.verified === false) return "pending";
  if (data.ok === false || data.success === false || Number(data.errcode) > 0 || /failed|error|blocked|失败/.test(status)) return "failed";
  if (/^(pending|planned|uploading|ready|published|cancelled|deleted)$/.test(status)) return "pending";
  if (expectedType === "newspic" && data.drafts && typeof data.drafts === "object" && !Array.isArray(data.drafts) &&
      Object.values(data.drafts).some((id) => typeof id === "string" && id.trim())) return "draft_saved";
  if (data.draft_id || data.media_id || data.draftId || data.mediaId || data.saved === true || data.ok === true || data.success === true ||
      /^(ok|success|saved|draft_saved|draft|saved_draft|已存草稿|已保存)$/.test(status)) return "draft_saved";
  return "receipt_present";
}

function decisionStatus(line) {
  if (/失败|failed|blocked|阻断/i.test(line)) return "failed";
  if (/未保存|未存|待存|尚未|取消|计划|待上传|pending|待保存|待核验|未回读/i.test(line)) return "pending";
  return /draft.saved|saved.draft|已存|已保存|已回读|草稿.{0,6}(成功|保存|已建)|存为草稿|草稿箱已/i.test(line) ? "draft_saved" : "pending";
}

function collectYoutube(dirs, decisionLines, scenic, enabled) {
  const rows = [
    { id: "main-16x9", label: "正片 16:9" },
    ...(scenic ? [{ id: "archival-16x9", label: "老照片 16:9" }, { id: "archival-9x16", label: "老照片 Shorts 9:16" }] : []),
  ].map((row) => ({ ...row, status: enabled ? "pending" : "disabled", zh: false, en: false }));
  for (const [i, dir] of dirs.entries()) {
    const findRow = (hint) => {
      const explicit = rows.find((row) => hint.includes(row.id));
      if (explicit) return explicit;
      const archival = i > 0 || /archiv|老照片|shorts/i.test(hint);
      const aspect = /shorts/i.test(hint) ? "9x16" : aspectFrom(hint) || "16x9";
      return rows.find((row) => row.id === `${archival ? "archival" : "main"}-${aspect}`);
    };
    for (const line of decisionLines[i]) {
      if (!/youtube|油管/i.test(line) || !/草稿|draft|已回读/i.test(line)) continue;
      const row = findRow(line);
      if (!row || /无水印|未加水印/.test(line)) continue;
      const decision = decisionStatus(line);
      if (row.status !== "draft_saved" || decision !== "pending") row.status = decision;
      const both = /中英双语|双语元数据|bilingual|zh.{0,3}en/i.test(line) && !/待补|缺失|未完成|待译/.test(line);
      row.zh ||= both || /中文已|中文完成|zh[=: ]+ok/i.test(line);
      row.en ||= both || /英文已|英文完成|en[=: ]+ok/i.test(line);
    }
    const file = safeReadJson(path.join(dir, "youtube-drafts.json"));
    const entries = file?.drafts || file?.items || file?.videos || file || {};
    for (const [key, d] of Object.entries(entries)) {
      if (!d || typeof d !== "object") continue;
      const hint = [key, d.id, d.kind, d.type, d.track, d.variant, d.slot, d.target, d.aspect, d.aspect_ratio, d.path, d.video].join(" ");
      if (d.watermarked === false || d.watermark === false || /无水印|no[-_]?watermark/i.test(hint)) continue;
      const row = rows.find((r) => r.id === d.id) || findRow(hint);
      if (!row) continue;
      const metadata = d.metadata || d.localizations || d;
      const bilingual = d.bilingual ?? d.bilingual_metadata ?? metadata.bilingual;
      const ready = (v) => v === true || /^(ok|ready|saved|complete|done|verified|applied)$/i.test(v?.status || v) ||
        Boolean(v?.title && v?.description);
      const fields = [d.title, d.description];
      const hasLanguage = (pattern) => fields.every((v) => typeof v === "string" && pattern.test(v));
      const zh = hasLanguage(/[一-鿿]/);
      const en = hasLanguage(/[A-Za-z]{2,}/);
      const status = receiptStatus(d.receipt && typeof d.receipt === "object" ? d.receipt : d);
      if (status === "draft_saved" || status === "failed") row.status = status;
      else if (!["draft_saved", "failed"].includes(row.status)) row.status = zh && en ? "ready" : status;
      row.zh ||= zh || ready(bilingual) || ready(metadata.zh || metadata["zh-CN"] || metadata.zh_CN || d.zh || d.zhReady || d.zh_metadata) || Boolean(d.title_zh && d.description_zh);
      row.en ||= en || ready(bilingual) || ready(metadata.en || d.en || d.enReady || d.en_metadata) || Boolean(d.title_en && d.description_en);
    }
  }
  return rows;
}

function collectPost(projectDir, slug, folders, enabled, type, decision = "") {
  const folder = folders.find((p) => safeStat(path.join(projectDir, p))?.isDirectory()) || folders[0];
  const root = path.join(projectDir, folder);
  const version = safeReaddir(root).filter((e) => e.isDirectory() && /^v\d+/i.test(e.name))
    .map((e) => e.name).sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
  const base = version ? path.join(folder, version) : folder;
  const files = [];
  function collect(rel, depth) {
    for (const entry of safeReaddir(path.join(projectDir, rel)).sort((a, b) => a.name.localeCompare(b.name, "zh", { numeric: true }))) {
      if (entry.name.startsWith(".")) continue;
      const relPath = path.join(rel, entry.name);
      if (depth && entry.isDirectory() && !(folder === "小红书图文" && /老照片|archival/.test(entry.name))) collect(relPath, depth - 1);
      if (entry.isFile()) files.push({ name: entry.name, relPath, url: mediaUrl(slug, relPath) });
    }
  }
  collect(base, 1);
  const rootFiles = version ? safeReaddir(root).filter((e) => e.isFile())
    .map((e) => ({ name: e.name, relPath: path.join(folder, e.name) })) : [];
  const receipt = [...files, ...rootFiles].find((e) => /(?:回执|receipt|drafts?)\.json$/i.test(e.name));
  const draftStatus = receipt ? receiptStatus(safeReadJson(path.join(projectDir, receipt.relPath)) || {}, type) : decisionStatus(decision);
  const images = files.filter((e) => /\.(png|jpe?g|webp)$/i.test(e.name))
    .map((e) => ({ ...e, aspect: type === "newspic" ? "9x16" : "3x4" }));
  const html = files.find((e) => e.name === "article.html") || files.find((e) => /\.html$/i.test(e.name)) || null;
  const post = { enabled: Boolean(enabled || files.length || receipt || decision), images, html, draftStatus, type };
  if (type !== "newspic") {
    const list = safeReadJson(path.join(projectDir, base, type === "news" ? "manifest.json" : "post.json"));
    const entries = type === "news" ? list?.images : list?.cards;
    if (typeof list?.title === "string") post.title = list.title;
    if (Array.isArray(entries)) {
      const byPath = new Map(images.map((img) => [img.relPath, img]));
      post.images = entries.flatMap((entry) => {
        const img = byPath.get(`${base}/${type === "news" ? entry?.src : entry?.file}`);
        return img ? [{ ...img, caption: entry.caption || entry.heading || img.name }] : [];
      });
    }
  } else {
    const list = safeReadJson(path.join(projectDir, base, "清单.json"));
    if (typeof list?.title === "string") post.title = list.title;
    if (Array.isArray(list?.photos)) {
      const ordered = list.photos.flatMap((photo) => {
        const media = images.find((image) => image.relPath === `${base}/${photo?.file}`);
        return media ? [{ ...media, caption: photo.caption || media.name }] : [];
      });
      if (ordered.length) post.images = ordered;
      post.lines = list.photos.map((photo) => photo?.caption).filter(Boolean);
    }
  }
  return post;
}

function collectWechatCopy(post, publishMarkdown) {
  // 从发布稿提取 <!-- scenic-history-video:wechat:start --> ... end
  const wechatBlock = publishMarkdown.match(/<!--\s*scenic-history-video:wechat:start\s*-->([\s\S]*?)<!--\s*scenic-history-video:wechat:end\s*-->/);
  if (wechatBlock) {
    const codeMatch = wechatBlock[1].match(/```(?:text)?\r?\n([\s\S]*?)```/);
    if (codeMatch) {
      post.pureCopyText = codeMatch[1].trim();
      post.lines = post.pureCopyText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    }
  }
  post.lines ||= [];
  post.pureCopyText ||= post.lines.join("\n");
}

function collectCoversAndCopy(projectDir, slug, publishMarkdown) {
  const covers = [];
  const rawCovers = [];
  function scanCovers(folder, depth) {
    for (const e of safeReaddir(path.join(projectDir, folder))) {
      if (e.name.startsWith(".")) continue;
      const rel = path.join(folder, e.name);
      if (depth && e.isDirectory()) scanCovers(rel, depth - 1);
      if (!e.isFile() || !/\.(png|jpg|jpeg|webp)$/i.test(e.name) || /(?:thumb|240px|300px|4x3)/i.test(e.name)) continue;
      const item = { name: e.name, relPath: rel, aspect: aspectFrom(rel) || (/youtube/i.test(rel) ? "16x9" : "3x4"), url: mediaUrl(slug, rel) };
      if (/-raw\./i.test(e.name)) rawCovers.push(item);
      else covers.push(item);
    }
  }
  scanCovers("cover-image", 3);

  // 解析三层标题（简单稳健正则）
  let coverTitle = null;
  let channelsTitle = null;
  let xhsTitle = null;
  const coverM = publishMarkdown.match(/封面主标[　\s]+(.+)/);
  if (coverM) coverTitle = coverM[1].trim();
  const chM = publishMarkdown.match(/###\s*视频号\s*[·・]\s*(.+)/);
  if (chM) channelsTitle = chM[1].trim();
  const xhsM = publishMarkdown.match(/###\s*小红书\s*[·・]\s*(.+)/);
  if (xhsM) xhsTitle = xhsM[1].trim();

  return {
    titles: { cover: coverTitle, channels: channelsTitle, xhs: xhsTitle },
    covers,
    rawCovers,
    publishMarkdown: publishMarkdown || "",
    drafts: { channels: channelsTitle ? "ready" : "pending", xhs: xhsTitle ? "ready" : "pending" },
  };
}

export const COLLECTIONS = {
  "artifact-collection": ["器物拆解博物架", "artifact-teardown-video"],
  "scenic-collection": ["古今城迹时空图集", "scenic-history-video"],
  "cooking-collection": ["风味食材与炊具图鉴", "cooking-process-video"],
};

function indexMinitools(root, tools) {
  for (const e of safeReaddir(root.path)) {
    if (!e.isDirectory() || e.name.startsWith(".") || IGNORE_DIR_NAMES.has(e.name)) continue;
    const dir = path.join(root.path, e.name);
    if (!Object.hasOwn(COLLECTIONS, e.name)) {
      if (!tools.has(e.name)) tools.set(e.name, { dir, external: root.external });
      continue;
    }
    const data = safeReadJson(path.join(dir, "collection.json"));
    const exhibits = path.join(dir, "exhibits");
    if (!data || !realpathSafe(exhibits).startsWith(realpathSafe(dir) + path.sep)) continue;
    const [title, skill] = COLLECTIONS[e.name];
    const pinned = data.pinnedSlug ?? data.pinned_slug ?? data.featuredSlug ?? data.featured_slug ?? data.currentSlug ?? data.current_slug ?? data.homeSlug ?? data.home_slug ?? data.pinned ?? data.featured;
    for (const item of safeReaddir(exhibits)) {
      if (!item.isDirectory() || item.name.startsWith(".")) continue;
      const entry = Array.isArray(data.exhibits) ? data.exhibits.find((v) => (v?.slug || v) === item.name) : data.exhibits?.[item.name];
      const isPinned = pinned != null ? (pinned.slug || pinned) === item.name : Boolean(entry?.pinned || entry?.featured);
      const collection = { id: e.name, title, isPinned, slug: item.name };
      tools.set(item.name, { dir, skill, collection, appId: data.appId, external: root.external });
    }
  }
}

function inspectMinitool(tool, slug) {
  const minitoolDir = tool?.dir;
  if (!minitoolDir || !fs.existsSync(minitoolDir)) {
    return {
      exists: false,
      sandboxUrl: null,
      zipSizeBytes: null,
      auditPassed: null,
      appId: null,
      qrUrl: null,
      hasDesignMd: false,
      status: "disabled",
    };
  }
  const distIndex = path.join(minitoolDir, "dist", "index.html");
  const rootIndex = path.join(minitoolDir, "index.html");
  const collection = tool.collection;
  const exhibitRel = `exhibits/${slug}/index.html`;
  const sandboxRoot = fs.existsSync(distIndex) || (collection && fs.existsSync(path.join(minitoolDir, "dist", exhibitRel))) ? "dist" : "";
  const exhibitIndex = collection && fs.existsSync(path.join(minitoolDir, sandboxRoot, exhibitRel));
  const hasSandbox = exhibitIndex || fs.existsSync(distIndex) || fs.existsSync(rootIndex);
  const suffix = exhibitIndex ? `exhibits/${encodeURIComponent(slug)}/index.html` : collection ? `?exhibit=${encodeURIComponent(slug)}` : "";
  const hasDesignMd = fs.existsSync(path.join(minitoolDir, "DESIGN.md"));
  const zip = ["", "dist", "release"].flatMap((folder) => safeReaddir(path.join(minitoolDir, folder))
    .filter((e) => e.isFile() && /\.zip$/i.test(e.name))
    .map((e) => safeStat(path.join(minitoolDir, folder, e.name))))
    .filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  const zipSizeBytes = zip?.size ?? null;
  const zipLimitBytes = 10 * 1024 * 1024;
  const auditJson = safeReadJson(path.join(minitoolDir, "audit-report.json"));
  const auditPassed = auditJson ? auditJson.ok !== false && (auditJson.errors?.length || 0) === 0 : null;
  const redappJson = safeReadJson(path.join(minitoolDir, "redapp.json")) || safeReadJson(path.join(minitoolDir, "app.json"));
  return {
    exists: true,
    sandboxUrl: hasSandbox ? `/sandbox/${encodeURIComponent(slug)}/${suffix}` : null,
    collection: collection || null,
    sandboxRoot,
    zipLimitBytes,
    zipUsagePct: zip ? +(100 * zip.size / zipLimitBytes).toFixed(1) : null,
    zipSizeBytes,
    auditPassed,
    appId: tool.appId || redappJson?.appId || redappJson?.id || null,
    qrUrl: null,
    hasDesignMd,
    status: hasSandbox ? (zipSizeBytes ? "built" : "preview") : "scaffolded",
  };
}

function parseReviewScopes(projectDir) {
  const reviewsDir = path.join(projectDir, "reviews");
  const scopes = {};
  if (!fs.existsSync(reviewsDir)) return scopes;
  for (const e of safeReaddir(reviewsDir)) {
    if (!e.isFile() || !e.name.endsWith(".json")) continue;
    const fullPath = path.join(reviewsDir, e.name);
    const data = safeReadJson(fullPath);
    if (!data) continue;
    const st = safeStat(fullPath);
    const scope = data.scope || e.name.replace(/-(user|independent)\.json$/, "");
    const role = data.role || (e.name.includes("-user.") ? "user" : e.name.includes("-independent.") ? "independent" : "other");
    if (!scopes[scope]) scopes[scope] = {};
    scopes[scope][role] = { ...data, file: `reviews/${e.name}`, mtimeMs: st?.mtimeMs || 0 };
  }
  return scopes;
}

// 与 scripts/wb_sign.py key([slug, signScope, inputsJson]) 对齐的无显式签名门禁兜底摘要
function computeFallbackGateSignature(slug, signScope, pg) {
  const sortedInputs = {
    gateId: pg.gateId || pg.scope,
    kind: pg.kind || "general_confirm",
    scope: pg.scope,
    title: pg.title || "",
  };
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([slug, signScope, sortedInputs]), "utf8")
    .digest("hex");
}

function isPendingGateApprovedOnDisk({ pg, reviewScopes, wbState, slug }) {
  const normalizedScope = normalizeSignScope(pg.scope);
  const candidates = [reviewScopes[pg.scope]?.user, reviewScopes[normalizedScope]?.user].filter(Boolean);
  if (candidates.length === 0) return false;

  const pgSig = String(pg.signature || "").trim();
  if (pgSig) {
    return candidates.some((rev) => rev.decision === "APPROVED" && rev.signature === pgSig);
  }

  const fallbackSig = computeFallbackGateSignature(slug, normalizedScope, pg);
  const parsedUpdated = wbState?.updatedAt ? Date.parse(wbState.updatedAt) : NaN;
  const stateMs = Number.isFinite(parsedUpdated) ? parsedUpdated : 0;

  return candidates.some((rev) => {
    if (rev.decision !== "APPROVED") return false;
    if (rev.signature && rev.signature === fallbackSig) return true;
    // 若 state.json 在旧回执落盘之后又写入了新门禁，则旧无签名回执已过期
    if (stateMs > 0 && rev.mtimeMs > 0 && stateMs > rev.mtimeMs + 1000) return false;
    return true;
  });
}

function mergeNonNull(base = {}, override = {}) {
  const out = { ...base };
  for (const [k, v] of Object.entries(override || {})) {
    if (v !== null && v !== undefined) out[k] = v;
  }
  return out;
}

function buildDesignTokens(tplKey, templates, rawTokens = null) {
  const fallback = FALLBACK_TOKENS[tplKey] || FALLBACK_TOKENS.scenic;
  const tpl = templates?.[tplKey] || {};
  return {
    ...fallback,
    ...tpl,
    ...(rawTokens || {}),
    canvas: mergeNonNull(mergeNonNull(fallback.canvas, tpl.canvas), rawTokens?.canvas),
    safe: mergeNonNull(mergeNonNull(fallback.safe, tpl.safe), rawTokens?.safe),
    subtitle: mergeNonNull(mergeNonNull(fallback.subtitle, tpl.subtitle), rawTokens?.subtitle),
    colors: mergeNonNull(mergeNonNull(fallback.colors, tpl.colors), rawTokens?.colors),
  };
}

// 将细粒度带版本的门禁 scope 或 tracks.main.stage 稳健归属到主轴/支线工序 ID
export function matchSpineStepId(skill, scopeOrStage) {
  const s = String(scopeOrStage || "").trim().toLowerCase();
  if (!s) return null;

  if (skill === "cooking-process-video") {
    if (/minitool|^step\s*[-_.]?\s*6\s*[-_.]?\s*5|^step65/.test(s)) return "minitool";
    if (/(^|[-_.:/])(gate\s*1|plan|route|budget|phase\s*0|step\s*0|step\s*1)/.test(s)) return "gate1_plan";
    if (/(^|[-_.:/])(gate\s*2|animatic|storyboard|comp|voice|narration|step\s*2)/.test(s)) return "gate2_animatic";
    if (/(^|[-_.:/])(gate\s*3|hero|sample|trial|step\s*3)/.test(s)) return "gate3_hero";
    if (/(^|[-_.:/])(gate\s*4|final|master|cover|title|step\s*4|step\s*5|step\s*6)/.test(s)) return "gate4_final";
    return null;
  }

  if (skill === "artifact-teardown-video") {
    if (/^step\s*[-_.]?\s*6\s*[-_.]?\s*5|^step65|minitool/.test(s)) return "step65_minitool";
    if (/^phase\s*[-_.]?\s*0/.test(s)) return "phase0";
    if (/^step\s*[-_.]?\s*1/.test(s) || /research|dimension|route/.test(s)) return "step1";
    if (/provider/.test(s)) return "phase0";
    if (/^step\s*[-_.]?\s*2/.test(s) || /model[-_]?3d|3d[-_]?model/.test(s)) return "step2_3d";
    if (/^step\s*[-_.]?\s*3/.test(s) || /preview|animatic|keyframe|sample/.test(s)) return "step3_pre";
    if (/^step\s*[-_.]?\s*4/.test(s) || /render|chunk/.test(s)) return "step4_render";
    if (/^step\s*[-_.]?\s*5/.test(s) || /final|master|seam|music/.test(s)) return "step5_master";
    if (/^step\s*[-_.]?\s*6|cover|title/.test(s)) return "step6_cover";
    return null;
  }

  // scenic-history-video 五轨模型（先匹配 5.5 / 6.5 再匹配 5 / 6）
  if (/^step\s*[-_.]?\s*5\s*[-_.]?\s*5|^step55|archival/.test(s)) return "step55_archival";
  if (/^step\s*[-_.]?\s*6\s*[-_.]?\s*5|^step65|minitool/.test(s)) return "step65_minitool";
  if (/wechat[-_]?photo|sticker|newspic/.test(s)) return "wechat_photos";
  if (/^phase\s*[-_.]?\s*0/.test(s)) return "phase0";
  if (/^step\s*[-_.]?\s*1\s*[-_.]?\s*5|^step\s*[-_.]?\s*1|route/.test(s)) return "step1";
  if (/provider/.test(s)) return "phase0";
  if (/^step\s*[-_.]?\s*2|narration|script|voice|tts/.test(s)) return "step2_voice";
  if (/^step\s*[-_.]?\s*3|sample|visual|\b3d\b|3d[-_]|map|g?flow/.test(s)) return "step3_samples";
  if (/^step\s*[-_.]?\s*4|^c\d+|chunk/.test(s)) return "step4_chunks";
  if (/^step\s*[-_.]?\s*5|music|master/.test(s)) return "step5_master";
  if (/^step\s*[-_.]?\s*6|title|cover/.test(s)) return "step6_cover";
  if (/^step\s*[-_.]?\s*7|draft/.test(s)) return "step7_drafts";
  return null;
}

function buildStepsForSkill({ skill, readOnlyLegacy, renderManifest, reviewScopes, archivalExists, minitoolInfo, wechatSticker, hasMasterVideo, ttsCompliance, wbState, pendingGates = [] }) {
  const chunks = Array.isArray(renderManifest?.chunks) ? renderManifest.chunks : [];
  const allChunksApproved = chunks.length > 0 && chunks.every((c) => reviewScopes[c.id]?.user?.decision === "APPROVED");
  const hasVoiceApproved = reviewScopes.voice?.user?.decision === "APPROVED";
  const hasTitleApproved = reviewScopes.title?.user?.decision === "APPROVED";
  const hasCoverApproved = Object.keys(reviewScopes).some((k) => k.startsWith("cover-") && reviewScopes[k]?.user?.decision === "APPROVED");
  const hasSampleApproved = Object.keys(reviewScopes).some(
    (k) => (k.startsWith("samples-") || k.startsWith("visual-")) && reviewScopes[k]?.user?.decision === "APPROVED",
  );
  const pendingScopes = new Set((pendingGates || []).map((g) => g.scope));
  const pendingScope = wbState?.pendingGate?.scope || null;
  const primaryPending = !readOnlyLegacy && Array.isArray(pendingGates) && pendingGates.length > 0 ? pendingGates[0] : null;
  const mainStageRaw = wbState?.tracks?.main?.stage || null;
  const mainStatusRaw = wbState?.tracks?.main?.status || null;

  const enforceGateConsistency = (steps) => {
    const cloned = steps.map((s) => ({
      ...s,
      reviewEvidence: reviewScopes[s.gateScope] || null,
      primaryMedia: null,
      compareMedia: null,
      details: s.id === "step4_chunks" ? { chunks: chunks.map((c) => ({ id: c.id, state: reviewScopes[c.id]?.user?.decision === "APPROVED" ? "approved" : c.state || "planned", signature: c.signature || null })) } : {},
    }));

    // 若没有任何工序精确命中 primaryPending.scope，则按细粒度阶段归属映射到对应工序并对齐 gateScope
    if (primaryPending && !cloned.some((s) => s.gateScope === primaryPending.scope)) {
      const targetId = matchSpineStepId(skill, primaryPending.scope) || matchSpineStepId(skill, mainStageRaw);
      const targetStep = targetId ? cloned.find((s) => s.id === targetId) : null;
      if (targetStep) {
        targetStep.status = "needs_user";
        targetStep.gateScope = primaryPending.scope;
        targetStep.reviewEvidence = reviewScopes[primaryPending.scope] || targetStep.reviewEvidence;
      }
    }

    // 旧片零写入保护，且现代项目步骤的 needs_user 必须与 pendingGates 严格一一对应
    for (const s of cloned) {
      if (readOnlyLegacy && s.status === "needs_user") {
        s.status = hasMasterVideo ? "done" : "pending";
      } else if (!readOnlyLegacy && s.status === "needs_user" && !pendingScopes.has(s.gateScope)) {
        s.status = s.reviewEvidence?.user?.decision === "APPROVED" ? "done" : "running";
      } else if (!readOnlyLegacy && pendingScopes.has(s.gateScope)) {
        s.status = "needs_user";
      }
    }

    // 根据当前活跃主轴工序自动将排在其前面的 pending 主轴工序升级为 done
    if (!readOnlyLegacy) {
      const spine = cloned.filter((s) => s.group !== "branch");
      let activeSpineIdx = spine.findIndex((s) => s.status === "needs_user");
      if (activeSpineIdx < 0 && mainStageRaw) {
        const stageId = matchSpineStepId(skill, mainStageRaw);
        if (stageId) activeSpineIdx = spine.findIndex((s) => s.id === stageId);
      }
      if (activeSpineIdx < 0) {
        activeSpineIdx = spine.findIndex((s) => s.status === "running");
      }
      if (activeSpineIdx >= 0) {
        for (let i = 0; i < activeSpineIdx; i += 1) {
          if (spine[i].status === "pending") spine[i].status = "done";
        }
        const activeStep = spine[activeSpineIdx];
        if (activeStep && activeStep.status === "pending" && !primaryPending && mainStatusRaw === "running") {
          activeStep.status = "running";
        }
      }
    }

    return cloned;
  };

  if (skill === "cooking-process-video") {
    return enforceGateConsistency([
      { id: "gate1_plan", group: "spine", label: "门禁一 · 方案选型与四本账预算", status: readOnlyLegacy && hasMasterVideo ? "done" : "pending", gateScope: "plan", defaultLens: "frame" },
      { id: "gate2_animatic", group: "spine", label: "门禁二 · 0积分 24fps 粗剪与构图", status: readOnlyLegacy && hasMasterVideo ? "done" : "pending", gateScope: "animatic", defaultLens: "ruler" },
      { id: "gate3_hero", group: "spine", label: "门禁三 · 最难单镜试拍四态抽帧", status: readOnlyLegacy && hasMasterVideo ? "done" : "pending", gateScope: "hero", defaultLens: "compare" },
      { id: "gate4_final", group: "spine", label: "门禁四 · 三层校验与 1× 原速终审", status: hasMasterVideo ? "done" : "pending", gateScope: "final", defaultLens: "ruler" },
      { id: "minitool", group: "branch", label: "Step 6.5 · 食材解剖/炊具小工具", status: minitoolInfo.exists ? "done" : "pending", gateScope: "minitool", defaultLens: "sandbox" },
    ]);
  }

  if (skill === "artifact-teardown-video") {
    return enforceGateConsistency([
      { id: "phase0", group: "spine", label: "Phase 0 · 类型与声音路线", status: hasMasterVideo || !readOnlyLegacy ? "done" : "pending", gateScope: "phase0", defaultLens: "frame" },
      { id: "step1", group: "spine", label: "Step 1 · 实拍与尺寸分件考据", status: hasMasterVideo ? "done" : "pending", gateScope: "step1", defaultLens: "frame" },
      { id: "step2_3d", group: "spine", label: "Step 2 · 双轨 3D 建模", status: hasMasterVideo ? "done" : "pending", gateScope: "model-3d", defaultLens: "compare" },
      { id: "step3_pre", group: "spine", label: "Step 3 · 关键帧与连续全片预演", status: hasMasterVideo ? "done" : "pending", gateScope: "preview", defaultLens: "ruler" },
      { id: "step4_render", group: "spine", label: "Step 4 · 远端批渲与断点续跑", status: hasMasterVideo ? "done" : "pending", gateScope: "render", defaultLens: "ruler" },
      { id: "step5_master", group: "spine", label: "Step 5 · 无损总装与接缝终检", status: hasMasterVideo ? "done" : "pending", gateScope: "final", defaultLens: "ruler" },
      { id: "step6_cover", group: "spine", label: "Step 6 · 三层标题与 3:4 封面", status: hasCoverApproved ? "done" : readOnlyLegacy ? (hasMasterVideo ? "done" : "pending") : pendingScopes.has("cover") ? "needs_user" : "pending", gateScope: "cover", defaultLens: "cover" },
      { id: "step65_minitool", group: "branch", label: "Step 6.5 · 3D 拆解互动小工具", status: minitoolInfo.exists ? "done" : "pending", gateScope: "minitool", defaultLens: "sandbox" },
    ]);
  }

  // scenic-history-video 五轨模型
  const coverScope = hasTitleApproved ? "cover-A" : "title";
  return enforceGateConsistency([
    { id: "phase0", group: "spine", label: "Phase 0 · 立项与选声/配色", status: renderManifest || hasMasterVideo ? "done" : "pending", gateScope: "phase0", defaultLens: "frame" },
    { id: "step1", group: "spine", label: "Step 1 · 史实考证与图源快筛", status: renderManifest || hasMasterVideo ? "done" : "pending", gateScope: "step1", defaultLens: "frame" },
    { id: "step2_voice", group: "spine", label: "Step 2 · 口播写稿与 TTS 锁轴", status: hasVoiceApproved ? "done" : ttsCompliance.segments.length > 0 ? (pendingScope === "voice" && !readOnlyLegacy ? "needs_user" : "running") : "pending", gateScope: "voice", defaultLens: "tts" },
    { id: "step3_samples", group: "spine", label: "Step 3 · 地图/净图/3D 与样张拍板", status: hasSampleApproved ? "done" : chunks.length > 0 ? "running" : "pending", gateScope: "samples", defaultLens: "compare" },
    { id: "step4_chunks", group: "spine", label: "Step 4 · C01..Cn 逐章渲染与拍板", status: allChunksApproved ? "done" : chunks.some((c) => c.id === pendingScope) && !readOnlyLegacy ? "needs_user" : chunks.length > 0 ? "running" : "pending", gateScope: chunks.find((c) => reviewScopes[c.id]?.user?.decision !== "APPROVED")?.id || "C01", defaultLens: "ruler" },
    { id: "step5_master", group: "spine", label: "Step 5 · 无损总装与配乐终审", status: hasMasterVideo ? "done" : "pending", gateScope: "music-0", defaultLens: "ruler" },
    { id: "step55_archival", group: "branch", label: "Step 5.5 · 独立老照片短片", status: archivalExists ? "running" : "pending", gateScope: "archival-selection", defaultLens: "compare" },
    { id: "wechat_photos", group: "branch", label: "轨道2 · 公众号老照片贴图", status: wechatSticker.draftStatus === "draft_saved" ? "done" : wechatSticker.images.length > 0 ? "running" : "pending", gateScope: "wechat-photos", defaultLens: "sticker" },
    { id: "step6_cover", group: "spine", label: "Step 6 · 正片标题与 A-H 封面", status: hasCoverApproved ? "done" : !readOnlyLegacy && pendingScopes.has(coverScope) ? "needs_user" : hasTitleApproved ? "running" : "pending", gateScope: coverScope, defaultLens: "cover" },
    { id: "step65_minitool", group: "branch", label: "Step 6.5 · 小红书互动小工具", status: minitoolInfo.exists ? "done" : "pending", gateScope: "minitool", defaultLens: "sandbox" },
    { id: "step7_drafts", group: "branch", label: "Step 7 · 双平台视频草稿", status: "pending", gateScope: "drafts", defaultLens: "cover" },
  ]);
}

const BLOCKED_ARTIFACT_EXT_RE = /\.(md|txt|json|csv|jpg|jpeg|png|webp|mp4|mov|zip)$/i;
const BLOCKED_PRIORITY_KEY_RE = /(offline|index|preview|report|recheck|draft)/i;
const BLOCKED_FORBIDDEN_RE = /(\.env($|\.)|secret|token|credential|id_rsa|private[-_]?key|(?:回执|receipt|drafts?)(?:[-_][^/]*)?\.json$|\.key$|\.pem$)/i;

function collectBlockedArtifacts(mainTrack, projectDir, slug, limit = 8) {
  if (!mainTrack || typeof mainTrack !== "object" || !projectDir) return [];
  const baseReal = realpathSafe(projectDir);
  const priorityCandidates = [];
  const otherCandidates = [];
  const entries = Object.entries(mainTrack).reverse();

  const validateRel = (raw) => {
    if (typeof raw !== "string") return null;
    const rel = raw.trim().replace(/\\/g, "/");
    if (!rel || rel.startsWith("/") || rel.startsWith(".")) return null;
    const parts = rel.split("/");
    if (parts.some((seg) => !seg || seg === "." || seg === ".." || seg.toLowerCase() === ".workbench")) return null;
    if (!BLOCKED_ARTIFACT_EXT_RE.test(rel)) return null;
    if (BLOCKED_FORBIDDEN_RE.test(rel) || parts.some((seg) => BLOCKED_FORBIDDEN_RE.test(seg))) return null;
    const full = path.join(projectDir, rel);
    try {
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
      const real = realpathSafe(full);
      if (!real.startsWith(baseReal + path.sep)) return null;
    } catch {
      return null;
    }
    return rel;
  };

  for (const [key, val] of entries) {
    const rawList = typeof val === "string"
      ? [val]
      : Array.isArray(val)
        ? val.filter((x) => typeof x === "string").reverse()
        : [];
    if (rawList.length === 0) continue;
    const bucket = BLOCKED_PRIORITY_KEY_RE.test(key) ? priorityCandidates : otherCandidates;
    for (const raw of rawList) {
      const safeRel = validateRel(raw);
      if (safeRel) bucket.push(safeRel);
    }
  }

  const picked = [];
  const seen = new Set();
  for (const rel of [...priorityCandidates, ...otherCandidates]) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    picked.push(rel);
    if (picked.length >= limit) break;
  }
  return picked.reverse().map((relPath) => ({ relPath, url: mediaUrl(slug, relPath) }));
}

function buildPendingGates({ wbState, renderManifest, reviewScopes, readOnlyLegacy, hasMasterVideo, slug, projectDir }) {
  const gates = [];
  if (wbState?.pendingGate && wbState.pendingGate.scope) {
    const pg = wbState.pendingGate;
    // 真相源优先：仅当磁盘 reviews/<scope>-user.json 的 APPROVED 回执与当前门禁 signature 一致时才视为已签批，防止同 scope 二次送审被旧版回执隐藏
    const alreadyApproved = isPendingGateApprovedOnDisk({ pg, reviewScopes, wbState, slug });
    if (!alreadyApproved) {
      gates.push({
        gateId: pg.gateId || `gate-${slug}-${pg.scope}`,
        kind: pg.kind || "engine_approval",
        version: pg.version ?? pg.revision ?? null,
        reviewId: pg.reviewId ?? null,
        scope: pg.scope,
        title: pg.title || `${pg.scope} 待拍板`,
        description: pg.description || "请核验当前阶段产物并确认放行或打回返修。",
        canonicalApproveText: pg.canonicalApproveText || canonicalApproveText(pg.scope),
        signature: pg.signature || null,
        autoSynthesized: Boolean(pg.autoSynthesized),
        candidateModels: pg.candidateModels || [],
        routeOptions: pg.routeOptions || pg.options || [],
        qrImageUrl: pg.qrImageUrl || null,
        taskSpaceName: pg.taskSpaceName || null,
        artifacts: Array.isArray(pg.artifacts)
          ? pg.artifacts.map((a) => (typeof a === "string" ? { relPath: a, url: mediaUrl(slug, a) } : a))
          : [],
      });
    }
  } else if (!readOnlyLegacy && !hasMasterVideo && renderManifest && Array.isArray(renderManifest.chunks)) {
    // 若无 wbState.pendingGate 且尚未产出母版成片，存在独立审已过而用户未签的分段时自动 surfacing
    for (const c of renderManifest.chunks) {
      const indOk = reviewScopes[c.id]?.independent?.decision === "APPROVED" || reviewScopes[c.id]?.independent?.decision === "PASS";
      const userOk = reviewScopes[c.id]?.user?.decision === "APPROVED";
      // 打回后尚未重渲产生新签名的分段不再自动浮现为待拍板门禁
      const rej = wbState?.rejectedScopes?.[c.id];
      if (rej && (rej.signature || null) === (c.signature || null)) continue;
      if (indOk && !userOk) {
        gates.push({
          gateId: `gate-${slug}-${c.id}`,
          kind: "engine_approval",
          scope: c.id,
          title: `Step 4 · ${c.id} 预览待拍板`,
          description: `独立审核已通过，等待主人确认 ${c.id} 放行下一章。`,
          canonicalApproveText: canonicalApproveText(c.id),
          signature: c.signature || null,
          candidateModels: [],
          routeOptions: [],
          qrImageUrl: null,
          taskSpaceName: null,
          artifacts: [],
        });
        break;
      }
    }
  }
  // 兼容磁盘已落盘的裸 blocked 状态，避免出现停机但工作台无解封按钮的盲区
  if (
    !readOnlyLegacy &&
    !hasMasterVideo &&
    gates.length === 0 &&
    (wbState?.status === "blocked" || wbState?.tracks?.main?.status === "blocked")
  ) {
    const stageTitle = wbState?.tracks?.main?.stage || wbState?.currentStageLabel || "流程已暂停，等待下一步指示";
    const detailDesc = wbState?.tracks?.main?.detail || "主控在当前节点暂停了自动推进，请填写下一步决定或点击按钮唤醒主控继续。";
    gates.push({
      gateId: `gate-${slug}-blocked-unblock`,
      kind: "blocked_resolution",
      scope: "unblock",
      title: String(stageTitle),
      description: String(detailDesc),
      canonicalApproveText: "继续推进下一步并挂出可执行门禁",
      signature: null,
      autoSynthesized: true,
      candidateModels: [],
      routeOptions: [],
      qrImageUrl: null,
      taskSpaceName: null,
      artifacts: collectBlockedArtifacts(wbState?.tracks?.main, projectDir, slug),
    });
  }
  return gates;
}

function buildProfiles(projectDir, skill, templates, rawTokens, aspects, viewManifests) {
  const profiles = {};
  const cooking = skill === "cooking-process-video";
  for (const aspect of ["9x16", "16x9"]) {
    const wide = aspect === "16x9";
    const dir = path.join(projectDir, "work", wide ? "v3" : "v3_9x16");
    const manifest = viewManifests[aspect] || (cooking && (safeReadJson(path.join(dir, "timeline_manifest.json")) ||
      (wide && safeReadJson(path.join(projectDir, "timeline_manifest.json")))));
    if (!aspects.includes(aspect) && !(cooking && (manifest || fs.existsSync(dir)))) continue;
    const raw = safeReadJson(path.join(projectDir, `design-tokens-${aspect}.json`)) ||
      safeReadJson(path.join(projectDir, aspect, "design-tokens.json")) ||
      safeReadJson(path.join(projectDir, "profiles", aspect, "design-tokens.json")) ||
      (cooking && safeReadJson(path.join(dir, "design-tokens.json")));
    const key = cooking ? "cooking-" + aspect : skill.split("-")[0] + (wide ? "-16x9" : "");
    const base = (canvasAspect(rawTokens?.canvas) || aspectFrom(rawTokens?.profile) || "9x16") === aspect ? rawTokens : null;
    const tokens = buildDesignTokens(key, templates, raw || base);
    const canvas = { width: wide ? 1920 : 1080, height: wide ? 1080 : 1920, fps: tokens.canvas.fps };
    tokens.canvas = canvas;
    profiles[aspect] = { canvas, exists: true, manifest: manifest || null, designTokens: tokens };
  }
  return profiles;
}

function parseTitle(slug, wbState, decisions, publishMarkdown) {
  if (wbState?.title) return wbState.title;
  const wechatTitle = publishMarkdown.match(/###\s*贴图标题\s*\r?\n\s*([^\r\n#]+)/);
  if (wechatTitle) return wechatTitle[1].trim().replace(/^从老照片看/, "");
  const coverTitle = publishMarkdown.match(/封面主标[　\s]+(.+)/);
  if (coverTitle) return coverTitle[1].trim();
  const d = decisions.find((row) => /立项/.test(row.scope) || /立项/.test(row.decision));
  if (d) {
    const m = d.decision.match(/《([^》]+)》/);
    if (m) return m[1];
  }
  return slug;
}

function scanSingleProject({ slug, mainDir, kind, isExternal, archivalDir, tool, templates, db, orcaSessionMap, remoteProbe }) {
  const wbState = safeReadJson(path.join(mainDir, ".workbench", "state.json"));
  const renderManifest = safeReadJson(path.join(mainDir, "render-manifest.json"));
  const scenicJson = safeReadJson(path.join(mainDir, "scenic.json"));
  const teardown = safeReadJson(path.join(mainDir, "teardown.json"));
  const viewManifests = {};
  for (const aspect of ["9x16", "16x9"]) {
    const view = safeReadJson(path.join(mainDir, aspect, "render-manifest.json"));
    if (view) viewManifests[aspect] = view;
  }
  const firstView = Object.values(viewManifests)[0];
  const rawTokens = safeReadJson(path.join(mainDir, "design-tokens.json"));
  const publishMarkdown = safeReadText(path.join(mainDir, "发布稿.md"));
  const decisionDocs = [safeReadText(path.join(mainDir, "DECISIONS.md"))];
  if (archivalDir) decisionDocs.push(safeReadText(path.join(archivalDir, "DECISIONS.md")));
  const decisionLines = decisionDocs.map((md) => md.split(/\r?\n/));
  const decisions = parseDecisionsMd(decisionDocs[0]);
  const handoff = parseHandoffMd(safeReadText(path.join(mainDir, "HANDOFF.md")));
  const reviewScopes = parseReviewScopes(mainDir);

  const isModern = Boolean(wbState || renderManifest || firstView || scenicJson || teardown);
  const readOnlyLegacy = !isModern;
  const skill = wbState?.skill || (teardown ? "artifact-teardown-video" :
    inferSkill({ dirPath: mainDir, slug, kind, renderManifest: renderManifest || firstView, scenicJson }));

  const scenic = skill === "scenic-history-video";
  const options = wbState?.options || {};
  const requested = options.aspect || scenicJson?.aspect || teardown?.aspect || renderManifest?.aspect;
  const initial = aspectFrom(requested) || aspectFrom(renderManifest?.profile) ||
    canvasAspect(renderManifest?.canvas) || Object.keys(viewManifests)[0] || canvasAspect(rawTokens?.canvas) || "9x16";
  let videos = collectVideos(mainDir, slug, renderManifest, "main", initial, viewManifests);
  if (scenic && archivalDir) {
    const archive = safeReadJson(path.join(archivalDir, "render-manifest.json")) || safeReadJson(path.join(archivalDir, "archival.json"));
    const originals = collectVideos(archivalDir, slug + "-archival", archive, "archival", initial);
    const versionKey = (v) => {
      const version = v.relPath.match(/(?:^|\/)(v\d+)(?:\/|$)/i)?.[1];
      return [version && ["master", "watermark"].includes(v.role) ? version : v.relPath, v.aspect, v.role].join("/");
    };
    const copies = new Map(videos.filter((v) => v.track === "archival").map((v) => [versionKey(v), v]));
    for (const original of originals) {
      const key = versionKey(original);
      const copy = copies.get(key);
      if (!original.durationSec && copy?.durationSec) {
        original.durationSec = copy.durationSec;
        original.overLimit = copy.overLimit;
      }
      copies.set(key, original);
    }
    videos = videos.filter((v) => v.track !== "archival").concat([...copies.values()]);
  }
  const mainVideos = videos.filter((v) => v.track === "main");
  const archiveVideos = videos.filter((v) => v.track === "archival");
  const { chunkRanges, shots } = extractTimelineMetadata(mainDir, slug, renderManifest, viewManifests, initial);
  const views = renderManifest?.views;
  const declaredAspects = options.aspects || renderManifest?.aspects || (Array.isArray(views) ? views : Object.keys(views || {}));
  const dual = requested === "dual" || options.dualAspect === true || Object.keys(viewManifests).length === 2 ||
    (Array.isArray(declaredAspects) && new Set(declaredAspects.map(aspectFrom).filter(Boolean)).size === 2) ||
    new Set(mainVideos.filter((v) => v.role === "master" || v.role === "watermark").map((v) => v.aspect)).size > 1;
  const primary = mainVideos.find((v) => v.role === "master" || v.role === "watermark") || mainVideos[0];
  const aspects = dual ? ["9x16", "16x9"] : [primary?.aspect || initial];
  const profiles = buildProfiles(mainDir, skill, templates, rawTokens, [...aspects, ...archiveVideos.map((v) => v.aspect)], viewManifests);
  const designTokens = profiles[aspects[0]].designTokens;
  const main = videoSummary(mainVideos, aspects);
  const archivalAspects = dual || !archiveVideos.length ? aspects : [...new Set(archiveVideos.map((v) => v.aspect))];
  const archival = videoSummary(archiveVideos, archivalAspects, true);
  const hasMasterVideo = main.status === "ready";
  const archivalPhotos = collectArchivalPhotos(mainDir, slug);
  if (archivalDir) archivalPhotos.push(...collectArchivalPhotos(archivalDir, slug + "-archival"));
  const processDocs = collectProcessDocs(mainDir, slug, archivalDir);
  const dirs = archivalDir ? [mainDir, archivalDir] : [mainDir];
  const decisionsText = decisionLines.flat();
  const latest = (pattern) => decisionsText.findLast((line) => pattern.test(line) && /草稿|draft/i.test(line)) || "";
  const stickerInArchive = archivalDir && !fs.existsSync(path.join(mainDir, "公众号贴图"));
  const stickerDir = stickerInArchive ? archivalDir : mainDir;
  const stickerSlug = stickerInArchive ? slug + "-archival" : slug;
  const wechatSticker = collectPost(stickerDir, stickerSlug, ["公众号贴图"], options.wechatPhotos ?? scenic, "newspic", latest(/公众号贴图|newspic/i));
  collectWechatCopy(wechatSticker, publishMarkdown);
  const wechatArticle = collectPost(mainDir, slug, ["公众号长文"], options.wechatArticle ?? skill !== "cooking-process-video", "news", latest(/公众号长文|微信长文|\bnews\b/i));
  const xhsTopic = collectPost(mainDir, slug, ["小红书主题图文", "小红书图文/主题图文", "小红书图文/主题", "小红书图文/topic", "小红书图文"], options.xhsTopic ?? true, null, latest(/小红书.*主题图文|xhs[-_]topic/i));
  const photoFolders = ["小红书老照片图文", "小红书图文/老照片图文", "小红书图文/老照片", "小红书图文/archival"];
  const inArchive = archivalDir && !photoFolders.some((dir) => fs.existsSync(path.join(mainDir, dir)));
  const xhsArchival = collectPost(inArchive ? archivalDir : mainDir, inArchive ? slug + "-archival" : slug, photoFolders, options.xhsArchival ?? scenic, null, latest(/小红书.*老照片图文|xhs[-_]archival/i));
  const youtubeDrafts = collectYoutube(dirs, decisionLines, scenic, options.youtube ?? dual);
  const coversAndCopy = collectCoversAndCopy(mainDir, slug, publishMarkdown);
  for (const [key, pattern] of [["channels", /视频号/], ["xhs", /小红书视频/]]) {
    const status = decisionStatus(latest(pattern));
    if (status !== "pending") coversAndCopy.drafts[key] = status;
  }
  const minitoolInfo = inspectMinitool(tool, slug);
  const ttsCompliance = buildTtsCompliance(mainDir, slug, skill);
  const pendingGates = readOnlyLegacy ? [] : buildPendingGates({ wbState, renderManifest, reviewScopes, readOnlyLegacy, hasMasterVideo, slug, projectDir: mainDir });
  const isBlockedPause = Boolean(
    !readOnlyLegacy &&
    !hasMasterVideo &&
    (wbState?.status === "blocked" || wbState?.tracks?.main?.status === "blocked" || pendingGates[0]?.kind === "blocked_resolution"),
  );
  const steps = buildStepsForSkill({
    skill,
    readOnlyLegacy,
    renderManifest,
    reviewScopes,
    archivalExists: Boolean(archivalDir),
    minitoolInfo,
    wechatSticker,
    hasMasterVideo,
    ttsCompliance,
    wbState,
    pendingGates,
  });

  const binding = db ? db.getSession(slug) : null;
  const dbSession = binding?.projectPath && realpathSafe(binding.projectPath) !== realpathSafe(mainDir) ? null : binding;
  const sessionId = dbSession?.sessionId || wbState?.orca?.pmSessionId || wbState?.orca?.sessionId || null;
  const chatId = dbSession?.chatId || wbState?.orca?.pmChatId || wbState?.orca?.chatId || null;
  const itemId = dbSession?.itemId ?? wbState?.orca?.pmItemId ?? wbState?.orca?.itemId ?? null;
  const liveInfo = (sessionId && orcaSessionMap?.get(sessionId)) || (chatId && orcaSessionMap?.get(chatId)) || null;
  const liveState = liveInfo?.liveState || (sessionId ? "idle" : "unbound");

  let status = "archived";
  if (pendingGates.length > 0) status = "needs_user";
  else if (liveState === "working" || wbState?.tracks?.main?.status === "running") status = "running";
  else if (readOnlyLegacy) status = "legacy";
  else if (hasMasterVideo) status = "archived";
  else status = "running";

  const currentStageLabel =
    pendingGates.length > 0
      ? pendingGates[0].title
      : wbState?.tracks?.main?.stage || (readOnlyLegacy ? (hasMasterVideo ? "历史成片归档（只读）" : "历史工程（只读）") : hasMasterVideo ? "成片已就绪" : "制作中");

  const tracksSummary = [
    { id: "main", label: "正片主轴", status, detail: currentStageLabel, versions: main.versions },
    { id: "minitool", label: "小红书小工具", status: minitoolInfo.exists ? "done" : "disabled", detail: minitoolInfo.collection?.title || minitoolInfo.status },
  ];
  function branch(id, label, state, detail, defaultLens, scope = id) {
    tracksSummary.push({ id, label, status: state, detail });
    const step = steps.find(
      (s) => s.gateScope === scope
        || (scope === "archival-selection" && s.id === "step55_archival")
        || (scope === "wechat-photos" && s.id === "wechat_photos")
        || (scope === "drafts" && s.id === "step7_drafts"),
    );
    const isStepGated = pendingGates.some((g) => g.scope === scope || (step && g.scope === step.gateScope));
    const attrs = { label, status: isStepGated ? "needs_user" : state, defaultLens };
    if (step) Object.assign(step, attrs);
    else steps.push({ id, group: "branch", gateScope: scope, ...attrs });
  }
  if (scenic) {
    branch("archival", "老照片短片 · ≤60 秒", archival.status, archivalDir ? "已挂载 -archival" : "可单补开启", "single", "archival-selection");
    tracksSummary.at(-1).versions = archival.versions;
  }
  for (const [id, label, post, scope] of [
    ...(scenic ? [["wechatPhotos", "公众号装裱贴图", wechatSticker, "wechat-photos"]] : []),
    ["wechatArticle", "公众号长文", wechatArticle],
    ["xhsTopic", "小红书主题图文", xhsTopic],
    ...(scenic ? [["xhsArchival", "小红书老照片图文", xhsArchival]] : []),
  ]) {
    const state = !post.enabled ? "disabled" : post.draftStatus === "draft_saved" ? "done" : post.draftStatus === "failed" ? "failed" :
      post.html || post.images.length ? "ready" : "pending";
    branch(id, label, state, post.draftStatus, id === "wechatPhotos" ? "wechat" : id, scope);
  }
  const bilingual = youtubeDrafts.filter((d) => d.zh && d.en).length;
  const saved = youtubeDrafts.filter((d) => d.status === "draft_saved").length;
  const ytState = youtubeDrafts.every((d) => d.status === "disabled") ? "disabled" : youtubeDrafts.some((d) => d.status === "failed") ? "failed" :
    saved === youtubeDrafts.length && bilingual === saved ? "done" : saved ? "running" :
      youtubeDrafts.every((d) => d.status === "ready") ? "ready" : "pending";
  branch("youtube", "YouTube 双语草稿", ytState, `${bilingual}/${youtubeDrafts.length} 双语就绪`, "youtube");
  const drafts = Object.values(coversAndCopy.drafts);
  branch("platformDrafts", "视频号与小红书草稿", drafts.every((s) => s === "draft_saved") ? "done" : drafts.includes("failed") ? "failed" :
    drafts.some((s) => s !== "pending") ? "ready" : "pending", "视频草稿", "feed", "drafts");

  const mainStat = safeStat(mainDir);
  const updatedAt = wbState?.updatedAt || mainStat?.mtime?.toISOString() || new Date().toISOString();

  const cachedRemote = remoteProbe?.getCachedProbe(slug) || null;
  const defaultRemote = remoteProbe?.getDefaultRemoteSummary() || { host: process.env.REMOTE_COMPUTE_SSH || "unconfigured" };
  const remote = cachedRemote
    ? {
        host: cachedRemote.host,
        activeStage: cachedRemote.activeStage,
        framesDone: cachedRemote.framesDone,
        totalFrames: cachedRemote.totalFrames,
        processes: cachedRemote.processes,
        services: cachedRemote.services,
        logTail: cachedRemote.logTail,
        lastProbedAt: cachedRemote.lastProbedAt,
      }
    : {
        host: defaultRemote.host,
        activeStage: wbState?.remote?.activeStage || null,
        framesDone: wbState?.remote?.framesDone || 0,
        totalFrames: renderManifest?.total_frames || 0,
        processes: [],
        services: { tts8000: false, asr8001: false },
        logTail: [],
        lastProbedAt: null,
      };

  const budgets = wbState?.budgets || (skill === "cooking-process-video"
    ? {
        stillSlots: { limit: 30, used: 0, reserved: 0 },
        layerSplits: { limit: 12, used: 0, reserved: 0 },
        videoCredits: { limit: 100, used: 0, reserved: 0 },
        reworkBuffer: { limit: 6, used: 0, reserved: 0 },
        twoStrikeAlerts: [],
        paidCalls: [],
      }
    : {
        stillSlots: { limit: null, used: 0, reserved: 0 },
        layerSplits: { limit: null, used: 0, reserved: 0 },
        videoCredits: { limit: null, used: 0, reserved: 0 },
        reworkBuffer: { limit: null, used: 0, reserved: 0 },
        twoStrikeAlerts: [],
        paidCalls: [],
      });

  const detail = {
    slug,
    title: parseTitle(slug, wbState, decisions, publishMarkdown),
    skill,
    generation: isModern ? "modern" : "legacy",
    readOnlyLegacy,
    cachedOffline: false,
    status,
    isBlockedPause,
    currentStageLabel,
    colors: {
      background: designTokens.colors?.background || "#254F60",
      subtitle: designTokens.colors?.subtitle || "#FFF8E7",
      outline: designTokens.colors?.outline || "#141414",
    },
    canvas: profiles[aspects[0]].canvas,
    paths: {
      main: mainDir,
      archival: archivalDir || null,
      minitool: tool?.dir || null,
    },
    orca: {
      mode: dbSession?.mode || wbState?.orca?.mode || "pm",
      sessionId,
      chatId,
      itemId,
      hostId: dbSession?.hostId || wbState?.orca?.hostId || null,
      modelId: dbSession?.modelId || wbState?.orca?.modelId || null,
      effort: dbSession?.effort || wbState?.orca?.effort || null,
      liveState,
    },
    tracksSummary,
    pendingGatesCount: pendingGates.length,
    updatedAt,
    designTokens,
    profiles,
    chunkRanges,
    shots,
    steps,
    pendingGates,
    lastRejectedGate: pendingGates.length === 0 ? (wbState?.lastRejectedGate || null) : null,
    agents: Array.isArray(wbState?.agents) ? wbState.agents : [],
    remote,
    budgets,
    ttsCompliance,
    cabinets: {
      videos,
      wechatArticle,
      xhsTopic,
      xhsArchival,
      youtubeDrafts,
      archivalPhotos,
      processDocs,
      wechatSticker,
      minitool: minitoolInfo,
      coversAndCopy,
    },
    decisions,
    handoff,
    messages: [],
  };

  if (db) {
    db.saveProjectSnapshot(detail, path.dirname(mainDir), isExternal);
  }
  return detail;
}

function buildStandaloneMinitoolDetail(slug, tool, templates, db) {
  const minitoolDir = tool.dir;
  const minitoolInfo = inspectMinitool(tool, slug);
  const st = safeStat(minitoolDir);
  const tpl = templates.artifact || FALLBACK_TOKENS.artifact;
  const detail = {
    slug,
    title: tool.collection ? `${tool.collection.title} · ${slug}` : `${slug} (独立小工具)`,
    skill: tool.skill || "artifact-teardown-video",
    generation: "modern",
    readOnlyLegacy: true,
    cachedOffline: false,
    status: "archived",
    currentStageLabel: minitoolInfo.hasDesignMd ? "独立小工具已构建" : "独立小工具草稿",
    colors: { background: "#1E2226", subtitle: "#F5F3EB", outline: "#141414" },
    canvas: { width: 390, height: 844, fps: 30 },
    paths: { main: minitoolDir, archival: null, minitool: minitoolDir },
    orca: { mode: "direct", sessionId: null, chatId: null, itemId: null, liveState: "unbound" },
    tracksSummary: [
      { id: "minitool", label: "小红书小工具", status: minitoolInfo.exists ? "done" : "pending", detail: minitoolInfo.zipSizeBytes ? `${Math.round(minitoolInfo.zipSizeBytes / 1024)} KB ZIP` : minitoolInfo.status },
    ],
    pendingGatesCount: 0,
    updatedAt: st?.mtime?.toISOString() || new Date().toISOString(),
    designTokens: tpl,
    profiles: null,
    steps: [
      { id: "step65_minitool", group: "branch", label: "Step 6.5 · 独立小红书小工具", status: minitoolInfo.exists ? "done" : "pending", gateScope: "minitool", reviewEvidence: null, defaultLens: "sandbox", primaryMedia: null, compareMedia: null, details: {} },
    ],
    pendingGates: [],
    agents: [],
    remote: { host: process.env.REMOTE_COMPUTE_SSH || "unconfigured", activeStage: null, framesDone: 0, totalFrames: 0, processes: [], services: { tts8000: false, asr8001: false }, logTail: [], lastProbedAt: null },
    budgets: { stillSlots: { limit: null, used: 0, reserved: 0 }, layerSplits: { limit: null, used: 0, reserved: 0 }, videoCredits: { limit: null, used: 0, reserved: 0 }, reworkBuffer: { limit: null, used: 0, reserved: 0 }, twoStrikeAlerts: [], paidCalls: [] },
    ttsCompliance: { segments: [], violationCount: 0 },
    cabinets: {
      videos: [],
      archivalPhotos: [],
      processDocs: [],
      wechatSticker: { lines: [], pureCopyText: "", draftStatus: "pending", images: [] },
      minitool: minitoolInfo,
      coversAndCopy: { titles: { cover: null, channels: null, xhs: null }, covers: [], rawCovers: [], publishMarkdown: "", drafts: { channels: "pending", xhs: "pending" } },
    },
    decisions: [],
    handoff: [],
    messages: [],
  };
  if (db) {
    db.saveProjectSnapshot(detail, path.dirname(minitoolDir), tool.external);
  }
  return detail;
}

export function sortSummaries(summaries) {
  const rank = (item) => {
    if (item.status === "needs_user" || item.sessionAlertState === "stalled_error" || item.hasIdleStall) return 0;
    if (item.status === "running") return 1;
    if (item.status === "archived") return 2;
    if (item.status === "legacy") return 3;
    return 4;
  };
  return [...summaries].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    const ta = Date.parse(a.updatedAt || "");
    const tb = Date.parse(b.updatedAt || "");
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
      return tb - ta;
    }
    return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  });
}

export function stripToSummary(detail) {
  const {
    designTokens, profiles, chunkRanges, shots, steps, pendingGates, agents, remote, budgets,
    ttsCompliance, cabinets, decisions, handoff, messages,
    ...summary
  } = detail;
  return summary;
}

// 展示按短名合并，发件核验须保留每一个不同的真实目录。
export function discoverProjects(roots) {
  const candidatesBeforeMerge = [];
  const mainDirs = new Map();      // slug -> { dir, kind, external, realPath }
  const archivalDirs = new Map();  // baseSlug -> dir
  const minitoolDirs = new Map();  // slug -> dir
  const seenRealPaths = new Set();

  for (const root of roots) {
    if (!root.mounted) continue;
    if (root.kind === "minitool") {
      indexMinitools(root, minitoolDirs);
      continue;
    }

    // 扫描 <root>/projects/* 与 <root>/*
    const candidates = [];
    const projSub = path.join(root.path, "projects");
    if (fs.existsSync(projSub)) {
      for (const e of safeReaddir(projSub)) {
        if (e.isDirectory()) candidates.push({ slug: e.name, dir: path.join(projSub, e.name) });
      }
    }
    for (const e of safeReaddir(root.path)) {
      if (e.isDirectory() && e.name !== "projects" && e.name !== "xhs-minitools") {
        candidates.push({ slug: e.name, dir: path.join(root.path, e.name) });
      }
    }

    for (const c of candidates) {
      if (!hasProjectMarker(c.dir)) continue;
      const real = realpathSafe(c.dir);
      if (seenRealPaths.has(real)) continue;
      seenRealPaths.add(real);

      if (c.slug.endsWith("-archival")) {
        const base = c.slug.slice(0, -"-archival".length);
        archivalDirs.set(base, c.dir);
      } else {
        candidatesBeforeMerge.push({slug:c.slug,paths:{main:c.dir}});
        if (mainDirs.has(c.slug)) continue;
        mainDirs.set(c.slug, { dir: c.dir, kind: root.kind, external: root.external, realPath: real });
      }
    }
  }

  return {mainDirs, archivalDirs, minitoolDirs, candidatesBeforeMerge};
}

export function scanAllProjects({ db, orcaSessionMap = null, remoteProbe = null }) {
  const roots = getConfiguredRoots(db);
  const externalVolumeMounted = isExternalVolumeMounted(roots);
  const templates = loadDefaultTemplates();

  const {mainDirs, archivalDirs, minitoolDirs} = discoverProjects(roots);
  const detailsBySlug = new Map();
  for (const [slug, info] of mainDirs.entries()) {
    const archivalDir = archivalDirs.get(slug) || null;
    const tool = minitoolDirs.get(slug);
    const detail = scanSingleProject({
      slug,
      mainDir: info.dir,
      kind: info.kind,
      isExternal: info.external,
      archivalDir,
      tool,
      templates,
      db,
      orcaSessionMap,
      remoteProbe,
    });
    detailsBySlug.set(slug, detail);
  }

  // 无主目录的独立小工具
  for (const [slug, mtDir] of minitoolDirs.entries()) {
    if (detailsBySlug.has(slug)) continue;
    detailsBySlug.set(slug, buildStandaloneMinitoolDetail(slug, mtDir, templates, db));
  }

  // 若外置盘未挂载，优雅补入 SQLite 中标记为 external 的离线缓存快照
  if (!externalVolumeMounted && db) {
    for (const cached of db.getCachedProjects()) {
      if (!cached.external || detailsBySlug.has(cached.slug)) continue;
      const offlineDetail = { ...cached.detail, cachedOffline: true };
      detailsBySlug.set(cached.slug, offlineDetail);
    }
  }

  const allDetails = [...detailsBySlug.values()];
  const projects = sortSummaries(allDetails.map(stripToSummary));
  return { roots, externalVolumeMounted, projects, detailsBySlug };
}
