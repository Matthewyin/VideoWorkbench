import { execFile } from "node:child_process";
import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const UNCONFIGURED_REMOTE_LABEL = "未配置远端节点";
const ALLOWED_PULL_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".mp4"]);
const THROTTLE_MS = 8000;

/**
 * 仅解析 .env 中的 REMOTE_COMPUTE_SSH 与 REMOTE_COMPUTE_WORK_ROOT，绝不返回或记录其他凭据。
 */
export function readRemoteConfigFromEnvFile(projectDir) {
  const candidates = [];
  if (projectDir) {
    candidates.push(path.join(projectDir, ".env"));
    candidates.push(path.join(path.dirname(projectDir), ".env"));
    candidates.push(path.join(path.dirname(path.dirname(projectDir)), ".env"));
  }
  const home = homedir();
  candidates.push(path.join(home, "Coding/travel/.env"));
  candidates.push(path.join(home, "Coding/video/.env"));

  let host = process.env.REMOTE_COMPUTE_SSH || null;
  let workRoot = process.env.REMOTE_COMPUTE_WORK_ROOT || null;

  for (const file of candidates) {
    if (host && workRoot) break;
    try {
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, "utf8");
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const k = trimmed.slice(0, eq).trim();
        const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, "");
        if (k === "REMOTE_COMPUTE_SSH" && !host && v) host = v;
        if (k === "REMOTE_COMPUTE_WORK_ROOT" && !workRoot && v) workRoot = v;
      }
    } catch {
      // 只读配置容错跳过
    }
  }

  const defaultHost = process.env.REMOTE_COMPUTE_SSH || "";
  return {
    host: host || defaultHost,
    workRoot: workRoot || "",
    configured: Boolean(host || defaultHost),
  };
}

/**
 * 校验远端相对路径：仅允许单个图片或预览 MP4 文件，严禁目录穿越、通配符或批量序列目录拉取。
 */
export function validateRemoteFrameRelPath(relPath) {
  if (typeof relPath !== "string" || !relPath.trim()) {
    return { ok: false, error: "empty_remote_path" };
  }
  const normalized = relPath.replace(/\\/g, "/").trim();
  if (normalized.startsWith("/") || normalized.includes("..") || /[*?$`|;&<>]/.test(normalized)) {
    return { ok: false, error: "invalid_remote_path" };
  }
  const lower = normalized.toLowerCase();
  const ext = path.posix.extname(lower);
  if (!ALLOWED_PULL_EXTENSIONS.has(ext)) {
    return { ok: false, error: "remote_file_type_forbidden" };
  }
  if (/(gongbi_assets|exr|raw_seq|\.env|secret|token|credential|id_rsa)/i.test(lower)) {
    return { ok: false, error: "remote_path_forbidden" };
  }
  return { ok: true, relPath: normalized, ext };
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function createRemoteProbe() {
  const cache = new Map();
  let lastGlobalStatus = { host: process.env.REMOTE_COMPUTE_SSH || UNCONFIGURED_REMOTE_LABEL, online: null, lastProbedAt: null };

  return {
    getDefaultRemoteSummary() {
      const cfg = readRemoteConfigFromEnvFile(null);
      return {
        host: cfg.host || UNCONFIGURED_REMOTE_LABEL,
        configured: cfg.configured,
        lastStatus: lastGlobalStatus.online === null ? "idle" : lastGlobalStatus.online ? "online" : "offline",
        lastProbedAt: lastGlobalStatus.lastProbedAt,
      };
    },

    getCachedProbe(slug) {
      return cache.get(slug) || null;
    },

    /**
     * 按需只读 SSH 探针。平时 0 请求；若非 force 且在节流窗口内，直接返回缓存。
     */
    async probeProject({ slug, projectDir, activeStage = null, force = false }) {
      const cfg = readRemoteConfigFromEnvFile(projectDir);
      const prev = cache.get(slug);
      const now = Date.now();
      if (!force && prev && now - (prev._ts || 0) < THROTTLE_MS) {
        return prev;
      }
      if (!cfg.host) {
        const info = {
          host: UNCONFIGURED_REMOTE_LABEL,
          activeStage,
          online: false,
          framesDone: prev?.framesDone || 0,
          totalFrames: prev?.totalFrames || 0,
          processes: [],
          services: { tts8000: false, asr8001: false },
          logTail: [],
          error: "remote_not_configured",
          lastProbedAt: new Date().toISOString(),
          _ts: now,
        };
        cache.set(slug, info);
        return info;
      }

      const remoteProjectDir = cfg.workRoot
        ? `${cfg.workRoot.replace(/\/+$/, "")}/projects/${slug}`
        : `~/Coding/travel/projects/${slug}`;

      // 单条只读 shell 探针：探测进程数、8000/8001 健康、日志尾部与帧计数
      const remoteCmd = [
        `echo "__PROCS__"`,
        `(pgrep -af 'blender|ffmpeg' || true) | head -n 10`,
        `echo "__TTS__"`,
        `(curl -fsS --max-time 1 http://127.0.0.1:8000/health >/dev/null 2>&1 || nc -z -w 1 127.0.0.1 8000 >/dev/null 2>&1) && echo ok || echo down`,
        `echo "__ASR__"`,
        `(curl -fsS --max-time 1 http://127.0.0.1:8001/health >/dev/null 2>&1 || nc -z -w 1 127.0.0.1 8001 >/dev/null 2>&1) && echo ok || echo down`,
        `echo "__FRAMES__"`,
        `if [ -d ${shellSingleQuote(remoteProjectDir)} ]; then find ${shellSingleQuote(remoteProjectDir)}/render -maxdepth 4 -type f -name '*.png' 2>/dev/null | wc -l; else echo 0; fi`,
        `echo "__LOG__"`,
        `ls -t ${shellSingleQuote(remoteProjectDir)}/logs/*.log 2>/dev/null | head -n 1 | xargs -r tail -n 30 2>/dev/null || true`,
      ].join("; ");

      try {
        const { stdout } = await execFileAsync(
          "ssh",
          ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "-o", "StrictHostKeyChecking=accept-new", cfg.host, remoteCmd],
          { timeout: 6000, maxBuffer: 512 * 1024 },
        );
        const sections = parseProbeOutput(stdout);
        const info = {
          host: cfg.host,
          activeStage,
          online: true,
          framesDone: sections.framesDone,
          totalFrames: prev?.totalFrames || 0,
          processes: sections.processes,
          services: {
            tts8000: sections.ttsOk,
            asr8001: sections.asrOk,
          },
          logTail: sections.logTail,
          lastProbedAt: new Date().toISOString(),
          _ts: now,
        };
        cache.set(slug, info);
        lastGlobalStatus = { host: cfg.host, online: true, lastProbedAt: info.lastProbedAt };
        return info;
      } catch (err) {
        const info = {
          host: cfg.host,
          activeStage,
          online: false,
          framesDone: prev?.framesDone || 0,
          totalFrames: prev?.totalFrames || 0,
          processes: [],
          services: { tts8000: false, asr8001: false },
          logTail: [],
          error: err.code === "ETIMEDOUT" ? "ssh_timeout" : "ssh_unreachable",
          lastProbedAt: new Date().toISOString(),
          _ts: now,
        };
        cache.set(slug, info);
        lastGlobalStatus = { host: cfg.host, online: false, lastProbedAt: info.lastProbedAt };
        return info;
      }
    },

    /**
     * 按需单帧/单预览文件拉取到 <projectDir>/.workbench/cache/frames/（仅允许单个媒体文件）。
     */
    async pullFrame({ slug, projectDir, remoteRelPath }) {
      const check = validateRemoteFrameRelPath(remoteRelPath);
      if (!check.ok) return check;
      const cfg = readRemoteConfigFromEnvFile(projectDir);
      if (!cfg.host) return { ok: false, error: "remote_not_configured" };
      const remoteBase = cfg.workRoot
        ? `${cfg.workRoot.replace(/\/+$/, "")}/projects/${slug}`
        : `~/Coding/travel/projects/${slug}`;
      const remoteFull = `${remoteBase}/${check.relPath}`;
      const cacheDir = path.join(projectDir, ".workbench", "cache", "frames");
      fs.mkdirSync(cacheDir, { recursive: true });
      const safeName = check.relPath.replace(/[^A-Za-z0-9._-]/g, "_");
      const localPath = path.join(cacheDir, safeName);

      try {
        await execFileAsync(
          "scp",
          ["-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=3", `${cfg.host}:${remoteFull}`, localPath],
          { timeout: 15000 },
        );
        return {
          ok: true,
          localPath,
          relPath: `.workbench/cache/frames/${safeName}`,
          mediaUrl: `/api/media?root=${encodeURIComponent(slug)}&path=${encodeURIComponent(`.workbench/cache/frames/${safeName}`)}`,
        };
      } catch (err) {
        return { ok: false, error: err.stderr?.trim() || err.message || "scp_failed" };
      }
    },
  };
}

function parseProbeOutput(raw = "") {
  const result = { processes: [], ttsOk: false, asrOk: false, framesDone: 0, logTail: [] };
  const markers = ["__PROCS__", "__TTS__", "__ASR__", "__FRAMES__", "__LOG__"];
  const buckets = {};
  let current = null;
  for (const line of String(raw).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (markers.includes(trimmed)) {
      current = trimmed;
      buckets[current] = [];
      continue;
    }
    if (current) buckets[current].push(line);
  }
  result.processes = (buckets.__PROCS__ || []).map((l) => l.trim()).filter(Boolean);
  result.ttsOk = (buckets.__TTS__ || []).join("").trim() === "ok";
  result.asrOk = (buckets.__ASR__ || []).join("").trim() === "ok";
  const countNum = parseInt((buckets.__FRAMES__ || []).join("").trim(), 10);
  result.framesDone = Number.isFinite(countNum) ? countNum : 0;
  result.logTail = (buckets.__LOG__ || []).filter((l) => l.length > 0).slice(-30);
  return result;
}
