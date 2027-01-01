import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createWorkbenchServer } from "../server/index.mjs";
import { buildLanEndpoints, getLocalHostnames } from "../server/lan-auth.mjs";
import { createOrcaBridge, isTransientBusyError } from "../server/orca-bridge.mjs";

function fixtureDir(prefix) {
  const root = process.env.WORKBENCH_TEST_LOCK_DIR || os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, prefix));
}

function snapshotDirTree(dir) {
  const result = {};
  function walk(curr) {
    for (const e of fs.readdirSync(curr, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(curr, e.name);
      const rel = path.relative(dir, full);
      const st = fs.statSync(full);
      if (e.isDirectory()) {
        result[rel] = `dir:${Math.floor(st.mtimeMs)}`;
        walk(full);
      } else {
        const hash = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        result[rel] = `file:${st.size}:${Math.floor(st.mtimeMs)}:${hash}`;
      }
    }
  }
  walk(dir);
  return result;
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
}

function createFakeOrcaStub(binDir, directories = []) {
  const logFile = path.join(binDir, "orca-calls.jsonl");
  const stubPath = path.join(binDir, "orca.cjs");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args }) + "\\n");

if (args[0] === "agent" && args[1] === "installed") {
  console.log(JSON.stringify({ ok: true, result: { agents: [
    { id: "codex", name: "Codex", default: true },
    { id: "antigravity", name: "Antigravity", default: false }
  ] } }));
} else if (args[0] === "agent" && args[1] === "models") {
  const ag = args[args.indexOf("--agent") + 1];
  const models = ag === "codex"
    ? [
        { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", defaultEffort: "high", efforts: [{ value: "low" }, { value: "high" }] },
        { id: "kimi-code/k3.1-pro", label: "kimi-code/k3.1-pro", description: "Routed via opencodex -> kimi-code", defaultEffort: "high", efforts: [{ value: "high" }] }
      ]
    : [
        { id: "gemini-4-carbon", label: "Gemini Carbon", defaultEffort: "high", efforts: [{ value: "low" }, { value: "high" }] },
        { id: "claude-opus-5-5", label: "Claude Opus 5.5", defaultEffort: "high", efforts: [{ value: "high" }] }
      ];
  console.log(JSON.stringify({ ok: true, result: { agent: ag, models } }));
} else if (args[0] === "worktree" && args[1] === "ps") {
  console.log(JSON.stringify({ ok: true, result: { worktrees: ${JSON.stringify(directories.map(dir => ({
    worktreeId:"registered-"+path.basename(dir), path:dir, hostId:"local", isArchived:false, agents:[]
  })))} } }));
} else if (args[0] === "agent" && args[1] === "launch") {
  const seq = (fs.readFileSync(${JSON.stringify(logFile)}, "utf8").trim().split("\\n").length);
  const sid = "orca_session_id:11111111-2222-3333-4444-" + String(seq).padStart(12, "0");
  console.log(JSON.stringify({ ok: true, result: { orcaSessionId: sid, chatId: sid.replace("orca_session_id:", ""), itemId: 400 + seq } }));
} else if (args[0] === "agent" && args[1] === "send") {
  const seq = (fs.readFileSync(${JSON.stringify(logFile)}, "utf8").trim().split("\\n").length);
  console.log(JSON.stringify({ ok: true, result: { requestId: "req-stub-" + String(seq).padStart(6, "0") } }));
} else if (args[0] === "agent" && args[1] === "read") {
  console.log(JSON.stringify({ ok: true, result: { state: "idle", messages: [{ id: "m1", role: "assistant", text: "stub ready" }] } }));
} else {
  console.log(JSON.stringify({ ok: false, error: "unknown_cmd" }));
  process.exit(1);
}
`;
  fs.writeFileSync(stubPath, script, { mode: 0o755 });
  return { stubPath, logFile };
}

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
}

function httpRequest(url, { method = "GET", headers = {}, json = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = json !== null ? JSON.stringify(json) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders["content-type"] = "application/json";
      reqHeaders["content-length"] = Buffer.byteLength(payload);
    }
    const req = http.request(url, { method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let parsed = null;
        try {
          parsed = JSON.parse(buf.toString("utf8"));
        } catch {
          parsed = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json: parsed });
      });
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test("scanner aggregation, legacy zero-write, offline fallback, security, range streaming, orca launch & gate decide", async () => {
  const tmp = fixtureDir("wb-test-");
  const travelRoot = path.join(tmp, "travel");
  const videoRoot = path.join(tmp, "video");
  const minitoolRoot = path.join(tmp, "xhs-minitools");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(path.join(travelRoot, "projects"), { recursive: true });
  fs.mkdirSync(videoRoot, { recursive: true });
  fs.mkdirSync(minitoolRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const { stubPath, logFile } = createFakeOrcaStub(binDir, [videoRoot]);

  // 夹具 1：现代 scenic-history-video + 同级 -archival + 同名 xhs-minitools
  const wumenDir = path.join(travelRoot, "projects", "wumen");
  const sigC02 = "a".repeat(64);
  writeJson(path.join(wumenDir, "design-tokens.json"), {
    profile: "scenic",
    canvas: { width: 1080, height: 1920, fps: 30 },
    colors: { background: "#254F60", subtitle: "#FFF8E7", outline: "#141414" },
  });
  writeJson(path.join(wumenDir, "render-manifest.json"), {
    schema: 1,
    profile: "scenic",
    chunks: [{ id: "C02", state: "rendered", signature: sigC02 }],
    deliverables: [{ path: "output/wumen-v1.mp4", state: "pending_review" }],
  });
  writeJson(path.join(wumenDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "wumen",
    title: "北京午门",
    skill: "scenic-history-video",
    orca: { pmSessionId: "orca_session_id:aaaa1111-2222-3333-4444-555566667777", pmChatId: "aaaa1111-2222-3333-4444-555566667777" },
    pendingGate: { gateId: "gate-wumen-C02", kind: "engine_approval", scope: "C02", signature: sigC02, canonicalApproveText: "同意按此预览继续" },
  });
  fs.mkdirSync(path.join(wumenDir, "output"), { recursive: true });
  fs.writeFileSync(path.join(wumenDir, "output", "wumen-v1.mp4"), Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz"));
  fs.writeFileSync(path.join(wumenDir, ".env"), "SECRET_API_KEY=do-not-expose");
  fs.mkdirSync(path.join(wumenDir, "公众号贴图", "v1-test"), { recursive: true });
  fs.writeFileSync(path.join(wumenDir, "公众号贴图", "微信回执.json"), JSON.stringify({ draft_id: "d1", token: "secret-token" }));
  fs.writeFileSync(path.join(wumenDir, "发布稿.md"), "<!-- scenic-history-video:wechat:start -->\n```text\n01｜午门全景｜1922年\n```\n<!-- scenic-history-video:wechat:end -->");
  writeJson(path.join(wumenDir, "tts", "manifest.json"), {
    segments: [{
      id: "seg_01",
      subtitles: [
        { text: "这是一句超过十六个汉字的故意违规测试字幕条目", duration: 2.0 },
        { text: "太短", duration: 0.5 },
      ],
    }],
  });
  fs.mkdirSync(path.join(travelRoot, "projects", "wumen-archival"), { recursive: true });
  writeJson(path.join(travelRoot, "projects", "wumen-archival", "archival.json"), { city: "北京", shots: [] });
  fs.mkdirSync(path.join(minitoolRoot, "wumen", "dist"), { recursive: true });
  fs.writeFileSync(path.join(minitoolRoot, "wumen", "dist", "index.html"), "<html><body>wumen sandbox</body></html>");

  // 夹具 2：历史旧片（无 .workbench 与无 render-manifest.json），校验零改动
  const legacyDir = path.join(videoRoot, "old-yucong");
  fs.mkdirSync(path.join(legacyDir, "output"), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "output", "yucong-v1.mp4"), Buffer.from("legacy-video-bytes"));
  fs.writeFileSync(path.join(legacyDir, "发布稿.md"), "### 视频号 · 良渚玉琮\n内容");
  const legacyBefore = snapshotDirTree(legacyDir);

  // 夹具 3：独立无主小工具
  fs.mkdirSync(path.join(minitoolRoot, "solo-lamp", "dist"), { recursive: true });
  fs.writeFileSync(path.join(minitoolRoot, "solo-lamp", "dist", "index.html"), "<html><body>solo lamp</body></html>");
  fs.writeFileSync(path.join(minitoolRoot, "solo-lamp", "DESIGN.md"), "# Design");

  // 夹具 4：模拟烹饪片
  const cookDir = path.join(videoRoot, "beijing-shuan-yangrou");
  fs.mkdirSync(path.join(cookDir, "work", "v3_9x16"), { recursive: true });
  fs.mkdirSync(path.join(cookDir, "work", "v3"), { recursive: true });
  writeJson(path.join(cookDir, "render-manifest.json"), { schema: 1, profile: "cooking-9x16", chunks: [] });
  writeJson(path.join(cookDir, "tts", "manifest.json"), {
    segments: [{ id: "s1", subtitles: [{ text: "十五个字以内的极快超速食安提醒测试文字啊", duration: 1.0 }] }],
  });

  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  const prevOrca = process.env.WORKBENCH_ORCA_BIN;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([
    { path: travelRoot, kind: "travel", external: true },
    { path: videoRoot, kind: "video", external: false },
    { path: minitoolRoot, kind: "minitool", external: true },
  ]);
  process.env.WORKBENCH_ORCA_BIN = stubPath;

  const app = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: stubPath });
  const addr = await app.listen();
  const baseUrl = `http://${addr.host}:${addr.port}`;

  try {
    // 1. bootstrap & CSRF
    const boot = await httpRequest(`${baseUrl}/api/bootstrap`);
    assert.equal(boot.status, 200);
    assert.ok(boot.json.csrfToken);
    assert.equal(boot.json.externalVolumeMounted, true);
    const csrf = boot.json.csrfToken;

    // 2. agents 动态探测与 providerFamily/triggerPrefix 标注
    const agents = await httpRequest(`${baseUrl}/api/agents?refresh=1`);
    assert.equal(agents.status, 200);
    const codex = agents.json.hosts.find((h) => h.id === "codex");
    assert.equal(codex.triggerPrefix, "$");
    assert.equal(codex.models.find((m) => m.id.includes("kimi")).providerFamily, "kimi");
    const ag = agents.json.hosts.find((h) => h.id === "antigravity");
    assert.equal(ag.triggerPrefix, "/");
    assert.equal(ag.models.find((m) => m.id.includes("claude")).providerFamily, "anthropic");

    // 3. projects 聚合 & 排序（needs_user 置顶）
    const list = await httpRequest(`${baseUrl}/api/projects`);
    assert.equal(list.status, 200);
    assert.equal(list.json.projects[0].slug, "wumen");
    assert.equal(list.json.projects[0].status, "needs_user");
    assert.ok(list.json.projects.some((p) => p.slug === "solo-lamp"));
    assert.ok(list.json.projects.some((p) => p.slug === "old-yucong" && p.readOnlyLegacy === true));

    // 4. wumen 详情校验（archival + minitool + wechat + ttsCompliance）
    const wumen = await httpRequest(`${baseUrl}/api/projects/wumen`);
    assert.equal(wumen.status, 200);
    assert.ok(wumen.json.project.paths.archival.endsWith("wumen-archival"));
    assert.equal(wumen.json.project.cabinets.minitool.sandboxUrl, "/sandbox/wumen/");
    assert.equal(wumen.json.project.cabinets.wechatSticker.pureCopyText, "01｜午门全景｜1922年");
    assert.equal(wumen.json.project.cabinets.wechatSticker.draftStatus, "draft_saved");
    assert.equal(wumen.json.project.ttsCompliance.violationCount, 2);

    // 5. 烹饪双画幅独立 designTokens（16:9 坐标绝不越界）与读速违规
    const cook = await httpRequest(`${baseUrl}/api/projects/beijing-shuan-yangrou`);
    assert.equal(cook.json.project.skill, "cooking-process-video");
    assert.ok(cook.json.project.profiles["9x16"]);
    assert.ok(cook.json.project.profiles["16x9"]);
    assert.equal(cook.json.project.profiles["16x9"].designTokens.canvas.width, 1920);
    assert.equal(cook.json.project.profiles["16x9"].designTokens.canvas.height, 1080);
    assert.ok(cook.json.project.profiles["16x9"].designTokens.safe.subtitle[1] <= 1080);
    assert.ok(cook.json.project.profiles["16x9"].designTokens.safe.bottomClear[1] <= 1080);
    assert.ok(cook.json.project.profiles["9x16"].designTokens.canvas.height === 1920);
    assert.equal(cook.json.project.ttsCompliance.violationCount, 1);

    // 5b. 旧片与现代项目门禁状态一致性（needs_user 必须与 pendingGates 严格对应）
    const oldYucong = await httpRequest(`${baseUrl}/api/projects/old-yucong`);
    assert.equal(oldYucong.json.project.pendingGates.length, 0);
    assert.equal(oldYucong.json.project.steps.some((s) => s.status === "needs_user"), false);
    const wumenPendingScopes = new Set(wumen.json.project.pendingGates.map((g) => g.scope));
    for (const st of wumen.json.project.steps) {
      if (st.status === "needs_user") {
        assert.ok(wumenPendingScopes.has(st.gateScope), `step ${st.id} needs_user without matching pendingGate`);
      }
    }

    // 6. 安全边界：无 CSRF 403、敏感文件 403、目录穿越 403
    const noCsrf = await httpRequest(`${baseUrl}/api/roots`, { method: "POST", json: { path: tmp } });
    assert.equal(noCsrf.status, 403);
    assert.equal((await httpGet(`${baseUrl}/api/media?root=wumen&path=.env`)).status, 403);
    assert.equal((await httpGet(`${baseUrl}/api/media?root=wumen&path=${encodeURIComponent("公众号贴图/微信回执.json")}`)).status, 403);
    assert.equal((await httpGet(`${baseUrl}/api/media?root=wumen&path=../old-yucong/output/yucong-v1.mp4`)).status, 403);

    // 7. Range 206 视频流与沙盒 CSP
    const rangeRes = await httpGet(`${baseUrl}/api/media?root=wumen&path=output/wumen-v1.mp4`, { Range: "bytes=0-9" });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.body.toString(), "0123456789");
    assert.match(rangeRes.headers["content-range"], /^bytes 0-9\/36$/);

    const sandboxRes = await httpGet(`${baseUrl}/sandbox/wumen/`);
    assert.equal(sandboxRes.status, 200);
    assert.match(sandboxRes.body.toString(), /wumen sandbox/);
    assert.ok(sandboxRes.headers["content-security-policy"]);
    assert.equal(sandboxRes.headers["access-control-allow-origin"], "*");

    const sandboxNullOriginRes = await httpGet(`${baseUrl}/sandbox/wumen/`, { Origin: "null" });
    assert.equal(sandboxNullOriginRes.status, 200);
    assert.equal(sandboxNullOriginRes.headers["access-control-allow-origin"], "*");

    const apiNullOriginRes = await httpGet(`${baseUrl}/api/projects`, { Origin: "null" });
    assert.equal(apiNullOriginRes.status, 403);

    // 8. 旧片拒绝写操作 + 零改动校验
    const legacyReject = await httpRequest(`${baseUrl}/api/projects/old-yucong/gates/decide`, {
      method: "POST",
      headers: { "x-workbench-csrf": csrf },
      json: { scope: "C01", action: "approve" },
    });
    assert.equal(legacyReject.status, 400);
    assert.equal(legacyReject.json.error, "legacy_project_read_only");
    assert.deepEqual(snapshotDirTree(legacyDir), legacyBefore);

    // 9. 双模式独立会话立项
    const l1 = await httpRequest(`${baseUrl}/api/projects/launch`, {
      method: "POST",
      headers: { "x-workbench-csrf": csrf },
      json: { skill: "scenic-history-video", brief: "北京正阳门", slug: "zhengyangmen", mode: "pm", hostId: "antigravity", modelId: "gemini-4-carbon", effort: "high" },
    });
    assert.equal(l1.status, 200);
    const l2 = await httpRequest(`${baseUrl}/api/projects/launch`, {
      method: "POST",
      headers: { "x-workbench-csrf": csrf },
      json: { skill: "artifact-teardown-video", brief: "铜编钟", slug: "bianzhong", mode: "direct", hostId: "codex", modelId: "gpt-6.3-astra", effort: "high" },
    });
    assert.equal(l2.status, 200);
    assert.notEqual(l1.json.sessionId, l2.json.sessionId);

    // 10. 门禁打回与批准闭环（若 scripts/wb_sign.py 已落盘则验证落签）
    const rejectGate = () => httpRequest(`${baseUrl}/api/projects/wumen/gates/decide`, {
      method: "POST",
      headers: { "x-workbench-csrf": csrf },
      json: { gateId: "gate-wumen-C02", signature: sigC02, scope: "C02", action: "reject", note: "第 2100 帧字幕偏右" },
    });
    // 原主控宿主缺测，不能在已占用 Carbon 的项目未结束时推测为轻量路由。
    const paused = await rejectGate();
    assert.equal(paused.status,409);
    assert.match(paused.json.error,/Carbon/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(wumenDir, ".workbench", "state.json"))).pendingGate.scope,"C02");
    const started = app.db.getKv("dispatch_ledger").jobs.find(j=>j.session===l1.json.sessionId);
    const completed = await httpRequest(`${baseUrl}/api/projects/zhengyangmen/work/event`, {
      method:"POST", headers:{"x-workbench-csrf":csrf},
      json:{action:"done",id:started.id,sessionId:started.session,eventId:"launch-finished",result:"已核对立项文件"},
    });
    assert.equal(completed.status,200,JSON.stringify(completed.json));
    const rej = await rejectGate();
    assert.equal(rej.status, 200,JSON.stringify(rej.json));
    assert.equal(rej.json.sentToSession, true);

    if (fs.existsSync(path.resolve("scripts/wb_sign.py"))) {
      const stateFile = path.join(wumenDir, ".workbench", "state.json");
      const fresh = JSON.parse(fs.readFileSync(stateFile));
      fresh.pendingGate = { scope:"C02", gateId:"C02-reissued", kind:"engine_approval", signature:sigC02 };
      writeJson(stateFile, fresh);
      const appRes = await httpRequest(`${baseUrl}/api/projects/wumen/gates/decide`, {
        method: "POST",
        headers: { "x-workbench-csrf": csrf },
        json: { gateId:"C02-reissued", scope: "C02", action: "approve", signature: sigC02 },
      });
      assert.equal(appRes.status, 200, JSON.stringify(appRes.json));
      assert.equal(fs.existsSync(path.join(wumenDir, "reviews", "C02-user.json")), true);

      fresh.pendingGate = { scope:"music-0", gateId:"music-0", kind:"engine_approval", signature:"b".repeat(64) };
      writeJson(stateFile,fresh);
      const musicRes = await httpRequest(`${baseUrl}/api/projects/wumen/gates/decide`, {
        method: "POST",
        headers: { "x-workbench-csrf": csrf },
        json: { gateId:"music-0", scope: "music-0", action: "approve", signature: "b".repeat(64) },
      });
      assert.equal(musicRes.status, 200, JSON.stringify(musicRes.json));
      const musicMd = fs.readFileSync(path.join(wumenDir, "reviews", "music-0-user.md"), "utf8");
      assert.match(musicMd, /^同意使用本片的配乐\r?\n/);
    }

    // 11. 验证 orca 调用记录含两个独立 launch 与 send
    const calls = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l).args);
    const launches = calls.filter((a) => a[0] === "agent" && a[1] === "launch");
    assert.equal(launches.length, 2);
    assert.ok(launches[0].includes(process.env.WORKBENCH_PM_WORKSPACE || "folder:pm-workspace"));
    assert.equal(launches[1][launches[1].indexOf("--worktree")+1],"registered-video");

    // 12. 验证旧片目录在全流程结束后仍 100% 零改动
    assert.deepEqual(snapshotDirTree(legacyDir), legacyBefore);
  } finally {
    await app.close();
  }

  // 13. 外置盘卸载离线降级测试：移除 external 根目录并重启同库实例
  fs.rmSync(travelRoot, { recursive: true, force: true });
  fs.rmSync(minitoolRoot, { recursive: true, force: true });
  const appOffline = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: stubPath });
  const addr2 = await appOffline.listen();
  try {
    const offList = await httpRequest(`http://${addr2.host}:${addr2.port}/api/projects?refresh=1`);
    assert.equal(offList.status, 200);
    assert.equal(offList.json.externalVolumeMounted, false);
    const cachedWumen = offList.json.projects.find((p) => p.slug === "wumen");
    assert.ok(cachedWumen, "external project should survive via SQLite cache");
    assert.equal(cachedWumen.cachedOffline, true);
  } finally {
    await appOffline.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    if (prevOrca === undefined) delete process.env.WORKBENCH_ORCA_BIN;
    else process.env.WORKBENCH_ORCA_BIN = prevOrca;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("双画幅、三类双语回执、长文与图文、三馆优先和离线快照", async (t) => {
  const tmp = fixtureDir("wb-matrix-");
  const root = path.join(tmp, "video");
  const tools = path.join(tmp, "xhs-minitools");
  const dataDir = path.join(tmp, "data");
  const { stubPath, logFile } = createFakeOrcaStub(tmp);
  const prev = process.env.WORKBENCH_DEFAULT_ROOTS;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([
    { path: root, kind: "video", external: true }, { path: tools, kind: "minitool", external: true },
  ]);
  let app;
  t.after(async () => {
    await app?.close();
    if (prev === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  function file(rel, data = "fixture") {
    const full = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (typeof data === "object" && !Buffer.isBuffer(data)) writeJson(full, data);
    else fs.writeFileSync(full, data);
  }
  const halls = [
    ["scenic", "tower", "古今城迹时空图集", "scenic-history-video"],
    ["artifact", "lamp", "器物拆解博物架", "artifact-teardown-video"],
    ["cooking", "noodle", "风味食材与炊具图鉴", "cooking-process-video"],
  ];
  for (const [kind, slug, , skill] of halls) {
    const dir = `xhs-minitools/${kind}-collection`;
    file(`${dir}/collection.json`, { pinnedSlug: kind === "scenic" ? slug : "other", exhibits: [{ slug }] });
    file(`${dir}/exhibits/${slug}/exhibit.json`, { slug });
    file(`${dir}/dist/index.html`, kind);
    file(`${dir}/pack.zip`, Buffer.alloc(1024 * 1024));
    file(`video/${slug}/.workbench/state.json`, { schema: 1, skill, slug, options: { aspect: "dual" } });
  }
  file("xhs-minitools/tower/index.html", "old");
  file("xhs-minitools/sample-standalone-lamp/index.html", "standalone");
  file("xhs-minitools/artifact-collection/dist/exhibits/lamp/index.html", "artifact exhibit");
  file("video/old/.workbench/state.json", { schema: 1, skill: "scenic-history-video", tracks: { main: { status: "running" } } });
  file("video/old/output/movie.mp4");
  file("video/tower/公众号贴图/v2/cards/01.png");
  file("video/tower/公众号贴图/微信回执.json", { article_type: "newspic", media_id: "secret-media" });
  file("video/tower/公众号长文/口播稿.html", "<p>城门</p><script>alert(1)</script>");
  file("video/tower/公众号长文/微信回执.json", { article_type: "news", ok: true });
  file("video/tower/小红书主题图文/01.jpg");
  file("video/tower/小红书主题图文/小红书回执.json", { status: "draft_saved" });
  file("video/tower/小红书老照片图文/01.webp");
  file("video/tower/DECISIONS.md", "| 2026-12-27 | YouTube 老照片 Shorts | 中英双语草稿已保存 | 编辑 |\n- 小红书老照片图文草稿已保存");
  file("video/tower/youtube-drafts.json", { drafts: [
    { kind: "main", aspect: "16:9", status: "saved", metadata: { zh: true, en: true }, token: "secret-yt" },
    { kind: "archival", aspect: "16x9", status: "draft_saved", metadata: { zh: true, en: false } },
    { kind: "archival", aspect: "9x16", watermarked: false, status: "failed" },
  ] });
  const deliverables = [];
  for (const aspect of ["16x9", "9x16"]) {
    for (const mark of ["无水印", "水印版"]) file(`video/tower/output/${aspect}/正片-${mark}.mp4`);
    const video = `output/老照片-${aspect}-水印版.mp4`;
    file("video/tower-archival/" + video);
    deliverables.push({ path: video, duration: 60 });
  }
  file("video/tower-archival/render-manifest.json", { deliverables });
  const before = snapshotDirTree(root);
  const start = async () => {
    app = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: stubPath });
    const { port } = await app.listen();
    assert.notEqual(port, 18420);
    return `http://127.0.0.1:${port}`;
  };
  let origin = await start();
  const project = async (slug) => (await httpRequest(`${origin}/api/projects/${slug}?refresh=1`)).json.project;
  for (const route of ["/", "/styles.css", "/app.mjs", "/matrix.mjs", "/views/inspector.mjs", "/views/lightbox.mjs", "/views/slate.mjs"]) {
    const res = await httpGet(origin + route);
    assert.equal(res.status, 200);
    assert.match(res.headers["content-type"], route === "/" ? /html/ : route.endsWith("css") ? /css/ : /javascript/);
  }
  const old = await project("old");
  assert.equal(old.status, "running");
  assert.deepEqual(Object.keys(old.profiles), ["9x16"]);
  assert.equal(old.steps.some((s) => s.status === "blocked"), false);
  for (const [kind, slug, title, skill] of halls) {
    const p = await project(slug);
    const mt = p.cabinets.minitool;
    assert.equal(p.skill, skill);
    assert.equal(mt.collection.title, title);
    assert.equal(mt.collection.isPinned, kind === "scenic");
    assert.equal(mt.zipUsagePct, 10);
    assert.match((await httpGet(origin + mt.sandboxUrl)).body.toString(), new RegExp(kind));
    assert.equal(p.cabinets.wechatArticle.enabled, kind !== "cooking");
  }
  assert.equal((await httpGet(origin + "/sandbox/sample-standalone-lamp/")).body.toString(), "standalone");
  const tower = await project("tower");
  const cab = tower.cabinets;
  assert.equal(cab.videos.length, 6);
  assert.equal(tower.status, "archived");
  assert.ok(tower.tracksSummary.find((s) => s.id === "main").versions.every((v) => v.master && v.watermark));
  assert.deepEqual(tower.profiles["16x9"].designTokens.safe.youtubeBadge, [1740, 980, 1920, 1080]);
  assert.deepEqual(tower.profiles["16x9"].designTokens.safe.subject, [64, 108, 1856, 924]);
  assert.deepEqual(tower.profiles["16x9"].designTokens.safe.subtitle, [936, 1016]);
  assert.equal(tower.tracksSummary.find((s) => s.id === "archival").status, "ready");
  assert.equal((await httpGet(origin + cab.videos.find((v) => v.track === "archival").url)).status, 200);
  for (const post of [cab.wechatSticker, cab.wechatArticle, cab.xhsTopic, cab.xhsArchival]) {
    assert.equal(post.draftStatus, "draft_saved");
    if (!post.html) assert.equal(post.images.length, 1);
  }
  assert.deepEqual(cab.youtubeDrafts.map((v) => [v.id, v.status, v.zh, v.en]), [
    ["main-16x9", "draft_saved", true, true], ["archival-16x9", "draft_saved", true, false], ["archival-9x16", "draft_saved", true, true],
  ]);
  assert.doesNotMatch(JSON.stringify(tower), /secret-yt|secret-media/);
  assert.match((await httpGet(origin + cab.wechatArticle.html.url)).headers["content-security-policy"], /sandbox; default-src 'none'/);
  for (const rel of ["youtube-drafts.json", "公众号长文/微信回执.json", "小红书主题图文/小红书回执.json"]) {
    assert.equal((await httpGet(origin + "/api/media?root=tower&path=" + encodeURIComponent(rel))).status, 403);
  }
  assert.deepEqual(snapshotDirTree(root), before);
  const headers = { "x-workbench-csrf": app.csrfToken };
  const launch = (slug, options) => httpRequest(origin + "/api/projects/launch", { method: "POST", headers,
    json: { skill: "cooking-process-video", slug, brief: "面食", hostId: "codex", options } });
  assert.equal((await launch("dish")).status, 200);
  assert.equal((await launch("dish-2", { wechatArticle: true })).status, 200);
  assert.equal((await launch("dish-3", { wechatArticle: "false" })).status, 400);
  const state = JSON.parse(fs.readFileSync(path.join(root, "dish/.workbench/state.json")));
  assert.equal(state.options.aspect, "dual");
  assert.equal(state.options.wechatArticle, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "dish-2/.workbench/state.json"))).options.wechatArticle, true);
  assert.match(fs.readFileSync(logFile, "utf8"), /双画幅预算 ×2.*关闭公众号口播长文/);
  deliverables[1].duration = 60.01;
  file("video/tower-archival/render-manifest.json", { deliverables });
  await httpGet(origin + "/api/projects?refresh=1");
  assert.equal((await project("tower")).tracksSummary.find((s) => s.id === "archival").status, "blocked");
  await app.close();
  app = null;
  fs.renameSync(root, root + "-offline");
  fs.renameSync(tools, tools + "-offline");
  origin = await start();
  const cached = await project("tower");
  assert.equal(cached.cachedOffline, true);
  assert.equal(cached.cabinets.youtubeDrafts.length, 3);
  assert.equal(cached.cabinets.minitool.collection.isPinned, true);
  assert.equal((await project("sample-standalone-lamp")).cachedOffline, true);
});

test("SEAM-01 至 07 未出片、回执优先级、局部机检、三馆单补与模板缺失", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-seams-"));
  const video = path.join(tmp, "video");
  const tools = path.join(tmp, "xhs-minitools");
  const dataDir = path.join(tmp, "data");
  const halls = ["scenic", "artifact", "cooking"];
  const { stubPath, logFile } = createFakeOrcaStub(tmp, halls.map(kind=>path.join(tools,kind+"-collection")));
  const agentRoot = path.join(tmp, "agents");
  const template = path.join(agentRoot, "references/video-production/templates/design-tokens.json");
  const prev = { WORKBENCH_DEFAULT_ROOTS: process.env.WORKBENCH_DEFAULT_ROOTS, WORKBENCH_AGENTS_ROOT: process.env.WORKBENCH_AGENTS_ROOT };
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([{ path: video, kind: "video", external: true }, { path: tools, kind: "minitool", external: true }]);
  process.env.WORKBENCH_AGENTS_ROOT = agentRoot;
  function file(rel, data = "fixture") {
    const target = path.join(video, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof data === "string" ? data : JSON.stringify(data));
  }
  for (const kind of halls) {
    writeJson(path.join(tools, kind + "-collection", "collection.json"), { category: kind, exhibits: [] });
    file(kind + "-old/output/legacy.mp4");
  }
  for (const dir of ["tests", "shared", "node_modules"]) fs.mkdirSync(path.join(tools, dir));
  file("site/scenic.json", { aspect: "dual" });
  file("site/design-tokens-16x9.json", { subtitle: { font: "本片横版" } });
  file("object/teardown.json", { aspect: "dual" });
  file("object/youtube-drafts.json", { drafts: [
    { id: "main-16x9", receipt: { status: "draft_saved" } },
    { id: "main-16x9", title: "器物 Artifact", description: "器物说明 Object details" },
  ] });
  file("view/render-manifest.json", { profile: "artifact", views: ["9:16", "16x9"] });
  for (const aspect of ["9x16", "16x9"]) {
    file(`dish/${aspect}/render-manifest.json`, { profile: "cooking-" + aspect, canvas: { fps: 24 }, total_frames: 120 });
  }
  file("dish/16x9/output/v1/chunk-000.mp4");
  file("dish/9x16/output/v1/chunk_003_video.mp4");
  file("site/youtube-drafts.json", { drafts: ["main-16x9", "archival-16x9", "archival-9x16"].map((id) =>
    ({ id, title: "北京 | Beijing", description: "城门 City gate" })) });
  file("site/DECISIONS.md", "YouTube Studio main-16x9 草稿已保存\nYouTube archival-16x9 draft_saved\nYouTube archival-9x16 草稿已回读");
  file("site/公众号贴图/微信回执.json", { drafts: { abc: "private-id" }, pending: "draft/add" });
  file("site/公众号长文/微信回执.json", { draft_id: "older-id", verified: true });
  file("site/公众号长文/v1-abc/微信回执.json", { draft_id: "private-id", verified: false });
  file("site/公众号长文/v1-abc/manifest.json", { title: "篇名", images: [{ src: "02.png" }, { src: "01.png" }] });
  file("site/公众号长文/v1-abc/article.html", '<img src="02.png"><img src="../x.png"><img src="微信回执.json"><img src="secret.png"><img src="https://example.org/x.png">');
  for (const folder of ["公众号长文", "小红书主题图文", "小红书老照片图文"]) {
    for (const img of ["01", "02", "cover"]) file(`site/${folder}/v1-abc/${img}.png`);
    if (folder !== "公众号长文") file(`site/${folder}/v1-abc/post.json`, { title: folder, cards: [{ file: "02.png" }, { file: "01.png" }] });
  }
  file("archive/scenic.json", { aspect: "dual" });
  file("archive/render-manifest.json", { total_frames: 1860, canvas: { fps: 30 } });
  file("archive/output/archival/v1/16x9/水印版.mp4");
  file("archive/output/archival/v1/inputs.json", { plan: { total_frames: 1740, fps: 30 } });
  file("archive/output/archival/v1/9x16/水印版.mp4");
  file("archive/output/archival/v1/9x16/qc.json", { watermark_video: { nb_frames: 1710, avg_frame_rate: "30/1" } });
  file("archive/output/archival/v2/9x16/水印版.mp4");
  const app = createWorkbenchServer({ host: "127.0.0.1", dataDir, port: 0, orcaBin: stubPath });
  t.after(async () => {
    await app.close();
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const { port } = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  const project = async (slug) => (await httpRequest(base + "/api/projects/" + slug + "?refresh=1")).json.project;
  for (const slug of ["site", "object", "view", "dish"]) {
    const p = await project(slug);
    assert.equal(p.readOnlyLegacy, false);
    assert.deepEqual(Object.keys(p.profiles), ["9x16", "16x9"]);
    const wide = p.profiles["16x9"].designTokens;
    assert.deepEqual(wide.safe.leftTag, [56, 760]);
    assert.equal(wide.subtitle.size, slug === "dish" ? 36 : 42);
    if (slug === "dish") {
      assert.ok(p.cabinets.videos.every((v) => v.role === "chunk_preview"));
      assert.equal(p.status, "running");
      assert.deepEqual(wide.subtitle.xBounds, [96, 1824]);
    } else {
      assert.deepEqual(wide.subtitle.center, [960, 976]);
      assert.equal(wide.subtitle.maxWidth, 1680);
      assert.equal(wide.subtitle.maxChars, 26);
    }
  }
  writeJson(template, { "artifact-16x9": { subtitle: { font: "环境模板" } } });
  const object = await project("object");
  assert.equal(object.tracksSummary.find((s) => s.id === "youtube").status, "done");
  const partial = object.profiles["16x9"].designTokens;
  assert.equal(partial.subtitle.font, "环境模板");
  assert.equal(partial.subtitle.maxChars, 26);
  file("dish/16x9/output/v1/clean.mp4");
  assert.equal((await project("dish")).cabinets.videos.find((v) => v.role === "master").durationSec, 5);
  const site = await project("site");
  assert.equal(site.profiles["16x9"].designTokens.subtitle.font, "本片横版");
  assert.ok(site.cabinets.youtubeDrafts.every((v) => v.zh && v.en && v.status === "draft_saved"));
  assert.equal(site.tracksSummary.find((r) => r.id === "youtube").status, "done");
  assert.equal(site.cabinets.wechatSticker.draftStatus, "pending");
  assert.equal(site.cabinets.wechatArticle.draftStatus, "pending");
  assert.doesNotMatch(JSON.stringify(site), /private-id/);
  for (const key of ["wechatArticle", "xhsTopic", "xhsArchival"]) {
    assert.ok(site.cabinets[key].title);
    assert.deepEqual(site.cabinets[key].images.map((v) => v.name), ["02.png", "01.png"]);
  }
  const html = (await httpGet(base + site.cabinets.wechatArticle.html.url)).body.toString();
  assert.doesNotMatch(html, /\.\.\/|微信回执|secret|example\.org/);
  assert.equal((await httpGet(base + html.match(/src="([^"]+)"/)[1])).status, 200);
  file("site/公众号长文/v1-abc/微信回执.json", { draft_id: "private-id", verified: true, pending: "draft/get" });
  assert.equal((await project("site")).cabinets.wechatArticle.draftStatus, "pending");
  const archive = (await project("archive")).cabinets.videos;
  assert.equal(archive.find((v) => v.aspect === "16x9").durationSec, 58);
  assert.equal(archive.find((v) => v.relPath.includes("v1/9x16")).durationSec, 57);
  assert.equal(archive.find((v) => v.relPath.includes("v2")).durationSec, null);
  const before = [snapshotDirTree(video), snapshotDirTree(tools)];
  const supplement = (skill, slug) => httpRequest(base + "/api/projects/launch", {
    method: "POST", headers: { "x-workbench-csrf": app.csrfToken },
    json: { skill, brief: "独立单补小工具", mode: "direct", hostId: "codex",
      options: { supplementForLegacySlug: slug, supplementKind: "minitool" } },
  });
  for (const skill of ["scenic-history-video", "artifact-teardown-video", "cooking-process-video"]) {
    const kind = skill.split("-")[0];
    const slug = kind + "-old";
    const res = await supplement(skill, slug);
    assert.equal(res.status, 200);
    const hall = path.join(fs.realpathSync(tools), kind + "-collection");
    assert.equal(res.json.projectPath, path.join(hall, "exhibits", slug));
    assert.ok(res.json.stateDir.startsWith(dataDir + path.sep));
    assert.ok(fs.existsSync(path.join(res.json.stateDir, ".workbench", "state.json")));
    const call = fs.readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line).args).find((args) => args[1]==="launch" && args[args.indexOf("--worktree")+1]==="registered-"+path.basename(hall));
    assert.ok(call);
    assert.ok(call[call.indexOf("--prompt") + 1].includes(res.json.stateDir + "/.workbench"));
  }
  assert.equal((await supplement("scenic-history-video", "../outside")).status, 400);
  assert.deepEqual([snapshotDirTree(video), snapshotDirTree(tools)], before);
});

test("立项失败不留空壳、空壳目录可重入、非空目录仍返回409、direct模式仅匹配真实父目录与对象错误字符串化", async (t) => {
  const tmp = fixtureDir("wb-launch-regression-");
  const travelRoot = path.join(tmp, "external-drive", "travel");
  const videoRoot = path.join(tmp, "external-drive", "video");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(travelRoot, { recursive: true });
  fs.mkdirSync(videoRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  fs.mkdirSync(path.join(tmp,"foreign","travel"),{recursive:true});
  const failFlag = path.join(binDir, "fail-launch");
  const logFile = path.join(binDir, "orca-calls.jsonl");
  const stubPath = path.join(binDir, "orca-reg.cjs");
  const stubScript = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args }) + "\\n");

if (args[0] === "worktree" && args[1] === "ps") {
  console.log(JSON.stringify({ ok: true, result: { worktrees: [
    { worktreeId: "unrelated", path: ${JSON.stringify(path.join(tmp,"foreign","travel"))}, hostId:"local", isArchived:false, agents:[] },
    { worktreeId: "registered-parent", path: ${JSON.stringify(path.dirname(travelRoot))}, hostId:"local", isArchived:false, agents:[] }
  ] } }));
} else if (args[0] === "agent" && args[1] === "launch") {
  if (fs.existsSync(${JSON.stringify(failFlag)})) {
    console.log(JSON.stringify({
      ok: false,
      error: {
        code: "selector_not_found",
        message: "No matching worktree",
        data: { nextSteps: ["Check registered worktrees via orca worktree ps"] }
      }
    }));
    process.exit(1);
  }
  console.log(JSON.stringify({
    ok: true,
    result: { orcaSessionId: "orca_session_id:99991111-2222-3333-4444-555566667777", chatId: "99991111-2222-3333-4444-555566667777", itemId: 501 }
  }));
} else {
  console.log(JSON.stringify({ ok: true, result: {} }));
}
`;
  fs.writeFileSync(stubPath, stubScript, { mode: 0o755 });

  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  const prevOrca = process.env.WORKBENCH_ORCA_BIN;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([
    { path: travelRoot, kind: "travel", external: true },
    { path: videoRoot, kind: "video", external: true },
  ]);
  process.env.WORKBENCH_ORCA_BIN = stubPath;

  const app = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: stubPath });
  const addr = await app.listen();
  const baseUrl = `http://${addr.host}:${addr.port}`;
  const headers = { "x-workbench-csrf": app.csrfToken };

  t.after(async () => {
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    if (prevOrca === undefined) delete process.env.WORKBENCH_ORCA_BIN;
    else process.env.WORKBENCH_ORCA_BIN = prevOrca;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. orca 启动失败（502）时不残留空目录，error 为可读字符串，且 modelId=default 不传 --model
  fs.writeFileSync(failFlag, "1");
  const failRes = await httpRequest(`${baseUrl}/api/projects/launch`, {
    method: "POST",
    headers,
    json: {
      skill: "scenic-history-video",
      brief: "大钟寺",
      slug: "da-zhong-si",
      mode: "direct",
      hostId: "antigravity",
      modelId: "default",
    },
  });
  assert.equal(failRes.status, 502);
  assert.equal(typeof failRes.json.error, "string");
  assert.match(failRes.json.error, /selector_not_found: Check registered worktrees via orca worktree ps/);
  assert.equal(fs.existsSync(path.join(travelRoot, "da-zhong-si")), false);

  const failedCalls = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l).args);
  const failedLaunch = failedCalls.find((a) => a[0] === "agent" && a[1] === "launch");
  assert.ok(failedLaunch);
  assert.equal(failedLaunch[failedLaunch.indexOf("--worktree") + 1], "registered-parent");
  assert.equal(failedLaunch.includes("--model"), false);
  const launchPrompt = failedLaunch[failedLaunch.indexOf("--prompt") + 1];
  assert.ok(launchPrompt.includes(path.join(fs.realpathSync(travelRoot), "da-zhong-si")));

  // 2. 历史失败遗留的空壳目录（仅含 .DS_Store）可重入立项通过
  fs.unlinkSync(failFlag);
  const orphanDir = path.join(travelRoot, "da-zhong-si");
  fs.mkdirSync(orphanDir, { recursive: true });
  fs.writeFileSync(path.join(orphanDir, ".DS_Store"), "");
  const reuseRes = await httpRequest(`${baseUrl}/api/projects/launch`, {
    method: "POST",
    headers,
    json: {
      skill: "scenic-history-video",
      brief: "大钟寺",
      slug: "da-zhong-si",
      mode: "direct",
      hostId: "antigravity",
      modelId: "default",
    },
  });
  assert.equal(reuseRes.status, 200, JSON.stringify(reuseRes.json));
  const launches=fs.readFileSync(logFile,"utf8").trim().split("\n").map(l=>JSON.parse(l).args).filter(a=>a[1]==="launch");
  assert.deepEqual(launches.map(a=>a[a.indexOf("--worktree")+1]),["registered-parent","registered-parent"]);
  assert.equal(fs.existsSync(path.join(orphanDir, ".workbench", "state.json")), true);

  // 3. 含真实文件的已存在目录仍严格返回 409 与中文 message
  const realDir = path.join(travelRoot, "real-proj");
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, "notes.md"), "real content");
  const dupRes = await httpRequest(`${baseUrl}/api/projects/launch`, {
    method: "POST",
    headers,
    json: {
      skill: "scenic-history-video",
      brief: "真实项目",
      slug: "real-proj",
      mode: "pm",
      hostId: "antigravity",
    },
  });
  assert.equal(dupRes.status, 409);
  assert.equal(dupRes.json.error, "project_already_exists");
  assert.match(dupRes.json.message, /已存在/);
});

test("选型门禁「自定义指定」校验、消息防冲突与落盘闭环", async (t) => {
  const tmp = fixtureDir("wb-custom-gate-");
  const travelRoot = path.join(tmp, "travel");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(path.join(travelRoot, "projects"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const { stubPath, logFile } = createFakeOrcaStub(binDir);
  const failSendFlag = path.join(binDir, "fail-send");
  const patchedStub = fs.readFileSync(stubPath, "utf8").replace(
    'else if (args[0] === "agent" && args[1] === "send") {',
    `else if (args[0] === "agent" && args[1] === "send") {\n  if (fs.existsSync(${JSON.stringify(failSendFlag)})) { console.log(JSON.stringify({ ok: false, error: "delivery_refused" })); process.exit(1); }`,
  );
  fs.writeFileSync(stubPath, patchedStub, { mode: 0o755 });
  const projDir = path.join(travelRoot, "projects", "custom-site");
  const providerGate = {
    gateId: "gate-custom-provider",
    kind: "provider_selection",
    scope: "step1-provider",
    candidateModels: [
      { agent: "antigravity", model: "preset-should-be-ignored", providerFamily: "google", effort: "high" },
    ],
  };
  writeJson(path.join(projDir, "render-manifest.json"), { schema: 1, profile: "scenic", chunks: [] });
  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "custom-site",
    title: "自定义选型测试片",
    skill: "scenic-history-video",
    orca: { pmSessionId: "orca_session_id:22222222-3333-4444-5555-666666666666", pmChatId: "22222222-3333-4444-5555-666666666666" },
    pendingGate: providerGate,
  });

  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  const prevOrca = process.env.WORKBENCH_ORCA_BIN;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([{ path: travelRoot, kind: "travel", external: true }]);
  process.env.WORKBENCH_ORCA_BIN = stubPath;

  const app = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: stubPath });
  const addr = await app.listen();
  const baseUrl = `http://${addr.host}:${addr.port}`;
  const headers = { "x-workbench-csrf": app.csrfToken };

  t.after(async () => {
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    if (prevOrca === undefined) delete process.env.WORKBENCH_ORCA_BIN;
    else process.env.WORKBENCH_ORCA_BIN = prevOrca;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. customMode=true 且 note 为空白时返回 400 并保留 pendingGate
  const emptyCustom = await httpRequest(`${baseUrl}/api/projects/custom-site/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId: providerGate.gateId, scope: "step1-provider", action: "select_option", customMode: true, note: "   " },
  });
  assert.equal(emptyCustom.status, 400);
  assert.equal(emptyCustom.json.error, "custom_note_required");
  assert.ok(emptyCustom.json.message);
  assert.equal(JSON.parse(fs.readFileSync(path.join(projDir, ".workbench", "state.json"), "utf8")).pendingGate.scope, "step1-provider");

  // 1b. orca agent send 失败时返回 502 且 pendingGate 保持原样未丢失
  fs.writeFileSync(failSendFlag, "1");
  const failSendCustom = await httpRequest(`${baseUrl}/api/projects/custom-site/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId: providerGate.gateId, scope: "step1-provider", action: "select_option", customMode: true, note: "投递失败保留门禁测试" },
  });
  assert.equal(failSendCustom.status, 502);
  assert.equal(failSendCustom.json.ok, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(projDir, ".workbench", "state.json"), "utf8")).pendingGate, providerGate);
  assert.equal(fs.existsSync(path.join(projDir, "DECISIONS.md")), false);
  fs.unlinkSync(failSendFlag);

  // 2. customMode=true 且同时传入预设 selectedModel 时忽略预设字段，精确投递自定义消息并清空 pendingGate
  const customNote = "执笔使用 neon high，审核使用 astra 6.3 low";
  const okCustom = await httpRequest(`${baseUrl}/api/projects/custom-site/gates/decide`, {
    method: "POST",
    headers,
    json: {
      gateId: providerGate.gateId,
      scope: "step1-provider",
      action: "select_option",
      customMode: true,
      selectedModel: { agent: "antigravity", model: "preset-should-be-ignored" },
      note: customNote,
    },
  });
  assert.equal(okCustom.status, 200, JSON.stringify(okCustom.json));
  assert.equal(okCustom.json.sentToSession, true);

  const sendCalls = fs.readFileSync(logFile, "utf8").trim().split("\n")
    .map((l) => JSON.parse(l).args)
    .filter((a) => a[0] === "agent" && a[1] === "send");
  const lastProviderMsg = sendCalls.at(-1)[3];
  assert.equal(lastProviderMsg, `【自定义指定 · step1-provider】${customNote}`);
  assert.equal(lastProviderMsg.includes("preset-should-be-ignored"), false);

  const decisionsAfterProvider = fs.readFileSync(path.join(projDir, "DECISIONS.md"), "utf8");
  assert.ok(decisionsAfterProvider.includes(`【自定义指定 · step1-provider】${customNote}`));
  assert.ok(decisionsAfterProvider.includes("| custom |"));
  assert.equal(decisionsAfterProvider.includes("preset-should-be-ignored"), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(projDir, ".workbench", "state.json"), "utf8")).pendingGate, null);

  // 3. route_selection 仅传 selectedOption: "__custom__"（不显式传 customMode）同样走自定义校验与分支
  const routeGate = {
    gateId: "gate-custom-route",
    kind: "route_selection",
    scope: "step1-route",
    routeOptions: [{ id: "route-a", title: "预设路线A", summary: "常规讲法" }],
  };
  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "custom-site",
    title: "自定义选型测试片",
    skill: "scenic-history-video",
    orca: { pmSessionId: "orca_session_id:22222222-3333-4444-5555-666666666666", pmChatId: "22222222-3333-4444-5555-666666666666" },
    pendingGate: routeGate,
  });
  await httpGet(`${baseUrl}/api/projects?refresh=1`);

  const emptyRouteCustom = await httpRequest(`${baseUrl}/api/projects/custom-site/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId: routeGate.gateId, scope: "step1-route", action: "select_option", selectedOption: "__custom__", note: "" },
  });
  assert.equal(emptyRouteCustom.status, 400);
  assert.equal(emptyRouteCustom.json.error, "custom_note_required");
  assert.equal(JSON.parse(fs.readFileSync(path.join(projDir, ".workbench", "state.json"), "utf8")).pendingGate.scope, "step1-route");

  const routeNote = "从空间结构切入，重点讲声音共振";
  const okRouteCustom = await httpRequest(`${baseUrl}/api/projects/custom-site/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId: routeGate.gateId, scope: "step1-route", action: "select_option", selectedOption: "__custom__", note: routeNote },
  });
  assert.equal(okRouteCustom.status, 200, JSON.stringify(okRouteCustom.json));
  const sendCallsAfterRoute = fs.readFileSync(logFile, "utf8").trim().split("\n")
    .map((l) => JSON.parse(l).args)
    .filter((a) => a[0] === "agent" && a[1] === "send");
  const lastRouteMsg = sendCallsAfterRoute.at(-1)[3];
  assert.equal(lastRouteMsg, `【自定义指定 · step1-route】${routeNote}`);
  assert.equal(lastRouteMsg.includes("__custom__"), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(projDir, ".workbench", "state.json"), "utf8")).pendingGate, null);

  const selectEvents = fs.readFileSync(path.join(projDir, ".workbench", "events.jsonl"), "utf8")
    .trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((ev) => ev.kind === "select_option");
  assert.equal(selectEvents.length, 2);
  assert.ok(selectEvents.every((ev) => ev.payload?.customMode === true));
  assert.equal("selectedModel" in selectEvents[0].payload, false);
  assert.equal("selectedOption" in selectEvents[1].payload, false);
});

test("门禁打回状态切换闭环、分段旧签名抑制与 CSRF 跨重启持久化", async (t) => {
  const tmp = fixtureDir("wb-reject-csrf-");
  const travelRoot = path.join(tmp, "travel");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(path.join(travelRoot, "projects"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const { stubPath } = createFakeOrcaStub(binDir);
  const failSendFlag = path.join(binDir, "fail-send");
  const patchedStub = fs.readFileSync(stubPath, "utf8").replace(
    'else if (args[0] === "agent" && args[1] === "send") {',
    `else if (args[0] === "agent" && args[1] === "send") {\n  if (fs.existsSync(${JSON.stringify(failSendFlag)})) { console.log(JSON.stringify({ ok: false, error: "delivery_refused" })); process.exit(1); }`,
  );
  fs.writeFileSync(stubPath, patchedStub, { mode: 0o755 });

  const projDir = path.join(travelRoot, "projects", "rework-site");
  const sigV1 = "1".repeat(64);
  const sigV2 = "2".repeat(64);
  writeJson(path.join(projDir, "render-manifest.json"), {
    schema: 1,
    profile: "scenic",
    chunks: [{ id: "C01", state: "rendered", signature: sigV1 }],
  });
  writeJson(path.join(projDir, "reviews", "C01-independent.json"), {
    scope: "C01",
    role: "independent",
    decision: "APPROVED",
    signature: sigV1,
  });
  const initGate = {
    gateId: "gate-rework-voice",
    kind: "engine_approval",
    scope: "voice",
    signature: sigV1,
    title: "Step 2 · 口播配音待拍板",
  };
  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "rework-site",
    title: "打回返修测试片",
    skill: "scenic-history-video",
    orca: { pmSessionId: "orca_session_id:33333333-4444-5555-6666-777777777777", pmChatId: "33333333-4444-5555-6666-777777777777" },
    pendingGate: initGate,
  });

  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  const prevOrca = process.env.WORKBENCH_ORCA_BIN;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([{ path: travelRoot, kind: "travel", external: true }]);
  process.env.WORKBENCH_ORCA_BIN = stubPath;

  let app = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: stubPath });
  let addr = await app.listen();
  let baseUrl = `http://${addr.host}:${addr.port}`;
  const firstCsrf = app.csrfToken;

  t.after(async () => {
    await app?.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    if (prevOrca === undefined) delete process.env.WORKBENCH_ORCA_BIN;
    else process.env.WORKBENCH_ORCA_BIN = prevOrca;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 校验 CSRF 持久化文件存在且权限为 0600
  const csrfFile = path.join(dataDir, "csrf-token");
  assert.equal(fs.existsSync(csrfFile), true);
  assert.match(firstCsrf, /^[0-9a-f]{48}$/);
  assert.equal(fs.readFileSync(csrfFile, "utf8").trim(), firstCsrf);
  assert.equal(fs.statSync(csrfFile).mode & 0o777, 0o600);

  const headers = { "x-workbench-csrf": firstCsrf };

  // 1. 打回意见为空返回 400 且带中文提示
  const emptyReject = await httpRequest(`${baseUrl}/api/projects/rework-site/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId: initGate.gateId, signature:sigV1, scope: "voice", action: "reject", note: "   " },
  });
  assert.equal(emptyReject.status, 400);
  assert.equal(emptyReject.json.error, "reject_note_required");
  assert.ok(emptyReject.json.message);

  // 2. orca agent send 失败返回 502 且 pendingGate 保持原样不丢失
  fs.writeFileSync(failSendFlag, "1");
  const failReject = await httpRequest(`${baseUrl}/api/projects/rework-site/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId: initGate.gateId, signature:sigV1, scope: "voice", action: "reject", note: "第三句语气过快" },
  });
  assert.equal(failReject.status, 502);
  assert.equal(failReject.json.ok, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(projDir, ".workbench", "state.json"), "utf8")).pendingGate, initGate);
  assert.equal(fs.existsSync(path.join(projDir, "DECISIONS.md")), false);
  fs.unlinkSync(failSendFlag);

  // 3. 预热 1500ms 扫描缓存后立即打回 wbState.pendingGate，验证无 ?refresh=1 的紧邻 GET 不返回旧缓存
  const warmBoot = await httpRequest(`${baseUrl}/api/bootstrap`);
  assert.equal(warmBoot.status, 200);
  const voiceNote = "第三句语气过快，停顿加长半拍";
  const okRejectVoice = await httpRequest(`${baseUrl}/api/projects/rework-site/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId: initGate.gateId, signature:sigV1, scope: "voice", action: "reject", note: voiceNote },
  });
  assert.equal(okRejectVoice.status, 200);
  // 不带 ?refresh=1 立刻读取详情与列表，确保旧缓存已在写返回前失效
  // 注意：本夹具存在独立审已过但未签的 C01，因此此处会直接从 voice 切换为新浮现的 C01，而不应残留已打回的 voice 门禁
  const stateAfterVoice = JSON.parse(fs.readFileSync(path.join(projDir, ".workbench", "state.json"), "utf8"));
  assert.equal(stateAfterVoice.pendingGate, null);
  assert.equal(stateAfterVoice.status, "running");
  assert.equal(stateAfterVoice.lastRejectedGate.note, voiceNote);
  assert.equal(stateAfterVoice.rejectedScopes.voice.signature, sigV1);
  assert.ok(fs.readFileSync(path.join(projDir, "DECISIONS.md"), "utf8").includes(voiceNote));

  // 4. 无 pendingGate 时独立审通过的 C01 自动浮现；打回后同签名旧分段不再死灰复燃
  const detailImmediateVoice = (await httpRequest(`${baseUrl}/api/projects/rework-site`)).json.project;
  assert.equal(detailImmediateVoice.pendingGates.some((g) => g.scope === "voice"), false);
  const detailWithC01 = (await httpRequest(`${baseUrl}/api/projects/rework-site?refresh=1`)).json.project;
  assert.equal(detailWithC01.pendingGates.length, 1);
  assert.equal(detailWithC01.pendingGates[0].scope, "C01");
  assert.equal(detailWithC01.status, "needs_user");
  assert.equal(detailWithC01.lastRejectedGate, null);

  // 再次预热 1500ms 缓存，打回 C01 后立刻发起无 ?refresh=1 的 GET 详情与列表
  assert.equal((await httpRequest(`${baseUrl}/api/bootstrap`)).status, 200);
  const c01Note = "C01 第 120 帧字幕遮挡主体";
  const okRejectC01 = await httpRequest(`${baseUrl}/api/projects/rework-site/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId: "gate-rework-site-C01", signature:sigV1, scope: "C01", action: "reject", note: c01Note },
  });
  assert.equal(okRejectC01.status, 200);

  const detailAfterC01 = (await httpRequest(`${baseUrl}/api/projects/rework-site`)).json.project;
  const listAfterC01 = (await httpRequest(`${baseUrl}/api/projects`)).json.projects.find((p) => p.slug === "rework-site");
  assert.equal(detailAfterC01.pendingGates.length, 0);
  assert.equal(detailAfterC01.status, "running");
  assert.equal(detailAfterC01.lastRejectedGate.note, c01Note);
  assert.equal(detailAfterC01.lastRejectedGate.scope, "C01");
  assert.equal(listAfterC01.pendingGatesCount, 0);
  assert.equal(listAfterC01.status, "running");

  // 5. 分段重渲产生新 signature 后，门禁重新浮现为 needs_user 且 lastRejectedGate 自动让位
  writeJson(path.join(projDir, "render-manifest.json"), {
    schema: 1,
    profile: "scenic",
    chunks: [{ id: "C01", state: "rendered", signature: sigV2 }],
  });
  const detailReappeared = (await httpRequest(`${baseUrl}/api/projects/rework-site?refresh=1`)).json.project;
  assert.equal(detailReappeared.pendingGates.length, 1);
  assert.equal(detailReappeared.pendingGates[0].scope, "C01");
  assert.equal(detailReappeared.pendingGates[0].signature, sigV2);
  assert.equal(detailReappeared.status, "needs_user");
  assert.equal(detailReappeared.lastRejectedGate, null);

  // 6. 重启同一 dataDir 实例，原 CSRF token 仍有效；缺失或错误 token 仍返回 403 csrf_invalid
  await app.close();
  app = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: stubPath });
  addr = await app.listen();
  baseUrl = `http://${addr.host}:${addr.port}`;
  assert.equal(app.csrfToken, firstCsrf);

  const missingCsrf = await httpRequest(`${baseUrl}/api/projects/rework-site/gates/decide`, {
    method: "POST",
    json: { scope: "C01", gateId:"gate-rework-site-C01", signature:sigV2, action:"approve" },
  });
  assert.equal(missingCsrf.status, 403);
  assert.equal(missingCsrf.json.error, "csrf_invalid");

  const wrongCsrf = await httpRequest(`${baseUrl}/api/projects/rework-site/gates/decide`, {
    method: "POST",
    headers: { "x-workbench-csrf": "0".repeat(48) },
    json: { scope: "C01", gateId:"gate-rework-site-C01", signature:sigV2, action:"approve" },
  });
  assert.equal(wrongCsrf.status, 403);
  assert.equal(wrongCsrf.json.error, "csrf_invalid");

  const okAfterRestart = await httpRequest(`${baseUrl}/api/projects/rework-site/gates/decide`, {
    method: "POST",
    headers: { "x-workbench-csrf": firstCsrf },
    json: { scope: "C01", gateId:"gate-rework-site-C01", signature:sigV2, action:"approve" },
  });
  assert.equal(okAfterRestart.status, 200, JSON.stringify(okAfterRestart.json));
  assert.equal(JSON.parse(fs.readFileSync(path.join(projDir, ".workbench", "state.json"), "utf8")).lastRejectedGate, null);
});

test("局域网动态白名单、本机免密、口令/扫码 30 天免登、限流与重置吊销", async (t) => {
  const tmp = fixtureDir("wb-lan-auth-");
  const videoRoot = path.join(tmp, "video");
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(videoRoot, { recursive: true });
  const { stubPath } = createFakeOrcaStub(tmp);

  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  const prevCode = process.env.WORKBENCH_ACCESS_CODE;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([{ path: videoRoot, kind: "video", external: false }]);
  delete process.env.WORKBENCH_ACCESS_CODE;

  // 非法外部监听地址仍必须拒绝
  assert.throws(() => createWorkbenchServer({ dataDir, host: "203.0.113.99", port: 0, orcaBin: stubPath }));

  const app = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: stubPath, allowLan: true });
  const addr = await app.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    if (prevCode === undefined) delete process.env.WORKBENCH_ACCESS_CODE;
    else process.env.WORKBENCH_ACCESS_CODE = prevCode;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const endpoints = buildLanEndpoints(addr.port);
  const { preferredMdns } = getLocalHostnames();
  const lanIpEp = endpoints.find((ep) => ep.kind === "ipv4" && !ep.linkLocal);
  const lanHost = lanIpEp ? new URL(lanIpEp.url).host : `localhost:${addr.port}`;
  const mdnsHost = preferredMdns ? `${preferredMdns}:${addr.port}` : lanHost;

  // 1. 陌生域名、畸形 Host 与带 %zone 的非白名单 Host 均不得抛 500；动态网卡 IP 与 .local 主机名通过白名单
  const evilRes = await httpRequest(`${baseUrl}/api/auth/status`, { headers: { Host: `evil.example.com:${addr.port}` } });
  assert.equal(evilRes.status, 403);
  assert.equal(evilRes.json.error, "origin_forbidden");

  const malformedHostRes = await httpRequest(`${baseUrl}/api/auth/status`, { headers: { Host: `bad host:${addr.port}` } });
  assert.equal(malformedHostRes.status, 403);
  assert.equal(malformedHostRes.json.error, "origin_forbidden");

  const zoneHostRes = await httpRequest(`${baseUrl}/api/auth/status`, { headers: { Host: `[fe80::1%en0]:${addr.port}` } });
  assert.ok([200, 403].includes(zoneHostRes.status), `unexpected status ${zoneHostRes.status} for %zone IPv6 Host`);
  if (zoneHostRes.status === 403) assert.equal(zoneHostRes.json.error, "origin_forbidden");

  const evilOriginRes = await httpRequest(`${baseUrl}/api/auth/status`, {
    headers: { Host: `127.0.0.1:${addr.port}`, Origin: "http://evil.example.com" },
  });
  assert.equal(evilOriginRes.status, 403);

  const mdnsStatus = await httpRequest(`${baseUrl}/api/auth/status`, { headers: { Host: mdnsHost } });
  assert.equal(mdnsStatus.status, 200);
  assert.equal(mdnsStatus.json.authenticated, false);
  assert.equal(mdnsStatus.json.isLoopback, false);
  assert.equal(mdnsStatus.json.lanEnabled, true);

  const ipStatus = await httpRequest(`${baseUrl}/api/auth/status`, {
    headers: { Host: lanHost, Origin: `http://${lanHost}` },
  });
  assert.equal(ipStatus.status, 200);
  assert.equal(ipStatus.json.authenticated, false);

  // 2. 本机 127.0.0.1 直连免密，且 lan-info 返回 accessCode、endpoints 与有效 SVG 二维码
  const localBoot = await httpRequest(`${baseUrl}/api/bootstrap`);
  assert.equal(localBoot.status, 200);
  assert.equal(localBoot.json.lanEnabled, true);

  const localLanInfo = await httpRequest(`${baseUrl}/api/lan-info`);
  assert.equal(localLanInfo.status, 200);
  assert.equal(localLanInfo.json.isLoopback, true);
  assert.match(localLanInfo.json.accessCode, /^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/);
  assert.ok(Array.isArray(localLanInfo.json.endpoints) && localLanInfo.json.endpoints.length >= 1);
  // endpoints 不得包含虚拟隧道网卡或 198.18.0.0/15 Fake-IP 地址
  for (const ep of localLanInfo.json.endpoints) {
    assert.equal(/^(utun|tun|tap|ppp|awdl|llw|gif|stf)/i.test(ep.iface || ""), false, `unexpected virtual iface: ${ep.iface}`);
    const epHost = new URL(ep.url).hostname;
    assert.equal(epHost.startsWith("198.18.") || epHost.startsWith("198.19."), false, `unexpected fake-ip endpoint: ${ep.url}`);
  }
  assert.match(localLanInfo.json.qrSvg, /^<svg[\s\S]*<path[\s\S]*<\/svg>$/);
  assert.ok(localLanInfo.json.qrLoginUrl.includes("/api/auth/qr-login?ticket="));

  // 持久化文件权限为 0600
  const authFile = path.join(dataDir, "lan-auth.json");
  assert.equal(fs.existsSync(authFile), true);
  assert.equal(fs.statSync(authFile).mode & 0o777, 0o600);

  // 伪造恶意 base 参数时绝不生成钓鱼二维码链接
  const safeQrInfo = await httpRequest(`${baseUrl}/api/lan-info?base=${encodeURIComponent("http://evil.example.com:9999")}`);
  assert.equal(safeQrInfo.status, 200);
  assert.equal(safeQrInfo.json.qrLoginUrl.includes("evil.example.com"), false);

  // 3. 外部请求未登录时：静态首页与 /api/auth/status 返回 200，其余 /api/* 返回 401 auth_required
  const homeRes = await httpGet(`${baseUrl}/`, { Host: lanHost });
  assert.equal(homeRes.status, 200);
  for (const protectedPath of ["/api/bootstrap", "/api/projects", "/api/media?root=x&path=y", "/api/events", "/api/lan-info"]) {
    const r = await httpRequest(`${baseUrl}${protectedPath}`, { headers: { Host: lanHost } });
    assert.equal(r.status, 401, `expected 401 for ${protectedPath}`);
    assert.equal(r.json.error, "auth_required");
  }

  // 4. 错误口令 401，连续第 8 次失败返回 429 too_many_attempts
  const extHeaders = { Host: lanHost, "x-workbench-csrf": mdnsStatus.json.csrfToken };
  for (let i = 1; i <= 7; i++) {
    const bad = await httpRequest(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: extHeaders,
      json: { accessCode: "BAD0-CODE-0000" },
    });
    assert.equal(bad.status, 401, `attempt ${i}`);
    assert.equal(bad.json.error, "invalid_access_code");
  }
  const rateLimited = await httpRequest(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: extHeaders,
    json: { accessCode: "BAD0-CODE-0000" },
  });
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.json.error, "too_many_attempts");

  // 5. 一次性扫码票据首次 302 签发 Cookie，第二次重放重定向 expired 且不再签发 Cookie
  const qrUrl = new URL(localLanInfo.json.qrLoginUrl);
  const qrFirst = await httpGet(`${baseUrl}${qrUrl.pathname}${qrUrl.search}`, { Host: mdnsHost });
  assert.equal(qrFirst.status, 302);
  assert.equal(qrFirst.headers.location, "/");
  const qrSetCookie = String(qrFirst.headers["set-cookie"] || "");
  assert.match(qrSetCookie, /wb_session=v1\./);
  assert.match(qrSetCookie, /Max-Age=2592000/);
  assert.match(qrSetCookie, /HttpOnly/);
  assert.match(qrSetCookie, /SameSite=Lax/);
  const qrCookiePair = qrSetCookie.split(";")[0];

  const qrReplay = await httpGet(`${baseUrl}${qrUrl.pathname}${qrUrl.search}`, { Host: mdnsHost });
  assert.equal(qrReplay.status, 302);
  assert.equal(qrReplay.headers.location, "/?qr_error=expired");
  assert.equal(qrReplay.headers["set-cookie"], undefined);

  // 携扫码 Cookie 外部访问 /api/projects 返回 200；外部查 /api/lan-info 不泄露口令；调 rotate 返回 403
  const extProjects = await httpRequest(`${baseUrl}/api/projects`, { headers: { Host: mdnsHost, Cookie: qrCookiePair } });
  assert.equal(extProjects.status, 200);

  const lanDir = path.join(videoRoot, "projects", "lan-demo");
  const privateSid = "orca_session_id:89abcdef-0123-4567-89ab-0123456789ab";
  writeJson(path.join(lanDir, ".workbench", "state.json"), {
    schema: 1, slug: "lan-demo", skill: "artifact-teardown-video", orca: { sessionId: privateSid },
    pendingGate:{scope:"budget",kind:"provider_selection",artifacts:[{relPath:"a.md",receiptId:"private-art",context:{prompt:"private-prompt"}}],
      candidateModels:[{agent:"codex",model:"model-a",context:{prompt:"private-choice"}}],routeOptions:[{id:"A",title:"方案",receiptId:"private-route"}]},
    lastRejectedGate:{scope:"cover",note:"private-note",context:{prompt:"private-nested"}},
    budgets:{paidCalls:[{requestId:"private-paid"}],video:{limit:20,receiptId:"private-budget"}},
    agents: [{ role:"审核", lastAssistantText:"private-demo", context:{prompt:"private-2"}, receiptId:"private-3" }],
  });
  fs.writeFileSync(path.join(lanDir, "HANDOFF.md"), "- 本地私有回执");
  const lanHeaders = { Host: mdnsHost, Cookie: qrCookiePair };
  const detail = await httpRequest(`${baseUrl}/api/projects/lan-demo?refresh=1&withMessages=1`, { headers: lanHeaders });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.project.usage.sessions[0].calls, null);
  assert.equal(detail.json.project.pendingGates[0].artifacts[0].relPath,"a.md");
  assert.equal(detail.json.project.pendingGates[0].candidateModels[0].model,"model-a");
  assert.equal(detail.json.project.pendingGates[0].routeOptions[0].title,"方案");
  for (const data of [detail.json, (await httpRequest(baseUrl+"/api/projects", {headers:lanHeaders})).json]) {
    assert.doesNotMatch(JSON.stringify(data), /本地私有回执|stub ready|orca_session_id:89abcdef|private-demo|private-2|private-3|private-note|private-nested|private-paid|private-budget|private-art|private-prompt|private-choice|private-route/);
  }
  for (const url of ["/api/projects/lan-demo/messages", "/api/doc?root=lan-demo&path=HANDOFF.md", "/api/media?root=lan-demo&path=HANDOFF.md"]) {
    assert.equal((await httpRequest(baseUrl + url, { headers: lanHeaders })).status, 403);
  }
  const denied = await httpRequest(`${baseUrl}/api/projects/lan-demo/work/dispatch`, {
    method: "POST", headers: { ...lanHeaders, "x-workbench-csrf": app.csrfToken }, json: {},
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, "loopback_only");

  const extLanInfo = await httpRequest(`${baseUrl}/api/lan-info`, { headers: { Host: mdnsHost, Cookie: qrCookiePair } });
  assert.equal(extLanInfo.status, 200);
  assert.equal(extLanInfo.json.isLoopback, false);
  assert.equal("accessCode" in extLanInfo.json, false);
  assert.equal("qrLoginUrl" in extLanInfo.json, false);
  assert.equal("qrSvg" in extLanInfo.json, false);

  const extRotate = await httpRequest(`${baseUrl}/api/lan-info/rotate`, {
    method: "POST",
    headers: { Host: mdnsHost, Cookie: qrCookiePair, "x-workbench-csrf": mdnsStatus.json.csrfToken },
    json: {},
  });
  assert.equal(extRotate.status, 403);
  assert.equal(extRotate.json.error, "loopback_only");

  // 6. 另一实例测试正确口令（含小写无横线）登录 + 本机重置口令使旧 Cookie 立即失效
  const tmp2 = fixtureDir("wb-lan-rotate-");
  const app2 = createWorkbenchServer({ dataDir: tmp2, host: "127.0.0.1", port: 0, orcaBin: stubPath, allowLan: true });
  const addr2 = await app2.listen();
  const base2 = `http://127.0.0.1:${addr2.port}`;
  try {
    const info2 = (await httpRequest(`${base2}/api/lan-info`)).json;
    const loweredCode = info2.accessCode.toLowerCase().replaceAll("-", "");
    const status2 = (await httpRequest(`${base2}/api/auth/status`, { headers: { Host: `localhost:${addr2.port}` } })).json;
    const loginOk = await httpRequest(`${base2}/api/auth/login`, {
      method: "POST",
      headers: {
        Host: `localhost:${addr2.port}`,
        "x-workbench-csrf": status2.csrfToken,
        "x-forwarded-for": "192.0.2.55",
      },
      json: { accessCode: loweredCode },
    });
    assert.equal(loginOk.status, 200);
    const cookie2 = String(loginOk.headers["set-cookie"] || "").split(";")[0];
    assert.match(String(loginOk.headers["set-cookie"] || ""), /Max-Age=2592000/);

    const okBeforeRotate = await httpRequest(`${base2}/api/projects`, {
      headers: { Host: `localhost:${addr2.port}`, Cookie: cookie2, "x-forwarded-for": "192.0.2.55" },
    });
    assert.equal(okBeforeRotate.status, 200);

    // 本机直连重置口令后，旧设备 Cookie 立即失效
    const rotated = await httpRequest(`${base2}/api/lan-info/rotate`, {
      method: "POST",
      headers: { "x-workbench-csrf": app2.csrfToken },
      json: {},
    });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.json.accessCode, info2.accessCode);

    const revoked = await httpRequest(`${base2}/api/projects`, {
      headers: { Host: `localhost:${addr2.port}`, Cookie: cookie2, "x-forwarded-for": "192.0.2.55" },
    });
    assert.equal(revoked.status, 401);
    assert.equal(revoked.json.error, "auth_required");
  } finally {
    await app2.close();
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test("文稿排版阅读页 /api/doc、本机应用打开 /api/open-local 与 processDocs 只读扫描", async (t) => {
  const tmp = fixtureDir("wb-doc-viewer-");
  const travelRoot = path.join(tmp, "travel");
  const videoRoot = path.join(tmp, "video");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(path.join(travelRoot, "projects"), { recursive: true });
  fs.mkdirSync(videoRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const { stubPath } = createFakeOrcaStub(binDir);
  const openLogFile = path.join(binDir, "open-calls.jsonl");
  const fakeOpenPath = path.join(binDir, "fake-open.cjs");
  fs.writeFileSync(
    fakeOpenPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(openLogFile)}, JSON.stringify({ args: process.argv.slice(2) }) + "\\n");
`,
    { mode: 0o755 },
  );

  // 现代项目夹具：含多种 Markdown 语法、XSS 注入、相对图片、相对文稿、内部派单提示词与敏感文件
  const siteDir = path.join(travelRoot, "projects", "sample-bell-tower");
  fs.mkdirSync(path.join(siteDir, "research", "pd-previews"), { recursive: true });
  fs.mkdirSync(path.join(siteDir, "reviews"), { recursive: true });
  writeJson(path.join(siteDir, "render-manifest.json"), { schema: 1, profile: "scenic", chunks: [] });
  writeJson(path.join(siteDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "sample-bell-tower",
    title: "古钟楼测试片",
    skill: "scenic-history-video",
  });
  const mdPath = path.join(siteDir, "口播正文-v1.md");
  const richMd = [
    "# 古钟楼口播正文",
    "",
    "<!-- 内部注释应当被剥离 -->",
    "",
    "这是一段包含 **加粗**、*斜体*、~~删除~~ 与 `行内代码` 的文字。",
    "",
    "| 镜号 | 画面 | 时长 |",
    "| --- | :---: | ---: |",
    "| C01 | 钟楼全景 | 12s |",
    "",
    "> 引用资料来自档案记载",
    "",
    "- [x] 完成考据",
    "- [ ] 完成配音",
    "",
    "```html",
    "<!-- 代码块里的注释应转义保留 -->",
    "<script>console.log('escaped')</script>",
    "```",
    "",
    "![细节预览](research/pd-previews/C09-detail.jpg)",
    "[资料笔记](research/资料笔记.md)",
    "[外部参考](https://example.org/doc)",
    "[危险链接](javascript:alert(1))",
    "",
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(2)>",
    "",
    "---",
  ].join("\n");
  fs.writeFileSync(mdPath, richMd, "utf8");
  fs.writeFileSync(path.join(siteDir, "plain-note.txt"), "第一行\n<script>alert(9)</script>", "utf8");
  fs.writeFileSync(path.join(siteDir, "research", "资料笔记.md"), "# 资料笔记\n内容", "utf8");
  fs.writeFileSync(path.join(siteDir, "research", "SHOT_SPECS-v1.json"), '{"shots":[{"id":"S01","note":"<script>x</script>"}]}', "utf8");
  fs.writeFileSync(path.join(siteDir, "research", "broken.json"), '{bad json <tag>', "utf8");
  fs.mkdirSync(path.join(siteDir, "公众号贴图"), { recursive: true });
  fs.writeFileSync(path.join(siteDir, "公众号贴图", "微信回执.json"), JSON.stringify({ draft_id: "d-nested" }), "utf8");
  fs.writeFileSync(path.join(siteDir, "youtube-drafts.json"), JSON.stringify({ token: "yt-secret" }), "utf8");
  fs.mkdirSync(path.join(siteDir, ".workbench"), { recursive: true });
  fs.writeFileSync(path.join(siteDir, ".workbench", "state.json"), JSON.stringify({ schema: 1, slug: "sample-bell-tower", title: "测试钟楼", skill: "scenic-history-video" }), "utf8");
  fs.writeFileSync(path.join(siteDir, "research", "pd-previews", "C09-detail.jpg"), Buffer.from("fake-jpg"));
  fs.writeFileSync(path.join(siteDir, "reviews", "审核记录-资料阶段.md"), "# 审核记录\n通过", "utf8");
  fs.writeFileSync(path.join(siteDir, "_orca_spec_step1.md"), "internal prompt", "utf8");
  fs.writeFileSync(path.join(siteDir, "secret-notes.md"), "sensitive", "utf8");
  fs.writeFileSync(path.join(siteDir, ".env"), "SECRET=1", "utf8");
  fs.writeFileSync(path.join(siteDir, "微信回执.json"), JSON.stringify({ draft_id: "d1" }), "utf8");
  fs.writeFileSync(path.join(siteDir, "run.sh"), "#!/bin/sh\necho hi", "utf8");
  fs.writeFileSync(path.join(siteDir, "tool.mjs"), "export default 1;", "utf8");
  fs.mkdirSync(path.join(siteDir, "fake.app"), { recursive: true });
  fs.writeFileSync(path.join(siteDir, "big.md"), "a".repeat(5 * 1024 * 1024 + 10), "utf8");

  // 关联 -archival 目录
  const archivalDir = path.join(travelRoot, "projects", "sample-bell-tower-archival");
  fs.mkdirSync(archivalDir, { recursive: true });
  writeJson(path.join(archivalDir, "archival.json"), { city: "测试", shots: [] });
  fs.writeFileSync(path.join(archivalDir, "选片清单.md"), "# 选片\n列表", "utf8");

  // 历史旧片只读校验夹具
  const legacyDir = path.join(videoRoot, "old-yucong");
  fs.mkdirSync(path.join(legacyDir, "output"), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "output", "yucong-v1.mp4"), Buffer.from("legacy-video"));
  fs.writeFileSync(path.join(legacyDir, "发布稿.md"), "# 旧片发布稿", "utf8");
  const legacyBefore = snapshotDirTree(legacyDir);

  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  const prevCode = process.env.WORKBENCH_ACCESS_CODE;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([
    { path: travelRoot, kind: "travel", external: true },
    { path: videoRoot, kind: "video", external: false },
  ]);
  delete process.env.WORKBENCH_ACCESS_CODE;

  const app = createWorkbenchServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    orcaBin: stubPath,
    openBin: fakeOpenPath,
    allowLan: true,
  });
  const addr = await app.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    if (prevCode === undefined) delete process.env.WORKBENCH_ACCESS_CODE;
    else process.env.WORKBENCH_ACCESS_CODE = prevCode;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. /api/doc 排版渲染、表格、代码块、相对图片/文稿重写与 XSS 防护
  const docUrl = `${baseUrl}/api/doc?root=sample-bell-tower&path=${encodeURIComponent("口播正文-v1.md")}`;
  const docRes = await httpGet(docUrl);
  assert.equal(docRes.status, 200);
  assert.equal(docRes.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(docRes.headers["content-disposition"], "inline");
  assert.match(docRes.headers["content-security-policy"], /script-src 'self'/);
  assert.doesNotMatch(docRes.headers["content-security-policy"], /script-src[^;]*'unsafe-inline'/);
  const html = docRes.body.toString("utf8");
  assert.match(html, /data-loopback="1"/);
  assert.match(html, /id="docOpenLocalBtn"/);
  assert.match(html, /<table class="wb-doc-table">/);
  assert.match(html, /style="text-align:center"/);
  assert.match(html, /style="text-align:right"/);
  assert.match(html, /<pre class="wb-doc-code"><code class="language-html">/);
  assert.match(html, /<blockquote class="wb-doc-blockquote">/);
  assert.match(html, /type="checkbox" disabled checked/);
  assert.match(html, /src="\/api\/media\?root=sample-bell-tower&amp;path=research%2Fpd-previews%2FC09-detail\.jpg"/);
  assert.match(html, /href="\/api\/doc\?root=sample-bell-tower&amp;path=research%2F%E8%B5%84%E6%96%99%E7%AC%94%E8%AE%B0\.md"/);
  assert.match(html, /href="https:\/\/example\.org\/doc" target="_blank" rel="noopener noreferrer"/);
  assert.equal(html.includes("<script>alert(1)</script>"), false);
  assert.equal(html.includes("<img src=x onerror=alert(2)>"), false);
  assert.equal(html.includes("href=\"javascript:"), false);
  const renderedMatch = html.match(/<article id="docRenderedView"[^>]*>([\s\S]*?)<\/article>/);
  assert.ok(renderedMatch);
  const renderedPart = renderedMatch[1];
  assert.equal(renderedPart.includes("内部注释应当被剥离"), false);
  assert.ok(renderedPart.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(renderedPart.includes("&lt;img src=x onerror=alert(2)&gt;"));
  assert.ok(renderedPart.includes("&lt;!-- 代码块里的注释应转义保留 --&gt;"));
  const rawMatch = html.match(/<pre id="docRawSource"[^>]*>([\s\S]*?)<\/pre>/);
  assert.ok(rawMatch);
  assert.ok(rawMatch[1].includes("&lt;!-- 内部注释应当被剥离 --&gt;"));
  // 确保阅读页无内联 script 标签，仅引用外部模块脚本
  const scriptTags = html.match(/<script\b[^>]*>/gi) || [];
  assert.deepEqual(scriptTags, ['<script type="module" src="/views/doc-page.mjs">']);

  // 1b. 纯文本后缀直接展示 <pre id="docRawSource"> 并转义
  const txtRes = await httpGet(`${baseUrl}/api/doc?root=sample-bell-tower&path=plain-note.txt`);
  assert.equal(txtRes.status, 200);
  const txtHtml = txtRes.body.toString("utf8");
  assert.equal(txtHtml.includes('id="docRenderedView"'), false);
  assert.ok(txtHtml.includes("&lt;script&gt;alert(9)&lt;/script&gt;"));

  // 1c. /api/media 对 .md 返回 text/plain 避免触发下载
  const rawMdRes = await httpGet(`${baseUrl}/api/media?root=sample-bell-tower&path=${encodeURIComponent("口播正文-v1.md")}`);
  assert.equal(rawMdRes.status, 200);
  assert.equal(rawMdRes.headers["content-type"], "text/plain; charset=utf-8");

  // 1d. 安全工程 JSON 返回 200 并以 2 空格美化缩进与代码块展示，非严格 JSON 原样转义
  const jsonDocRes = await httpGet(`${baseUrl}/api/doc?root=sample-bell-tower&path=${encodeURIComponent("research/SHOT_SPECS-v1.json")}`);
  assert.equal(jsonDocRes.status, 200);
  assert.equal(jsonDocRes.headers["content-type"], "text/html; charset=utf-8");
  const jsonDocHtml = jsonDocRes.body.toString("utf8");
  assert.match(jsonDocHtml, /<pre id="docRawSource" class="wb-doc-code"><code class="language-json">/);
  assert.ok(jsonDocHtml.includes('{\n  &quot;shots&quot;: ['));
  assert.ok(jsonDocHtml.includes("&lt;script&gt;x&lt;/script&gt;"));
  assert.equal(jsonDocHtml.includes("<script>x</script>"), false);

  const brokenJsonRes = await httpGet(`${baseUrl}/api/doc?root=sample-bell-tower&path=${encodeURIComponent("research/broken.json")}`);
  assert.equal(brokenJsonRes.status, 200);
  assert.ok(brokenJsonRes.body.toString("utf8").includes("{bad json &lt;tag&gt;"));

  // 1e. 内嵌模式 embed=1 添加 is-embed 类以隐藏重复字标并收窄边距
  assert.equal(jsonDocHtml.includes('class="wb-doc-body"'), true);
  const embedDocRes = await httpGet(`${baseUrl}/api/doc?root=sample-bell-tower&path=${encodeURIComponent("research/SHOT_SPECS-v1.json")}&embed=1`);
  assert.equal(embedDocRes.status, 200);
  assert.ok(embedDocRes.body.toString("utf8").includes('class="wb-doc-body is-embed"'));

  // 2. /api/doc 安全边界：越界、敏感文件（含回执/drafts/.workbench/state.json）、非文本后缀返回 403，超限返回 413
  for (const badPath of [
    "../old-yucong/发布稿.md",
    ".env",
    "微信回执.json",
    "公众号贴图/微信回执.json",
    "youtube-drafts.json",
    ".workbench/state.json",
    "secret-notes.md",
    "research/pd-previews/C09-detail.jpg",
    "run.sh",
    "tool.mjs",
  ]) {
    const badRes = await httpGet(`${baseUrl}/api/doc?root=sample-bell-tower&path=${encodeURIComponent(badPath)}`);
    assert.equal(badRes.status, 403, `expected 403 for ${badPath}, got ${badRes.status}`);
  }
  const bigRes = await httpGet(`${baseUrl}/api/doc?root=sample-bell-tower&path=big.md`);
  assert.equal(bigRes.status, 413);

  // 3. 外部局域网未登录访问 /api/doc：API 请求 401，浏览器 Accept: text/html 返回 302 跳 /
  const endpoints = buildLanEndpoints(addr.port);
  const lanIpEp = endpoints.find((ep) => ep.kind === "ipv4" && !ep.linkLocal);
  const lanHost = lanIpEp ? new URL(lanIpEp.url).host : `localhost:${addr.port}`;

  const ext401 = await httpRequest(docUrl, { headers: { Host: lanHost } });
  assert.equal(ext401.status, 401);
  assert.equal(ext401.json.error, "auth_required");

  const ext302 = await httpGet(docUrl, { Host: lanHost, Accept: "text/html,application/xhtml+xml" });
  assert.equal(ext302.status, 302);
  assert.equal(ext302.headers.location, "/");

  // 外部登录后可读 /api/doc，但不显示「用本机应用打开」按钮
  const lanInfo = (await httpRequest(`${baseUrl}/api/lan-info`)).json;
  const qrUrl = new URL(lanInfo.qrLoginUrl);
  const qrRes = await httpGet(`${baseUrl}${qrUrl.pathname}${qrUrl.search}`, { Host: lanHost });
  const lanCookie = String(qrRes.headers["set-cookie"] || "").split(";")[0];

  const extDocOk = await httpGet(docUrl, { Host: lanHost, Cookie: lanCookie });
  assert.equal(extDocOk.status, 200);
  const extDocHtml = extDocOk.body.toString("utf8");
  assert.match(extDocHtml, /data-loopback="0"/);
  assert.equal(extDocHtml.includes('id="docOpenLocalBtn"'), false);

  // 4. POST /api/open-local 测试桩校验（严禁弹真实桌面窗口）
  const localHeaders = { "x-workbench-csrf": app.csrfToken };
  const extOpenBlocked = await httpRequest(`${baseUrl}/api/open-local`, {
    method: "POST",
    headers: { Host: lanHost, Cookie: lanCookie, "x-workbench-csrf": app.csrfToken },
    json: { root: "sample-bell-tower", path: "口播正文-v1.md" },
  });
  assert.equal(extOpenBlocked.status, 403);
  assert.equal(extOpenBlocked.json.error, "loopback_only");

  const noCsrfOpen = await httpRequest(`${baseUrl}/api/open-local`, {
    method: "POST",
    json: { root: "sample-bell-tower", path: "口播正文-v1.md" },
  });
  assert.equal(noCsrfOpen.status, 403);
  assert.equal(noCsrfOpen.json.error, "csrf_invalid");

  for (const forbidden of [
    "run.sh",
    "tool.mjs",
    "fake.app",
    ".env",
    "微信回执.json",
    "公众号贴图/微信回执.json",
    "youtube-drafts.json",
    ".workbench/state.json",
    "../old-yucong/发布稿.md",
  ]) {
    const r = await httpRequest(`${baseUrl}/api/open-local`, {
      method: "POST",
      headers: localHeaders,
      json: { root: "sample-bell-tower", path: forbidden },
    });
    assert.equal(r.status, 403, `expected 403 open-local for ${forbidden}, got ${r.status}`);
  }
  assert.equal(fs.existsSync(openLogFile), false, "fake open stub must not be called for blocked requests");

  const openOk = await httpRequest(`${baseUrl}/api/open-local`, {
    method: "POST",
    headers: localHeaders,
    json: { root: "sample-bell-tower", path: "口播正文-v1.md" },
  });
  assert.equal(openOk.status, 200);
  assert.equal(openOk.json.opened, "口播正文-v1.md");
  const openJsonOk = await httpRequest(`${baseUrl}/api/open-local`, {
    method: "POST",
    headers: localHeaders,
    json: { root: "sample-bell-tower", path: "research/SHOT_SPECS-v1.json" },
  });
  assert.equal(openJsonOk.status, 200);
  const openCalls = fs.readFileSync(openLogFile, "utf8").trim().split("\n").map((l) => JSON.parse(l).args);
  assert.equal(openCalls.length, 2);
  assert.equal(openCalls[0][0], fs.realpathSync(mdPath));
  assert.equal(openCalls[1][0], fs.realpathSync(path.join(siteDir, "research", "SHOT_SPECS-v1.json")));

  // 5. bootstrap 返回 isLoopback 且 scanner 正确聚合 processDocs、排除内部派单提示词与敏感文档
  const boot = await httpRequest(`${baseUrl}/api/bootstrap`);
  assert.equal(boot.json.isLoopback, true);

  const projDetail = (await httpRequest(`${baseUrl}/api/projects/sample-bell-tower?refresh=1`)).json.project;
  const processDocs = projDetail.cabinets.processDocs;
  assert.ok(Array.isArray(processDocs) && processDocs.length >= 4);
  const docPaths = processDocs.map((d) => d.relPath);
  assert.ok(docPaths.includes("口播正文-v1.md"));
  assert.ok(docPaths.includes("research/资料笔记.md"));
  assert.ok(docPaths.includes("reviews/审核记录-资料阶段.md"));
  assert.ok(docPaths.includes("选片清单.md"));
  assert.equal(docPaths.includes("_orca_spec_step1.md"), false);
  assert.equal(docPaths.includes("secret-notes.md"), false);
  assert.ok(processDocs.every((d) => d.docUrl.startsWith("/api/doc?root=")));
  // 重点产出排在前面
  assert.equal(processDocs[0].name === "口播正文-v1.md" || processDocs[0].name === "资料笔记.md" || processDocs[0].name === "审核记录-资料阶段.md", true);

  // 6. 旧片目录仍保持 100% 零改动
  assert.deepEqual(snapshotDirTree(legacyDir), legacyBefore);
});

test("普通确认门禁自定义备注透传至 Orca 会话且保留规范签名短语", async (t) => {
  const tmp = fixtureDir("wb-custom-confirm-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const travelRoot = path.join(tmp, "travel");
  const projDir = path.join(travelRoot, "projects", "demo-confirm");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const { stubPath, logFile } = createFakeOrcaStub(binDir);
  const sigScript = "c".repeat(64);
  const sigC01 = "d".repeat(64);
  const sessionId = "orca_session_id:33333333-4444-5555-6666-777777777777";

  writeJson(path.join(projDir, "scenic.json"), { slug: "demo-confirm" });
  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "demo-confirm",
    title: "测试确认门禁",
    skill: "scenic-history-video",
    orca: { pmSessionId: sessionId, pmChatId: "33333333-4444-5555-6666-777777777777" },
    pendingGate: {
      gateId: "gate-demo-script",
      kind: "general_confirm",
      scope: "script",
      signature: sigScript,
    },
  });

  const app = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: stubPath });
  const { port } = await app.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => app.close());

  const csrf = (await httpRequest(`${baseUrl}/api/bootstrap`)).json.csrfToken;
  await httpRequest(`${baseUrl}/api/roots`, {
    method: "POST",
    headers: { "x-workbench-csrf": csrf },
    json: { id: "demo-travel", kind: "scenic", path: travelRoot, label: "测试目录" },
  });

  const readSendMessages = () => {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line).args)
      .filter((args) => args[0] === "agent" && args[1] === "send")
      .map((args) => args[3]);
  };

  // 1. general_confirm 携带非空 note：会话收到【自定义确认 · script】原文，磁盘凭证首行保持规范同意短语，DECISIONS.md 包含 note
  const customNote = "根据我修改后的口播继续下一步";
  const resCustom = await httpRequest(`${baseUrl}/api/projects/demo-confirm/gates/decide`, {
    method: "POST",
    headers: { "x-workbench-csrf": csrf },
    json: { gateId:"gate-demo-script", scope: "script", action: "approve", signature: sigScript, note: customNote },
  });
  assert.equal(resCustom.status, 200, JSON.stringify(resCustom.json));

  const mdScript = fs.readFileSync(path.join(projDir, "reviews", "script-user.md"), "utf8");
  assert.match(mdScript, /^同意按此版继续\r?\n/);

  const verifyScript = JSON.parse(execFileSync(
    process.env.WORKBENCH_PYTHON_BIN || "python3",
    [path.resolve("scripts/wb_sign.py"), "verify", "--project", projDir, "--scope", "script", "--role", "user", "--signature", sigScript],
    { encoding: "utf8", env: { ...process.env, PYTHONUTF8: "1" } },
  ));
  assert.equal(verifyScript.ok, true);

  const decisions = fs.readFileSync(path.join(projDir, "DECISIONS.md"), "utf8");
  assert.ok(decisions.includes(customNote), "DECISIONS.md should record custom note");

  const sentAfterCustom = readSendMessages();
  assert.equal(sentAfterCustom.length, 1);
  assert.equal(sentAfterCustom[0], `【自定义确认 · script】${customNote}`);

  const eventsLines = fs.readFileSync(path.join(projDir, ".workbench", "events.jsonl"), "utf8").trim().split("\n");
  const lastEvent = JSON.parse(eventsLines[eventsLines.length - 1]);
  assert.equal(lastEvent.kind, "gate_approved");
  assert.equal(lastEvent.payload.note, customNote);
  assert.equal(lastEvent.payload.sessionMessage, `【自定义确认 · script】${customNote}`);

  // 2. engine_approval 空备注：会话仍收到规范同意短语
  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "demo-confirm",
    title: "测试确认门禁",
    skill: "scenic-history-video",
    orca: { pmSessionId: sessionId, pmChatId: "33333333-4444-5555-6666-777777777777" },
    pendingGate: {
      gateId: "gate-demo-C01",
      kind: "engine_approval",
      scope: "C01",
      signature: sigC01,
      canonicalApproveText: "同意按此预览继续",
    },
  });

  const resEmpty = await httpRequest(`${baseUrl}/api/projects/demo-confirm/gates/decide`, {
    method: "POST",
    headers: { "x-workbench-csrf": csrf },
    json: { gateId:"gate-demo-C01", scope: "C01", action: "approve", signature: sigC01, note: "" },
  });
  assert.equal(resEmpty.status, 200, JSON.stringify(resEmpty.json));

  const mdC01 = fs.readFileSync(path.join(projDir, "reviews", "C01-user.md"), "utf8");
  assert.match(mdC01, /^同意按此预览继续\r?\n/);

  const sentAfterEmpty = readSendMessages();
  assert.equal(sentAfterEmpty.length, 2);
  assert.equal(sentAfterEmpty[1], "同意按此预览继续");
});

test("wb_state.py patch 修改磁盘门禁状态后 SSE 自动推送 project_updated 实时刷新", async (t) => {
  const tmp = fixtureDir("wb-auto-sse-");
  const travelRoot = path.join(tmp, "travel");
  const projDir = path.join(travelRoot, "projects", "demo-auto-sse");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const { stubPath } = createFakeOrcaStub(binDir);
  writeJson(path.join(projDir, "scenic.json"), { slug: "demo-auto-sse" });
  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "demo-auto-sse",
    title: "自动刷新测试片",
    skill: "scenic-history-video",
    status: "running",
    pendingGate: null,
  });

  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([{ path: travelRoot, kind: "travel", external: false }]);

  const app = createWorkbenchServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    orcaBin: stubPath,
    statePollMs: 400,
  });
  const addr = await app.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  let sseReq = null;
  t.after(async () => {
    sseReq?.destroy();
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 初始详情应无门禁
  const initialRes = await httpRequest(`${baseUrl}/api/projects/demo-auto-sse`);
  assert.equal(initialRes.status, 200);
  assert.equal(initialRes.json.project.pendingGates.length, 0);

  // 打开真实 SSE 长连接，等待首包 snapshot 后再由外部脚本改写磁盘 state.json
  let snapshotResolved = false;
  let updateResolved = false;
  let buffer = "";
  let resolveSnapshot;
  let resolveUpdated;
  let rejectUpdated;

  const snapshotPromise = new Promise((resolve) => { resolveSnapshot = resolve; });
  const updatedPromise = new Promise((resolve, reject) => {
    resolveUpdated = resolve;
    rejectUpdated = reject;
  });

  const timeoutTimer = setTimeout(() => {
    if (!updateResolved) rejectUpdated(new Error("timed out waiting for SSE project_updated within 2500ms"));
  }, 2500);

  sseReq = http.get(`${baseUrl}/api/events`, (res) => {
    assert.equal(res.statusCode, 200);
    res.setEncoding("utf8");
    res.on("data", (chunk) => {
      buffer += chunk;
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        const lines = block.split("\n");
        const evLine = lines.find((l) => l.startsWith("event: "));
        const dataLine = lines.find((l) => l.startsWith("data: "));
        const evName = evLine ? evLine.slice(7).trim() : "";
        let payload = null;
        if (dataLine) {
          try { payload = JSON.parse(dataLine.slice(6)); } catch { payload = null; }
        }
        if (evName === "snapshot" && !snapshotResolved) {
          snapshotResolved = true;
          resolveSnapshot(payload);
        } else if (evName === "project_updated" && snapshotResolved && !updateResolved) {
          updateResolved = true;
          clearTimeout(timeoutTimer);
          resolveUpdated(payload);
        }
      }
    });
  });
  sseReq.on("error", () => {});

  await snapshotPromise;

  // 不调用任何工作台写 API，直接通过 wb_state.py patch 挂起新门禁
  execFileSync(
    process.env.WORKBENCH_PYTHON_BIN || "python3",
    [
      path.resolve("scripts/wb_state.py"),
      "patch",
      "--project",
      projDir,
      "--json",
      JSON.stringify({
        status: "needs_user",
        pendingGate: {
          gateId: "g-auto-1",
          scope: "narration-v4",
          kind: "general_confirm",
          title: "Step 2 · 自动刷新测试门禁",
        },
      }),
    ],
    { encoding: "utf8", env: { ...process.env, PYTHONUTF8: "1" } },
  );

  const eventPayload = await updatedPromise;
  assert.ok(eventPayload, "should receive project_updated payload");

  const updatedRes = await httpRequest(`${baseUrl}/api/projects/demo-auto-sse`);
  assert.equal(updatedRes.status, 200);
  assert.equal(updatedRes.json.project.status, "needs_user");
  assert.equal(updatedRes.json.project.pendingGates[0]?.gateId, "g-auto-1");
});

test("细粒度门禁 scope 准确映射主轴工序高亮并升级前置工序，静态资源返回 no-cache", async (t) => {
  const tmp = fixtureDir("wb-step-map-");
  const travelRoot = path.join(tmp, "travel");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(path.join(travelRoot, "projects"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const { stubPath } = createFakeOrcaStub(binDir);

  // 夹具 1：Step 3 细粒度 3D 预检门禁
  const s3Dir = path.join(travelRoot, "projects", "demo-s3-gate");
  writeJson(path.join(s3Dir, "scenic.json"), { slug: "demo-s3-gate" });
  writeJson(path.join(s3Dir, ".workbench", "state.json"), {
    schema: 1,
    slug: "demo-s3-gate",
    title: "三维样张映射测试",
    skill: "scenic-history-video",
    tracks: { main: { status: "needs_user", stage: "step3-0-3d-preflight-v1" } },
    pendingGate: {
      gateId: "g-s3-1",
      scope: "step3-0-3d-preflight-v1",
      kind: "general_confirm",
      title: "Step 3.0 · 3D 建模预检待拍板",
    },
  });

  // 夹具 2：Step 2 细粒度 narration-v2 门禁
  const s2Dir = path.join(travelRoot, "projects", "demo-s2-gate");
  writeJson(path.join(s2Dir, "scenic.json"), { slug: "demo-s2-gate" });
  writeJson(path.join(s2Dir, ".workbench", "state.json"), {
    schema: 1,
    slug: "demo-s2-gate",
    title: "口播映射测试",
    skill: "scenic-history-video",
    pendingGate: {
      gateId: "g-s2-1",
      scope: "narration-v2",
      kind: "general_confirm",
      title: "Step 2 · 口播稿待拍板",
    },
  });

  // 夹具 3：无阻塞门禁但主轴已在 Step 4 运行中
  const s4RunDir = path.join(travelRoot, "projects", "demo-s4-run");
  writeJson(path.join(s4RunDir, "scenic.json"), { slug: "demo-s4-run" });
  writeJson(path.join(s4RunDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "demo-s4-run",
    title: "渲染推进映射测试",
    skill: "scenic-history-video",
    tracks: { main: { status: "running", stage: "step4-render-v1" } },
    pendingGate: null,
  });

  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([{ path: travelRoot, kind: "travel", external: false }]);

  const app = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: stubPath });
  const addr = await app.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 验证 step3-0-3d-preflight-v1 精确映射到 step3_samples，且前置工序自动升级为 done
  const s3Res = await httpRequest(`${baseUrl}/api/projects/demo-s3-gate`);
  assert.equal(s3Res.status, 200);
  const s3Steps = new Map(s3Res.json.project.steps.map((s) => [s.id, s]));
  assert.equal(s3Steps.get("step3_samples").status, "needs_user");
  assert.equal(s3Steps.get("step3_samples").gateScope, "step3-0-3d-preflight-v1");
  assert.equal(s3Steps.get("phase0").status, "done");
  assert.equal(s3Steps.get("step1").status, "done");
  assert.equal(s3Steps.get("step2_voice").status, "done");
  assert.equal(s3Steps.get("step4_chunks").status, "pending");
  const s3Pending = new Set(s3Res.json.project.pendingGates.map((g) => g.scope));
  for (const st of s3Res.json.project.steps) {
    if (st.status === "needs_user") assert.ok(s3Pending.has(st.gateScope));
  }

  // 验证 narration-v2 精确映射到 step2_voice，前置 phase0/step1 为 done
  const s2Res = await httpRequest(`${baseUrl}/api/projects/demo-s2-gate`);
  assert.equal(s2Res.status, 200);
  const s2Steps = new Map(s2Res.json.project.steps.map((s) => [s.id, s]));
  assert.equal(s2Steps.get("step2_voice").status, "needs_user");
  assert.equal(s2Steps.get("step2_voice").gateScope, "narration-v2");
  assert.equal(s2Steps.get("phase0").status, "done");
  assert.equal(s2Steps.get("step1").status, "done");

  // 验证无门禁运行态时活跃主轴为 running，前置为 done
  const s4Res = await httpRequest(`${baseUrl}/api/projects/demo-s4-run`);
  assert.equal(s4Res.status, 200);
  const s4Steps = new Map(s4Res.json.project.steps.map((s) => [s.id, s]));
  assert.equal(s4Steps.get("step4_chunks").status, "running");
  assert.equal(s4Steps.get("phase0").status, "done");
  assert.equal(s4Steps.get("step1").status, "done");
  assert.equal(s4Steps.get("step2_voice").status, "done");
  assert.equal(s4Steps.get("step3_samples").status, "done");

  // 验证 web/ 静态资源返回 cache-control: no-cache
  for (const asset of ["/", "/styles.css", "/app.mjs", "/views/cockpit.mjs"]) {
    const r = await httpGet(`${baseUrl}${asset}`);
    assert.equal(r.status, 200, asset);
    assert.equal(r.headers["cache-control"], "no-cache", `expected no-cache for ${asset}`);
  }
});

test("自定义长句 canonicalApproveText 落签分离、无 signature 普通门禁兜底与预检失败不误唤醒 Orca", async (t) => {
  const tmp = fixtureDir("wb-approve-precheck-");
  const travelRoot = path.join(tmp, "travel");
  const projDir = path.join(travelRoot, "projects", "demo-gflow-approve");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const { stubPath, logFile } = createFakeOrcaStub(binDir);
  const sessionId = "orca_session_id:44444444-5555-6666-7777-888888888888";
  const longApproveText = "同意本片隔离适配 gflow 0.123.0、查重建空项目及核额，不生成不扣点";

  writeJson(path.join(projDir, "scenic.json"), { slug: "demo-gflow-approve" });
  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "demo-gflow-approve",
    title: "自定义长句批准回归测试",
    skill: "scenic-history-video",
    orca: { pmSessionId: sessionId, pmChatId: "44444444-5555-6666-7777-888888888888" },
    pendingGate: {
      gateId: "gate-step3-flow-prep",
      kind: "general_confirm",
      scope: "step3-flow-prep-v1",
      title: "Step 3 · Flow 准备待授权",
      canonicalApproveText: longApproveText,
    },
  });

  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([{ path: travelRoot, kind: "travel", external: false }]);

  const app = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: stubPath });
  const addr = await app.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const headers = { "x-workbench-csrf": app.csrfToken };

  t.after(async () => {
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const readSendCalls = () => {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, "utf8").trim().split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line).args)
      .filter((args) => args[0] === "agent" && args[1] === "send");
  };

  // 场景 3（优先执行以便断言发消息前零调用）：预检失败时不误发 Orca 消息
  const badSigRes = await httpRequest(`${baseUrl}/api/projects/demo-gflow-approve/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId:"gate-step3-flow-prep", scope: "step3-flow-prep-v1", action: "approve", signature: "not-hex", decisionText: longApproveText },
  });
  assert.equal(badSigRes.status, 400);
  assert.equal(badSigRes.json.ok, false);
  assert.equal(readSendCalls().length, 0, "非法 signature 预检失败不得调用 agent send");

  const missingChunkRes = await httpRequest(`${baseUrl}/api/projects/demo-gflow-approve/gates/decide`, {
    method: "POST",
    headers,
    json: { scope: "C01", action: "approve" },
  });
  assert.equal(missingChunkRes.status, 400);
  assert.equal(missingChunkRes.json.ok, false);
  assert.equal(readSendCalls().length, 0, "C01 分段文件缺失预检失败不得调用 agent send");

  // 场景 1：自定义长句 canonicalApproveText 留空提交（且无预置 signature）
  const okLongRes = await httpRequest(`${baseUrl}/api/projects/demo-gflow-approve/gates/decide`, {
    method: "POST",
    headers,
    json: {
      gateId:"gate-step3-flow-prep", scope: "step3-flow-prep-v1",
      action: "approve",
      decisionText: longApproveText,
      note: "",
    },
  });
  assert.equal(okLongRes.status, 200, JSON.stringify(okLongRes.json));
  assert.equal(okLongRes.json.receipt.sentToSession, true);

  const mdLong = fs.readFileSync(path.join(projDir, "reviews", "step3-flow-prep-v1-user.md"), "utf8");
  assert.match(mdLong, /^同意按此版继续\r?\n/);

  const verifyLong = JSON.parse(execFileSync(
    process.env.WORKBENCH_PYTHON_BIN || "python3",
    [
      path.resolve("scripts/wb_sign.py"),
      "verify",
      "--project",
      projDir,
      "--scope",
      "step3-flow-prep-v1",
      "--role",
      "user",
      "--signature",
      okLongRes.json.receipt.signature,
    ],
    { encoding: "utf8", env: { ...process.env, PYTHONUTF8: "1" } },
  ));
  assert.equal(verifyLong.ok, true);

  const decisions = fs.readFileSync(path.join(projDir, "DECISIONS.md"), "utf8");
  assert.ok(decisions.includes(longApproveText), "DECISIONS.md 应完整记录自定义业务授权句");

  const sendsAfterLong = readSendCalls();
  assert.equal(sendsAfterLong.length, 1);
  assert.equal(sendsAfterLong[0][3], longApproveText, "Orca 会话应收到完整业务授权句");
  assert.equal(JSON.parse(fs.readFileSync(path.join(projDir, ".workbench", "state.json"), "utf8")).pendingGate, null);

  // 场景 2：无 signature 的普通 general_confirm 门禁留空提交，自动确定性 inputsJson 兜底
  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "demo-gflow-approve",
    title: "自定义长句批准回归测试",
    skill: "scenic-history-video",
    orca: { pmSessionId: sessionId, pmChatId: "44444444-5555-6666-7777-888888888888" },
    pendingGate: {
      gateId: "gate-general-nosig",
      kind: "general_confirm",
      scope: "step2-general-confirm",
      title: "Step 2 · 普通确认门禁",
    },
  });

  const okNoSigRes = await httpRequest(`${baseUrl}/api/projects/demo-gflow-approve/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId:"gate-general-nosig", scope: "step2-general-confirm", action: "approve", note: "" },
  });
  assert.equal(okNoSigRes.status, 200, JSON.stringify(okNoSigRes.json));
  assert.equal(okNoSigRes.json.receipt.ok, true);
  assert.match(fs.readFileSync(path.join(projDir, "reviews", "step2-general-confirm-user.md"), "utf8"), /^同意按此版继续\r?\n/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(projDir, ".workbench", "state.json"), "utf8")).pendingGate, null);
  const sendsAfterNoSig = readSendCalls();
  assert.equal(sendsAfterNoSig.length, 2);
  assert.equal(sendsAfterNoSig[1][3], "同意按此版继续");

  // 场景 4：非法 scope（路径穿越 ../evil、含空格 bad scope）仍严格返回 400 且不唤醒 Orca
  for (const illegalScope of ["../evil", "bad scope"]) {
    const illegalRes = await httpRequest(`${baseUrl}/api/projects/demo-gflow-approve/gates/decide`, {
      method: "POST",
      headers,
      json: { scope: illegalScope, action: "approve", note: "" },
    });
    assert.equal(illegalRes.status, 400, `illegal scope ${illegalScope} should return 400`);
    assert.equal(illegalRes.json.ok, false);
  }
  assert.equal(readSendCalls().length, 2, "非法 scope 预检失败不得调用 agent send");

  // 场景 5：小节号单圆点 scope（如 step3.0-flow）安全归一化为 step3_0-flow 落签，且刷新后不再挂起门禁
  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "demo-gflow-approve",
    title: "自定义长句批准回归测试",
    skill: "scenic-history-video",
    orca: { pmSessionId: sessionId, pmChatId: "44444444-5555-6666-7777-888888888888" },
    pendingGate: {
      gateId: "gate-step3-0-flow",
      kind: "general_confirm",
      scope: "step3.0-flow",
      title: "Step 3.0 · Flow 门禁",
    },
  });
  const okDotRes = await httpRequest(`${baseUrl}/api/projects/demo-gflow-approve/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId:"gate-step3-0-flow", scope: "step3.0-flow", action: "approve", note: "" },
  });
  assert.equal(okDotRes.status, 200, JSON.stringify(okDotRes.json));
  assert.equal(fs.existsSync(path.join(projDir, "reviews", "step3_0-flow-user.json")), true);
  assert.equal(readSendCalls().length, 3);

  // 模拟 state.json 仍残留旧 pendingGate 时，scanner 通过归一化 scope 识别已批准并抑制重复挂起
  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "demo-gflow-approve",
    title: "自定义长句批准回归测试",
    skill: "scenic-history-video",
    orca: { pmSessionId: sessionId, pmChatId: "44444444-5555-6666-7777-888888888888" },
    pendingGate: {
      gateId: "gate-step3-0-flow",
      kind: "general_confirm",
      scope: "step3.0-flow",
      title: "Step 3.0 · Flow 门禁",
    },
  });
  const refreshedAfterDot = await httpRequest(`${baseUrl}/api/projects/demo-gflow-approve?refresh=1`);
  assert.equal(refreshedAfterDot.status, 200);
  assert.equal(refreshedAfterDot.json.project.pendingGates.length, 0, "刷新后归一化已签门禁不得再次挂起");
});

function createProgrammableOrcaStub(binDir, stateFile, workspace) {
  const logFile = path.join(binDir, "orca-prog-calls.jsonl");
  const stubPath = path.join(binDir, "orca-prog.cjs");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ ts: Date.now(), args }) + "\\n");

let cfg = {};
try {
  cfg = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
} catch {
  cfg = {};
}

if (args[0] === "bot" && args[1] === "list") {
  console.log(JSON.stringify({ok:true,result:{bots:[{name:"项目经理",id:"manager",agent:"codex"}]}}));
} else if (args[0] === "bot" && args[1] === "chats") {
  console.log(JSON.stringify({ok:true,result:{bot:"项目经理",chats:[{id:cfg.chat.id,home:false,closed:false}]}}));
} else if (args[0] === "bot" && args[1] === "item") {
  console.log(JSON.stringify({ok:true,result:{botId:"manager",botName:"项目经理",items:[{number:21,chat:{id:cfg.chat.id,kind:"chat"}}]}}));
} else if (args[0] === "agent" && args[1] === "installed") {
  console.log(JSON.stringify({ ok: true, result: { agents: [
    { id: "codex", name: "Codex", default: true },
    { id: "antigravity", name: "Antigravity", default: false }
  ] } }));
} else if (args[0] === "agent" && args[1] === "models") {
  const ag = args[args.indexOf("--agent") + 1];
  const models = ag === "codex"
    ? [{ id: "gpt-6.3-astra", label: "GPT-6.3-Astra", defaultEffort: "high", efforts: [{ value: "low" }, { value: "high" }] }]
    : [{ id: "gemini-4-carbon", label: "Gemini Carbon", defaultEffort: "high", efforts: [{ value: "low" }, { value: "medium" }, { value: "high" }] }];
  console.log(JSON.stringify({ ok: true, result: { agent: ag, models } }));
} else if (args[0] === "worktree" && args[1] === "ps") {
  console.log(JSON.stringify({ ok: true, result: { worktrees: ${JSON.stringify(workspace ? [{worktreeId:"registered",hostId:"local",path:workspace,agents:[]}] : [])} } }));
} else if (args[0] === "agent" && args[1] === "read") {
  const sid = args[2];
  const reads = cfg.reads || {};
  const reply = reads[sid] || { ok: true, result: { orcaSessionId: sid, agent: "codex", state: "idle", entries: [] } };
  console.log(JSON.stringify(reply));
} else if (args[0] === "agent" && args[1] === "send") {
  const sid = args[2];
  const text = args[3];
  const count = fs.readFileSync(${JSON.stringify(logFile)}, "utf8").trim().split("\\n").length;
  if (cfg.appendOnSend && cfg.reads && cfg.reads[sid] && cfg.reads[sid].result) {
    const entries = cfg.reads[sid].result.entries || [];
    entries.push({ kind: "message", role: "user", text });
    if (cfg.errorAfterSend) {
      entries.push({ kind: "error", text: cfg.errorAfterSend });
    }
    cfg.reads[sid].result.entries = entries;
    fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(cfg, null, 2));
  }
  console.log(JSON.stringify({ ok: true, result: { requestId: "req-prog-" + count } }));
} else if (args[0] === "agent" && args[1] === "launch") {
  if (cfg.failLaunch) {
    console.log(JSON.stringify({ ok: false, error: "delivery_refused" }));
    process.exit(1);
  }
  const newSid = cfg.nextLaunchSessionId || "orca_session_id:" + require("node:crypto").randomUUID();
  console.log(JSON.stringify({ ok: true, result: { orcaSessionId: newSid, chatId: newSid.replace("orca_session_id:", ""), itemId: 777 + fs.statSync(${JSON.stringify(logFile)}).size } }));
} else {
  console.log(JSON.stringify({ ok: false, error: "unknown_cmd" }));
  process.exit(1);
}
`;
  fs.writeFileSync(stubPath, script, { mode: 0o755 });
  return { stubPath, logFile };
}

async function waitFor(fn, { timeoutMs = 4000, intervalMs = 40 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

test("isTransientBusyError and inspectSessionHealth accurately classify stalled errors", async () => {
  assert.equal(isTransientBusyError("Codex couldn't respond because the service is busy. Pick another model, or wait a little and send again."), true);
  assert.equal(isTransientBusyError("上游服务繁忙，请稍后再试"), true);
  assert.equal(isTransientBusyError("HTTP 429 rate limit exceeded"), true);
  assert.equal(isTransientBusyError("503 temporarily unavailable"), true);
  assert.equal(isTransientBusyError("network error: ECONNRESET"), true);
  assert.equal(isTransientBusyError("401 Unauthorized: invalid_api_key"), false);
  assert.equal(isTransientBusyError("insufficient_quota: billing required"), false);
  assert.equal(isTransientBusyError("context_length_exceeded"), false);
  assert.equal(isTransientBusyError("signed out, please run auth login"), false);

  const tmp = fixtureDir("wb-health-");
  const stateFile = path.join(tmp, "stub-state.json");
  const { stubPath } = createProgrammableOrcaStub(tmp, stateFile);
  const bridge = createOrcaBridge({ orcaBin: stubPath });
  const sid = "orca_session_id:11111111-1111-1111-1111-111111111111";

  try {
    // working 状态不报停机
    writeJson(stateFile, {
      reads: {
        [sid]: {
          ok: true,
          result: {
            agent: "codex",
            state: "working",
            entries: [{ kind: "error", text: "service is busy" }],
          },
        },
      },
    });
    const workingRes = await bridge.inspectSessionHealth(sid);
    assert.equal(workingRes.hasError, false);

    // error 之后已有 tool/assistant 进展不报停机
    writeJson(stateFile, {
      reads: {
        [sid]: {
          ok: true,
          result: {
            agent: "codex",
            state: "done",
            entries: [
              { kind: "error", text: "service is busy" },
              { kind: "message", role: "user", text: "继续" },
              { kind: "tool", text: "" },
            ],
          },
        },
      },
    });
    const progressedRes = await bridge.inspectSessionHealth(sid);
    assert.equal(progressedRes.hasError, false);

    // readMessages 正确保留 kind 与 role: "error"
    const msgRes = await bridge.readMessages(sid, 10);
    assert.equal(msgRes.ok, true);
    assert.equal(msgRes.messages[0].kind, "error");
    assert.equal(msgRes.messages[0].role, "error");

    // 末尾连续两轮 user("继续") -> error 准确统计 trailingRetryFailures = 2
    writeJson(stateFile, {
      reads: {
        [sid]: {
          ok: true,
          result: {
            agent: "codex",
            state: "done",
            entries: [
              { kind: "message", role: "user", text: "同意按此版继续" },
              { kind: "error", text: "Codex couldn't respond because the service is busy." },
              { kind: "message", role: "user", text: "继续" },
              { kind: "error", text: "Codex couldn't respond because the service is busy." },
              { kind: "message", role: "user", text: "继续" },
              { kind: "error", text: "Codex couldn't respond because the service is busy." },
            ],
          },
        },
      },
    });
    const stalledRes = await bridge.inspectSessionHealth(sid);
    assert.equal(stalledRes.hasError, true);
    assert.equal(stalledRes.isTransient, true);
    assert.equal(stalledRes.trailingRetryFailures, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("session recovery auto-retry two-strike stop, non-transient zero-retry, manual retry, and model failover", async (t) => {
  const tmp = fixtureDir("wb-recovery-");
  const travelRoot = path.join(tmp, "travel");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(path.join(travelRoot, "projects"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const busyMsg = "Codex couldn't respond because the service is busy. Pick another model, or wait a little and send again.";
  const slugBusy = "demo-busy-recover";
  const projBusyDir = path.join(travelRoot, "projects", slugBusy);
  const oldBusySid = "orca_session_id:aaaa1111-bbbb-2222-cccc-333333333333";
  const newFailoverSid = "orca_session_id:dddd4444-eeee-5555-ffff-666666666666";
  writeJson(path.join(projBusyDir, ".workbench", "state.json"), {
    schema: 1,
    slug: slugBusy,
    title: "繁忙自愈测试片",
    skill: "scenic-history-video",
    status: "running",
    currentStageLabel: "Step 3 · 样张生成中",
    tracks: { main: { status: "running", stage: "Step 3 · 样张生成中" } },
    orca: { mode: "direct", itemId: 21, sessionId: oldBusySid, chatId: oldBusySid.replace("orca_session_id:", ""), hostId: "codex" },
    pendingGate: null,
  });

  // 正常运转中的对比项目，用于验证异常停机项目排在前面
  const slugNormal = "demo-normal-run";
  const projNormalDir = path.join(travelRoot, "projects", slugNormal);
  const normalSid = "orca_session_id:12121212-3434-5656-7878-909090909090";
  writeJson(path.join(projNormalDir, ".workbench", "state.json"), {
    schema: 1,
    slug: slugNormal,
    title: "正常推进测试片",
    skill: "scenic-history-video",
    status: "running",
    currentStageLabel: "Step 2 · 写稿中",
    tracks: { main: { status: "running", stage: "Step 2 · 写稿中" } },
    orca: { mode: "direct", sessionId: normalSid, chatId: normalSid.replace("orca_session_id:", ""), hostId: "antigravity" },
    pendingGate: null,
  });

  const stateFile = path.join(binDir, "stub-state.json");
  writeJson(stateFile, {
    chat: { id:oldBusySid.split(":")[1] },
    appendOnSend: true,
    errorAfterSend: busyMsg,
    nextLaunchSessionId: newFailoverSid,
    reads: {
      [oldBusySid]: {
        ok: true,
        result: {
          orcaSessionId: oldBusySid,
          agent: "codex",
          state: "done",
          entries: [
            { kind: "message", role: "user", text: "同意按此版继续" },
            { kind: "message", role: "assistant", text: "正在生成样张" },
            { kind: "error", text: busyMsg },
          ],
        },
      },
      [normalSid]: {
        ok: true,
        result: {
          orcaSessionId: normalSid,
          agent: "antigravity",
          state: "working",
          entries: [{ kind: "message", role: "user", text: "开始" }],
        },
      },
    },
  });

  const { stubPath, logFile } = createProgrammableOrcaStub(binDir, stateFile, travelRoot);
  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([{ path: travelRoot, kind: "travel", external: false }]);

  const app = createWorkbenchServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    orcaBin: stubPath,
    runtimePollMs: 180,
    managed: true,
    autoRetryDelayMs: 80,
    statePollMs: 0,
  });
  app.db.upsertSession({slug:slugBusy,sessionId:oldBusySid,mode:"direct",hostId:"codex",itemId:21,projectPath:projBusyDir});
  const addr = await app.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const headers = { "x-workbench-csrf": app.csrfToken };

  t.after(async () => {
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const readCalls = () => {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).args);
  };

  // 1. 无人打开网页时，后台仍自动检测并退避重试 2 次，第 3 次严格止损进入 stalled_error
  const stalledProj = await waitFor(async () => {
    const res = await httpRequest(`${baseUrl}/api/projects/${slugBusy}`);
    const alert = res.json?.project?.sessionAlert;
    return alert?.state === "stalled_error" ? res.json.project : null;
  }, { timeoutMs: 4500, intervalMs: 50 });

  assert.ok(stalledProj, "应在连续两轮无进展后严格进入 stalled_error");
  assert.ok(stalledProj.sessionAlert.consecutiveFailures >= 2);
  assert.equal(stalledProj.sessionAlert.errorText, busyMsg);

  // 再多等待 3 个轮询周期，确认绝不会发出第 3 次「继续」
  await new Promise((r) => setTimeout(r, 600));
  const autoSendCalls = readCalls().filter((a) => a[0] === "agent" && a[1] === "send" && a[2] === oldBusySid);
  assert.equal(autoSendCalls.length, 2, `应严格只自动发送 2 次继续，实际 ${autoSendCalls.length}`);
  assert.equal(autoSendCalls[0][3], "继续");
  assert.equal(autoSendCalls[1][3], "继续");

  const eventsText = fs.readFileSync(path.join(projBusyDir, ".workbench", "events.jsonl"), "utf8");
  const autoRetryEvents = eventsText.trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.kind === "session_auto_retry");
  assert.equal(autoRetryEvents.length, 2);

  // 列表摘要应标红并排在普通运行项目之前
  const listRes = await httpRequest(`${baseUrl}/api/projects`);
  assert.equal(listRes.json.projects[0].slug, slugBusy);
  assert.equal(listRes.json.projects[0].hasSessionAlert, true);
  assert.equal(listRes.json.projects[0].sessionAlertState, "stalled_error");

  // 2. 手动重试发送指定唤醒词
  // 先更新桩状态模拟手动唤醒后恢复 working，避免下一拍立刻重新亮红
  const curStubCfg = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  curStubCfg.reads[oldBusySid].result.state = "working";
  writeJson(stateFile, curStubCfg);

  const retryRes = await httpRequest(`${baseUrl}/api/projects/${slugBusy}/session/retry`, {
    method: "POST",
    headers,
    json: { prompt: "继续执行其余8张" },
  });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.json.ok, true);
  const afterManualSends = readCalls().filter((a) => a[0] === "agent" && a[1] === "send" && a[2] === oldBusySid);
  assert.equal(afterManualSends.length, 3);
  assert.equal(afterManualSends[2][3], "继续执行其余8张");

  const afterRetryDetail = await httpRequest(`${baseUrl}/api/projects/${slugBusy}`);
  assert.equal(afterRetryDetail.json.project.sessionAlert, null, "手动唤醒后应立即清除当前告警横幅");

  // 3. 换模型启动失败时绝不破坏原会话绑定
  const priorBinding = app.db.getSession(slugBusy);
  const failCfg = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  failCfg.failLaunch = true;
  writeJson(stateFile, failCfg);
  const failSwitchRes = await httpRequest(`${baseUrl}/api/projects/${slugBusy}/session/switch-model`, {
    method: "POST",
    headers,
    json: { hostId: "antigravity", modelId: "gemini-4-carbon", effort: "high" },
  });
  assert.equal(failSwitchRes.status, 502);
  assert.deepEqual(app.db.getSession(slugBusy), priorBinding, "启动失败时不得写入新会话映射");
  assert.equal(JSON.parse(fs.readFileSync(path.join(projBusyDir, ".workbench", "state.json"), "utf8")).orca.sessionId, oldBusySid);

  // 4. 一键换宿主/模型原地接力续跑成功
  failCfg.failLaunch = false;
  failCfg.reads[newFailoverSid] = {
    ok: true,
    result: { orcaSessionId: newFailoverSid, agent: "antigravity", state: "working", entries: [] },
  };
  writeJson(stateFile, failCfg);

  const switchRes = await httpRequest(`${baseUrl}/api/projects/${slugBusy}/session/switch-model`, {
    method: "POST",
    headers,
    json: { hostId: "antigravity", modelId: "gemini-4-carbon", effort: "high", note: "继续完成剩余样张" },
  });
  assert.equal(switchRes.status, 200, JSON.stringify(switchRes.json));
  assert.equal(switchRes.json.sessionId, newFailoverSid);

  const launchCalls = readCalls().filter((a) => a[0] === "agent" && a[1] === "launch");
  assert.equal(launchCalls.length, 2, "应有 1 次失败 launch 与 1 次成功 launch");
  const launchCall = launchCalls[launchCalls.length - 1];
  assert.equal(launchCall[launchCall.indexOf("--worktree") + 1], "registered");
  assert.equal(launchCall[launchCall.indexOf("--agent") + 1], "antigravity");
  assert.equal(launchCall[launchCall.indexOf("--model") + 1], "gemini-4-carbon");
  assert.equal(launchCall[launchCall.indexOf("--effort") + 1], "high");
  const promptArg = launchCall[launchCall.indexOf("--prompt") + 1];
  assert.ok(promptArg.includes("/scenic-history-video"));
  assert.ok(promptArg.includes(projBusyDir));
  assert.ok(promptArg.includes("严禁重新初始化"));
  assert.ok(promptArg.includes("覆盖或删除已有文件"));
  assert.ok(promptArg.includes("继续完成剩余样张"));

  assert.equal(app.db.getSession(slugBusy).sessionId, newFailoverSid);
  const updatedState = JSON.parse(fs.readFileSync(path.join(projBusyDir, ".workbench", "state.json"), "utf8"));
  assert.equal(updatedState.orca.sessionId, newFailoverSid);
  assert.equal(updatedState.orca.previousSessionId, oldBusySid);
  assert.match(fs.readFileSync(path.join(projBusyDir, "DECISIONS.md"), "utf8"), /session-failover/);

  // 切换后发消息路由到新 sessionId
  const msgAfterSwitch = await httpRequest(`${baseUrl}/api/projects/${slugBusy}/message`, {
    method: "POST",
    headers,
    json: { text: "新会话你好" },
  });
  assert.equal(msgAfterSwitch.status, 200);
  const newSessionSend = readCalls().filter((a) => a[0] === "agent" && a[1] === "send" && a[2] === newFailoverSid);
  assert.equal(newSessionSend.length, 1);
  assert.equal(newSessionSend[0][3], "新会话你好");
});

test("non-transient 401 error and disabled autoRetryBusy perform zero automatic retries", async (t) => {
  const tmp = fixtureDir("wb-noretry-");
  const travelRoot = path.join(tmp, "travel");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(path.join(travelRoot, "projects"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const slugAuth = "demo-auth-401";
  const sidAuth = "orca_session_id:aaaa0000-0000-0000-0000-000000000401";
  writeJson(path.join(travelRoot, "projects", slugAuth, ".workbench", "state.json"), {
    schema: 1,
    slug: slugAuth,
    title: "鉴权失败项目",
    skill: "scenic-history-video",
    status: "running",
    currentStageLabel: "Step 2 · 配音中",
    tracks: { main: { status: "running", stage: "Step 2 · 配音中" } },
    orca: { mode: "direct", sessionId: sidAuth, chatId: sidAuth.replace("orca_session_id:", ""), hostId: "codex" },
    pendingGate: null,
  });

  const slugBusyOff = "demo-busy-disabled";
  const sidBusyOff = "orca_session_id:bbbb0000-0000-0000-0000-000000000429";
  writeJson(path.join(travelRoot, "projects", slugBusyOff, ".workbench", "state.json"), {
    schema: 1,
    slug: slugBusyOff,
    title: "关闭重试项目",
    skill: "scenic-history-video",
    status: "running",
    currentStageLabel: "Step 2 · 配音中",
    tracks: { main: { status: "running", stage: "Step 2 · 配音中" } },
    orca: { mode: "direct", sessionId: sidBusyOff, chatId: sidBusyOff.replace("orca_session_id:", ""), hostId: "codex" },
    pendingGate: null,
  });

  const stateFile = path.join(binDir, "stub-state.json");
  writeJson(stateFile, {
    reads: {
      [sidAuth]: {
        ok: true,
        result: {
          orcaSessionId: sidAuth,
          agent: "codex",
          state: "done",
          entries: [
            { kind: "message", role: "user", text: "继续" },
            { kind: "error", text: "401 Unauthorized: invalid_api_key" },
          ],
        },
      },
      [sidBusyOff]: {
        ok: true,
        result: {
          orcaSessionId: sidBusyOff,
          agent: "codex",
          state: "done",
          entries: [
            { kind: "message", role: "user", text: "继续" },
            { kind: "error", text: "Codex couldn't respond because the service is busy." },
          ],
        },
      },
    },
  });

  const { stubPath, logFile } = createProgrammableOrcaStub(binDir, stateFile);
  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([{ path: travelRoot, kind: "travel", external: false }]);

  const app = createWorkbenchServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    orcaBin: stubPath,
    runtimePollMs: 160,
    autoRetryDelayMs: 60,
    statePollMs: 0,
  });
  const addr = await app.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const headers = { "x-workbench-csrf": app.csrfToken };

  // 立即关闭自动重试偏好
  const setRes = await httpRequest(`${baseUrl}/api/settings/recovery`, {
    method: "POST",
    headers,
    json: { autoRetryBusy: false },
  });
  assert.equal(setRes.status, 200);
  assert.equal(setRes.json.recoverySettings.autoRetryBusy, false);

  const bootRes = await httpRequest(`${baseUrl}/api/bootstrap`);
  assert.equal(bootRes.json.recoverySettings.autoRetryBusy, false);

  t.after(async () => {
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const bothStalled = await waitFor(async () => {
    const a = await httpRequest(`${baseUrl}/api/projects/${slugAuth}`);
    const b = await httpRequest(`${baseUrl}/api/projects/${slugBusyOff}`);
    return (
      a.json?.project?.sessionAlert?.state === "stalled_error" &&
      b.json?.project?.sessionAlert?.state === "stalled_error"
    );
  }, { timeoutMs: 3000, intervalMs: 50 });

  assert.ok(bothStalled, "非临时错误与关闭自动重试后的繁忙错误都应直接进入 stalled_error");
  await new Promise((r) => setTimeout(r, 350));
  const sends = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean)
    .map((l) => JSON.parse(l).args)
    .filter((a) => a[0] === "agent" && a[1] === "send");
  assert.equal(sends.length, 0, "不得发出任何自动重试消息");
});

test("re-opened same-scope v2 pendingGate with new signature is not hidden by older v1 APPROVED receipt", async (t) => {
  const tmp = fixtureDir("wb-resign-scope-");
  const travelRoot = path.join(tmp, "travel");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(path.join(travelRoot, "projects"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const slug = "demo-resign-flow";
  const projDir = path.join(travelRoot, "projects", slug);
  const sid = "orca_session_id:cccc0000-0000-0000-0000-000000000303";
  const sigV1 = "6e7e699f8ad9cc0d8710e7636e6143a51fc1122a7a51e41df74fa1e6a60682b1";
  const sigV2 = "aada2329bdb5c6b328fadc182bef670db6a791e9e3e6e3e03f074cc5e946e6c5";

  fs.mkdirSync(path.join(projDir, "render", "group-v2"), { recursive: true });
  fs.writeFileSync(path.join(projDir, "render", "group-v2", "h.mp4"), "fake-mp4-h", "utf8");
  fs.writeFileSync(path.join(projDir, "render", "group-v2", "v.mp4"), "fake-mp4-v", "utf8");

  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug,
    title: "同Scope二次送审测试",
    skill: "scenic-history-video",
    updatedAt: "2026-12-28T18:40:00+08:00",
    tracks: { main: { status: "needs_user", stage: "Step 3 · 初版组图待确认" } },
    orca: { mode: "direct", sessionId: sid, chatId: sid.replace("orca_session_id:", "") },
    pendingGate: {
      gateId: "demo-flow-group-v1",
      kind: "engine_approval",
      scope: "flow-group",
      title: "确认初版组图吗？",
      signature: sigV1,
      canonicalApproveText: "同意按此版继续",
    },
  });

  const stateFile = path.join(binDir, "stub-state.json");
  writeJson(stateFile, { reads: {} });
  const { stubPath } = createProgrammableOrcaStub(binDir, stateFile);
  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([{ path: travelRoot, kind: "travel", external: false }]);

  const app = createWorkbenchServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    orcaBin: stubPath,
    runtimePollMs: 0,
    statePollMs: 0,
  });
  const addr = await app.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const headers = { "x-workbench-csrf": app.csrfToken };

  t.after(async () => {
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. 首次签批 v1：落盘 reviews/flow-group-user.json (sigV1) 并清空 pendingGate
  const approveV1 = await httpRequest(`${baseUrl}/api/projects/${slug}/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId:"demo-flow-group-v1", action: "approve", scope: "flow-group", signature: sigV1, note: "把成年女儿改成四岁小女孩" },
  });
  assert.equal(approveV1.status, 200, JSON.stringify(approveV1.json));

  const afterV1 = await httpRequest(`${baseUrl}/api/projects/${slug}?refresh=1`);
  assert.equal(afterV1.json.project.pendingGates.length, 0);

  // 2. 主控完成返修后在同一个 scope="flow-group" 下挂出新版签名 sigV2 的 pendingGate
  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug,
    title: "同Scope二次送审测试",
    skill: "scenic-history-video",
    updatedAt: "2026-12-28T19:17:21+08:00",
    tracks: { main: { status: "needs_user", stage: "Step 3 · 四岁女孩新版九图独审通过，待确认横竖取景" } },
    orca: { mode: "direct", sessionId: sid, chatId: sid.replace("orca_session_id:", "") },
    pendingGate: {
      gateId: "demo-flow-group-v2",
      kind: "engine_approval",
      scope: "flow-group",
      title: "采用四岁女孩版首图和双幅取景制作动态镜头吗？",
      signature: sigV2,
      canonicalApproveText: "同意按此版继续",
      artifacts: ["render/group-v2/h.mp4", "render/group-v2/v.mp4"],
    },
  });

  const detailV2 = await httpRequest(`${baseUrl}/api/projects/${slug}?refresh=1`);
  assert.equal(detailV2.json.project.status, "needs_user");
  assert.equal(detailV2.json.project.pendingGates.length, 1, "新版签名门禁绝不能被旧版同 scope 回执隐藏");
  assert.equal(detailV2.json.project.pendingGates[0].gateId, "demo-flow-group-v2");
  assert.equal(detailV2.json.project.pendingGates[0].signature, sigV2);
  const step3 = detailV2.json.project.steps.find((s) => s.id === "step3_samples");
  assert.equal(step3?.status, "needs_user");
  assert.equal(step3?.gateScope, "flow-group");

  const listV2 = await httpRequest(`${baseUrl}/api/projects?refresh=1`);
  const summaryV2 = listV2.json.projects.find((p) => p.slug === slug);
  assert.equal(summaryV2?.status, "needs_user");
  assert.equal(summaryV2?.pendingGatesCount, 1);

  // 3. 用户对 v2 新版门禁再次拍板通过，应原子替换回执为 sigV2 并在 DECISIONS.md 记录替代旧编号
  const approveV2 = await httpRequest(`${baseUrl}/api/projects/${slug}/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId:"demo-flow-group-v2", action: "approve", scope: "flow-group", signature: sigV2 },
  });
  assert.equal(approveV2.status, 200, JSON.stringify(approveV2.json));

  const reviewDisk = JSON.parse(fs.readFileSync(path.join(projDir, "reviews", "flow-group-user.json"), "utf8"));
  assert.equal(reviewDisk.signature, sigV2);
  assert.match(fs.readFileSync(path.join(projDir, "DECISIONS.md"), "utf8"), /替代旧编号/);

  const afterV2 = await httpRequest(`${baseUrl}/api/projects/${slug}?refresh=1`);
  assert.equal(afterV2.json.project.pendingGates.length, 0);

  // 4. 已产出成片且 C01-user.json 为组合哈希签名的完结项目（如历史归档成片）绝不能误浮现 Step 4 C01 待拍板门禁
  const archivedSlug = "demo-archived-gate";
  const archivedDir = path.join(travelRoot, "projects", archivedSlug);
  fs.mkdirSync(path.join(archivedDir, "output"), { recursive: true });
  fs.writeFileSync(path.join(archivedDir, "output", `${archivedSlug}-v1.mp4`), "finished-master-video", "utf8");
  writeJson(path.join(archivedDir, "scenic.json"), { slug: archivedSlug, aspect: "9x16" });
  writeJson(path.join(archivedDir, "render-manifest.json"), {
    schema: 1,
    profile: "scenic",
    chunks: [{ id: "C01", state: "rendered", signature: "1".repeat(64) }],
    deliverables: [{ path: `output/${archivedSlug}-v1.mp4`, role: "master", aspect: "9x16", state: "delivered" }],
  });
  writeJson(path.join(archivedDir, "reviews", "C01-independent.json"), {
    scope: "C01",
    role: "independent",
    decision: "PASS",
    signature: "2".repeat(64),
  });
  writeJson(path.join(archivedDir, "reviews", "C01-user.json"), {
    scope: "C01",
    role: "user",
    decision: "APPROVED",
    signature: "3".repeat(64), // common.py 组合签名，与 chunk.signature 不同
  });

  const archivedRes = await httpRequest(`${baseUrl}/api/projects/${archivedSlug}?refresh=1`);
  assert.equal(archivedRes.status, 200);
  assert.equal(archivedRes.json.project.pendingGates.length, 0, "已完结项目的组合哈希分段回执不得误标为待拍板");
  assert.equal(archivedRes.json.project.status, "archived");
});

test("disk bare blocked auto-surfaces unblock card, maps step3_samples, unblocks cleanly, and launch/failover prompts carry guard", async (t) => {
  const tmp = fixtureDir("wb-blocked-unblock-");
  const travelRoot = path.join(tmp, "travel");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(path.join(travelRoot, "projects"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const slug = "demo-bare-blocked";
  const projDir = path.join(travelRoot, "projects", slug);
  const sid = "orca_session_id:aaaa2222-3333-4444-5555-666677778888";
  fs.mkdirSync(path.join(projDir, "offline"), { recursive: true });
  fs.writeFileSync(path.join(projDir, "offline", "summary-report.md"), "# 离线报告\n准备就绪\n", "utf8");
  fs.writeFileSync(path.join(projDir, "offline", "bundle.zip"), "fake-zip-bytes", "utf8");
  fs.writeFileSync(path.join(projDir, "offline", "run.command"), "#!/bin/sh\n", "utf8");
  fs.writeFileSync(path.join(projDir, ".env"), "SECRET=1", "utf8");

  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug,
    title: "裸暂停待解封样例",
    skill: "scenic-history-video",
    updatedAt: "2026-12-29T10:00:00+08:00",
    tracks: {
      main: {
        status: "blocked",
        stage: "Step 3.1 · 父女三镜 v9 离线准备完成，生成暂停",
        detail: "上游超时已暂停，等待主人确认下一步。",
        latestOfflineReport: "offline/summary-report.md",
        latestPreviewZip: "offline/bundle.zip",
        helperScript: "offline/run.command",
        secretFile: ".env",
        missingFile: "offline/nope.md",
      },
    },
    orca: { mode: "direct", sessionId: sid, chatId: sid.replace("orca_session_id:", ""), hostId: "codex" },
    pendingGate: null,
  });

  // 正常运行对照项目，确认暂停待解封排在最前面
  const otherSlug = "demo-running-peer";
  writeJson(path.join(travelRoot, "projects", otherSlug, ".workbench", "state.json"), {
    schema: 1,
    slug: otherSlug,
    title: "常规运行对照",
    skill: "scenic-history-video",
    status: "running",
    updatedAt: "2026-12-29T12:00:00+08:00",
    tracks: { main: { status: "running", stage: "Step 2 · 写稿中" } },
    pendingGate: null,
  });

  const stateFile = path.join(binDir, "stub-state.json");
  writeJson(stateFile, { reads: {} });
  const { stubPath, logFile } = createProgrammableOrcaStub(binDir, stateFile, travelRoot);
  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([{ path: travelRoot, kind: "travel", external: false }]);

  const app = createWorkbenchServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    orcaBin: stubPath,
    // 此用例依次切换多个项目，每次模拟会话都先收齐本轮结束回执。
    usageReader: () => ({ state: "completed", ended: Date.now() }),
    runtimePollMs: 0,
    statePollMs: 0,
  });
  const addr = await app.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const headers = { "x-workbench-csrf": app.csrfToken };

  t.after(async () => {
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. 列表与详情自动透出 blocked_resolution 门禁并高亮 step3_samples
  const listRes = await httpRequest(`${baseUrl}/api/projects?refresh=1`);
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.projects[0].slug, slug);
  assert.equal(listRes.json.projects[0].isBlockedPause, true);
  assert.equal(listRes.json.projects[0].status, "needs_user");

  const detailRes = await httpRequest(`${baseUrl}/api/projects/${slug}?refresh=1`);
  const proj = detailRes.json.project;
  assert.equal(proj.isBlockedPause, true);
  assert.equal(proj.status, "needs_user");
  assert.equal(proj.pendingGates.length, 1);
  assert.equal(proj.pendingGates[0].kind, "blocked_resolution");
  assert.equal(proj.pendingGates[0].scope, "unblock");
  assert.equal(proj.pendingGates[0].autoSynthesized, true);
  const artRels = proj.pendingGates[0].artifacts.map((a) => a.relPath);
  assert.ok(artRels.includes("offline/summary-report.md"));
  assert.ok(artRels.includes("offline/bundle.zip"));
  assert.equal(artRels.includes("offline/run.command"), false);
  assert.equal(artRels.includes(".env"), false);
  assert.equal(artRels.includes("offline/nope.md"), false);

  const step3 = proj.steps.find((s) => s.id === "step3_samples");
  assert.equal(step3?.status, "needs_user");
  assert.equal(step3?.gateScope, "unblock");

  // .md 可通过 /api/doc 正常打开，.zip 被 /api/doc 拦截（防止误链报 400）
  assert.equal((await httpGet(`${baseUrl}/api/doc?root=${slug}&path=${encodeURIComponent("offline/summary-report.md")}`)).status, 200);
  assert.equal((await httpGet(`${baseUrl}/api/doc?root=${slug}&path=${encodeURIComponent("offline/bundle.zip")}`)).status, 403);

  // 2. 点击解封（留空发送默认指令）切回 running，且 reviews/ 下不产生 unblock-user.json
  const unblockRes = await httpRequest(`${baseUrl}/api/projects/${slug}/gates/decide`, {
    method: "POST",
    headers,
    json: { gateId:proj.pendingGates[0].gateId, action: "unblock", scope: "unblock", note: "" },
  });
  assert.equal(unblockRes.status, 200, JSON.stringify(unblockRes.json));
  assert.equal(unblockRes.json.sentToSession, true);
  assert.equal(fs.existsSync(path.join(projDir, "reviews", "unblock-user.json")), false);

  const stateAfter = JSON.parse(fs.readFileSync(path.join(projDir, ".workbench", "state.json"), "utf8"));
  assert.equal(stateAfter.status, "running");
  assert.equal(stateAfter.tracks.main.status, "running");
  assert.equal(stateAfter.pendingGate, null);
  assert.match(fs.readFileSync(path.join(projDir, "DECISIONS.md"), "utf8"), /unblock/);

  const detailAfter = await httpRequest(`${baseUrl}/api/projects/${slug}?refresh=1`);
  assert.equal(detailAfter.json.project.isBlockedPause, false);
  assert.equal(detailAfter.json.project.pendingGates.length, 0);

  const sentCalls = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean)
    .map((l) => JSON.parse(l).args)
    .filter((a) => a[0] === "agent" && a[1] === "send" && a[2] === sid);
  assert.equal(sentCalls.length, 1);
  assert.match(sentCalls[0][3], /解除暂停 · 继续推进/);

  // 3. 接力与立项提示词必须包含严禁裸停硬约束
  const firstSwitch = await httpRequest(`${baseUrl}/api/projects/${slug}/session/switch-model`, {
    method: "POST",
    headers,
    json: { hostId: "antigravity", modelId: "gemini-4-carbon", effort: "high" },
  });
  assert.equal(firstSwitch.status,200,JSON.stringify(firstSwitch.json));
  const nextLaunch = await httpRequest(`${baseUrl}/api/projects/launch`, {
    method: "POST",
    headers,
    json: { skill: "scenic-history-video", brief: "新片约束测试", slug: "guard-test-proj", mode: "pm", hostId: "antigravity" },
  });
  assert.equal(nextLaunch.status,200,JSON.stringify(nextLaunch.json));
  const launches = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean)
    .map((l) => JSON.parse(l).args)
    .filter((a) => a[0] === "agent" && a[1] === "launch");
  assert.equal(launches.length, 2);
  for (const call of launches) {
    const promptText = call[call.indexOf("--prompt") + 1];
    assert.match(promptText, /严禁设置 pendingGate: null 后裸停/);
    assert.match(promptText, /严禁把同一项变更拆成/);
    assert.match(promptText, /合并为同一次门禁拍板/);
  }

  // 4. 手动 blocked_resolution 阻塞态切换主控模型后自动恢复 running 并清理门禁
  const manualBlockedSlug = "demo-manual-blocked-switch";
  const manualBlockedDir = path.join(travelRoot, "projects", manualBlockedSlug);
  const manualSid = "orca_session_id:bbbb2222-3333-4444-5555-666677778888";
  writeJson(path.join(manualBlockedDir, ".workbench", "state.json"), {
    schema: 1,
    slug: manualBlockedSlug,
    title: "手动阻塞接力片",
    skill: "scenic-history-video",
    status: "blocked",
    currentStageLabel: "等待主人处理阻塞",
    tracks: { main: { status: "blocked", stage: "等待主人处理阻塞" } },
    pendingGate: {
      gateId: "gate-manual-unblock-1",
      kind: "blocked_resolution",
      scope: "unblock",
      title: "需要处理阻塞",
      canonicalApproveText: "解除暂停继续推进",
    },
    lastRejectedGate: { scope: "unblock", note: "old" },
    orca: { mode: "direct", sessionId: manualSid, hostId: "codex" },
  });
  await httpRequest(`${baseUrl}/api/projects?refresh=1`);
  const manualSwitchRes = await httpRequest(`${baseUrl}/api/projects/${manualBlockedSlug}/session/switch-model`, {
    method: "POST",
    headers,
    json: { hostId: "antigravity", modelId: "gemini-4-carbon", effort: "high" },
  });
  assert.equal(manualSwitchRes.status, 200, JSON.stringify(manualSwitchRes.json));
  const manualStateAfter = JSON.parse(fs.readFileSync(path.join(manualBlockedDir, ".workbench", "state.json"), "utf8"));
  assert.equal(manualStateAfter.status, "running");
  assert.equal(manualStateAfter.tracks.main.status, "running");
  assert.equal(manualStateAfter.pendingGate, null);
  assert.equal(manualStateAfter.lastRejectedGate, null);

  // 5. 正常业务审片门禁 C01 切换主控模型时保留原 pendingGate 不误清
  const bizGateSlug = "demo-biz-gate-switch";
  const bizGateDir = path.join(travelRoot, "projects", bizGateSlug);
  const bizGate = {
    gateId: "gate-biz-c01",
    kind: "engine_approval",
    scope: "C01",
    title: "审阅 C01",
    canonicalApproveText: "同意按此预览继续",
  };
  writeJson(path.join(bizGateDir, ".workbench", "state.json"), {
    schema: 1,
    slug: bizGateSlug,
    title: "业务门禁保留片",
    skill: "scenic-history-video",
    status: "needs_user",
    currentStageLabel: "等待审阅 C01",
    tracks: { main: { status: "needs_user", stage: "等待审阅 C01" } },
    pendingGate: bizGate,
    orca: { mode: "direct", sessionId: "orca_session_id:cccc3333-4444-5555-6666-777788889999", hostId: "codex" },
  });
  await httpRequest(`${baseUrl}/api/projects?refresh=1`);
  const bizSwitchRes = await httpRequest(`${baseUrl}/api/projects/${bizGateSlug}/session/switch-model`, {
    method: "POST",
    headers,
    json: { hostId: "antigravity", modelId: "gemini-4-carbon", effort: "high" },
  });
  assert.equal(bizSwitchRes.status, 409, JSON.stringify(bizSwitchRes.json));
  const bizStateAfter = JSON.parse(fs.readFileSync(path.join(bizGateDir, ".workbench", "state.json"), "utf8"));
  assert.equal(bizStateAfter.status, "needs_user");
  assert.equal(bizStateAfter.orca.sessionId,"orca_session_id:cccc3333-4444-5555-6666-777788889999");
  assert.deepEqual(bizStateAfter.pendingGate, bizGate);
});

test("orphan idle stall detection promotes done session without pendingGate and clears on running subagent or retry", async (t) => {
  const tmp = fixtureDir("wb-idle-stall-");
  const travelRoot = path.join(tmp, "travel");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(path.join(travelRoot, "projects"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const oldIso = "2026-12-28T01:00:00+08:00";
  const stalledSlug = "demo-idle-orphan";
  const stalledSid = "orca_session_id:1111aaaa-2222-3333-4444-555566660001";
  writeJson(path.join(travelRoot, "projects", stalledSlug, ".workbench", "state.json"), {
    schema: 1,
    slug: stalledSlug,
    title: "无门禁停步片",
    skill: "scenic-history-video",
    status: "running",
    updatedAt: oldIso,
    currentStageLabel: "Step 3 · 等待决定",
    tracks: { main: { status: "running", stage: "Step 3 · 等待决定" } },
    orca: { mode: "direct", sessionId: stalledSid, chatId: stalledSid.replace("orca_session_id:", ""), hostId: "codex" },
    agents: [],
    pendingGate: null,
  });

  const subSlug = "demo-idle-with-subagent";
  const subSid = "orca_session_id:1111aaaa-2222-3333-4444-555566660002";
  writeJson(path.join(travelRoot, "projects", subSlug, ".workbench", "state.json"), {
    schema: 1,
    slug: subSlug,
    title: "子代理仍在跑",
    skill: "scenic-history-video",
    status: "running",
    updatedAt: "2026-12-29T12:00:00+08:00",
    tracks: { main: { status: "running", stage: "Step 3 · 并行渲染中" } },
    orca: { mode: "direct", sessionId: subSid, chatId: subSid.replace("orca_session_id:", ""), hostId: "codex" },
    agents: [{ stage: "Step 3", role: "worker", status: "running" }],
    pendingGate: null,
  });

  const workSlug = "demo-working-normal";
  const workSid = "orca_session_id:1111aaaa-2222-3333-4444-555566660003";
  writeJson(path.join(travelRoot, "projects", workSlug, ".workbench", "state.json"), {
    schema: 1,
    slug: workSlug,
    title: "正常工作中",
    skill: "scenic-history-video",
    status: "running",
    updatedAt: "2026-12-29T12:00:00+08:00",
    tracks: { main: { status: "running", stage: "Step 3 · 生成中" } },
    orca: { mode: "direct", sessionId: workSid, chatId: workSid.replace("orca_session_id:", ""), hostId: "codex" },
    pendingGate: null,
  });

  const stateFile = path.join(binDir, "stub-state.json");
  writeJson(stateFile, {
    reads: {
      [stalledSid]: {
        ok: true,
        result: {
          orcaSessionId: stalledSid,
          agent: "codex",
          state: "done",
          entries: [
            { kind: "message", role: "user", text: "继续" },
            { kind: "message", role: "assistant", text: "我已暂停在线生成，等待你决定是否废弃旧单并继续。" },
          ],
        },
      },
      [subSid]: {
        ok: true,
        result: {
          orcaSessionId: subSid,
          agent: "codex",
          state: "done",
          entries: [{ kind: "message", role: "assistant", text: "正在等待子 Agent 完成" }],
        },
      },
      [workSid]: {
        ok: true,
        result: {
          orcaSessionId: workSid,
          agent: "codex",
          state: "working",
          entries: [{ kind: "message", role: "assistant", text: "正在执行" }],
        },
      },
    },
  });

  const { stubPath } = createProgrammableOrcaStub(binDir, stateFile);
  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([{ path: travelRoot, kind: "travel", external: false }]);

  const app = createWorkbenchServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    orcaBin: stubPath,
    runtimePollMs: 120,
    idleStallGraceMs: 80,
    statePollMs: 0,
  });
  const addr = await app.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const headers = { "x-workbench-csrf": app.csrfToken };

  t.after(async () => {
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const found = await waitFor(async () => {
    const res = await httpRequest(`${baseUrl}/api/projects/${stalledSlug}`);
    return res.json?.project?.idleStall?.state === "idle_without_gate" ? res.json.project : null;
  }, { timeoutMs: 3000, intervalMs: 50 });

  assert.ok(found, "应自动识别无门禁孤儿停机");
  assert.match(found.idleStall.lastAssistantText, /等待你决定是否废弃旧单并继续/);

  const listRes = await httpRequest(`${baseUrl}/api/projects`);
  assert.equal(listRes.json.projects[0].slug, stalledSlug, "孤儿停机项目应置顶排在第 0 档");
  assert.equal(listRes.json.projects[0].hasIdleStall, true);

  const subRes = await httpRequest(`${baseUrl}/api/projects/${subSlug}`);
  assert.equal(subRes.json.project.idleStall, null, "有运行中子 Agent 的项目不得误报孤儿停机");
  const workRes = await httpRequest(`${baseUrl}/api/projects/${workSlug}`);
  assert.equal(workRes.json.project.idleStall, null, "working 状态项目不得误报孤儿停机");

  // 唤醒消息后应立即清除 idleStall 并在宽限期内不闪回
  const retryRes = await httpRequest(`${baseUrl}/api/projects/${stalledSlug}/session/retry`, {
    method: "POST",
    headers,
    json: { prompt: "请继续并挂出 pendingGate" },
  });
  assert.equal(retryRes.status, 200);
  const afterRetry = await httpRequest(`${baseUrl}/api/projects/${stalledSlug}`);
  assert.equal(afterRetry.json.project.idleStall, null);
});

test("右栏跨厂商异构盲审流与 budgets.gflow 点数预算台账渲染与逻辑", async () => {
  const {
    classifyAgentRole,
    formatCompactModel,
    formatProviderFamily,
    analyzeAgents,
    renderAgentsBlock,
    renderBudgetBlock,
  } = await import("../web/views/cockpit.mjs");

  // 角色归类、厂商规范名与模型简称
  assert.equal(classifyAgentRole({ role: "writer", label: "脚本执笔" }), "writer");
  assert.equal(classifyAgentRole({ role: "worker", label: "第三章分镜细化" }), "writer");
  assert.equal(classifyAgentRole({ role: "worker", label: "第三章复核", verdict: "PASS" }), "reviewer");
  assert.equal(classifyAgentRole({ role: "bot-3", label: "工程审核" }), "reviewer");
  assert.equal(formatProviderFamily("openai"), "OpenAI");
  assert.equal(formatProviderFamily("zai"), "Z.AI");
  assert.equal(formatCompactModel("gemini-4-neon", "antigravity"), "Neon");
  assert.equal(formatCompactModel("gpt-6.3-astra", "codex"), "Astra");
  assert.equal(formatCompactModel("claude-sonnet-5-6", "claude"), "Sonnet 5.6");

  // a) status: completed 的 writer 显示「已交稿」，长句 verdict 不塞入状态槽
  const longVerdict = "原稿四件验收，数量与动作歧义已在 r2 校订";
  const singleWriterHtml = renderAgentsBlock({
    slug: "demo-audit",
    skill: "scenic-history-video",
    agents: [
      {
        stage: "step2-narration",
        role: "writer",
        label: "口播稿执笔",
        agent: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
        providerFamily: "google",
        status: "completed",
        verdict: longVerdict,
        updatedAt: "2026-12-29T10:00:00Z",
        reportPath: "docs/script-v2.md",
      },
    ],
  }, true);
  assert.match(singleWriterHtml, /<span class="wb-agent-status wb-pass">已交稿<\/span>/);
  assert.doesNotMatch(singleWriterHtml, /待推进/);
  assert.match(singleWriterHtml, new RegExp(`<div class="wb-agent-note">${longVerdict}</div>`));
  assert.match(singleWriterHtml, /Google Neon \(high\)/);
  assert.match(singleWriterHtml, /打开<\/button>/);

  // b) & c) 按 updatedAt 最新倒序，超 5 条折叠；followUpOf 链化解历史 BLOCK，未化解 BLOCK 置顶高亮
  const chainedProject = {
    slug: "demo-chain",
    skill: "scenic-history-video",
    agents: [
      {
        dispatchId: "d-1",
        stage: "step3-table-v9",
        role: "bot-3",
        label: "初审 v9",
        model: "gpt-6.3-astra",
        effort: "low",
        providerFamily: "openai",
        status: "completed",
        verdict: "BLOCK",
        updatedAt: "2026-12-28T01:00:00Z",
      },
      {
        dispatchId: "d-2",
        followUpOf: "d-1",
        stage: "step3-table-v10",
        role: "bot-3",
        label: "复检 v10",
        model: "gpt-6.3-astra",
        providerFamily: "openai",
        status: "completed",
        verdict: "BLOCK",
        updatedAt: "2026-12-28T05:00:00Z",
      },
      {
        dispatchId: "d-3",
        followUpOf: "d-2",
        stage: "step3-table-audit-v10",
        role: "bot-3",
        label: "复检 v10 r2",
        model: "gpt-6.3-astra",
        providerFamily: "openai",
        status: "completed",
        verdict: "PASS",
        updatedAt: "2026-12-28T09:00:00Z",
      },
      {
        dispatchId: "d-4",
        stage: "step2-voice",
        role: "writer",
        label: "二审改稿 r1",
        model: "gemini-4-helium",
        providerFamily: "google",
        status: "completed",
        updatedAt: "2026-12-29T08:00:00Z",
      },
      {
        dispatchId: "d-5",
        stage: "step2-voice",
        role: "writer",
        label: "二审改稿 r2",
        model: "gemini-4-carbon",
        providerFamily: "google",
        status: "completed",
        updatedAt: "2026-12-29T10:00:00Z",
      },
      {
        dispatchId: "d-6",
        stage: "step4-chunk",
        role: "reviewer",
        label: "分镜最新审查",
        model: "gpt-6.3-astra",
        providerFamily: "openai",
        status: "completed",
        verdict: "PASS",
        updatedAt: "2026-12-29T12:00:00Z",
      },
      {
        dispatchId: "d-7",
        stage: "step1-route",
        role: "reviewer",
        label: "未解拦截项",
        model: "claude-sonnet-5-6",
        providerFamily: "anthropic",
        status: "completed",
        verdict: "BLOCK",
        updatedAt: "2026-12-27T08:00:00Z",
      },
    ],
  };

  const chainAnalysis = analyzeAgents(chainedProject.agents);
  // d) 同阶段两轮 writer 同为 Google 不误报碰撞
  assert.equal(chainAnalysis.hasCollision, false);
  // 未化解拦截排第一，其次按 updatedAt 最新倒序
  assert.equal(chainAnalysis.items[0].dispatchId, "d-7");
  assert.equal(chainAnalysis.items[0].statusText, "拦截");
  assert.equal(chainAnalysis.items[1].dispatchId, "d-6");
  assert.equal(chainAnalysis.items[2].dispatchId, "d-5");
  // d-1 与 d-2 通过 followUpOf 链被 d-3 PASS 化解
  const d1 = chainAnalysis.items.find((x) => x.dispatchId === "d-1");
  const d2 = chainAnalysis.items.find((x) => x.dispatchId === "d-2");
  assert.equal(d1.isResolvedBlock, true);
  assert.equal(d1.statusText, "曾退修 · 已过");
  assert.equal(d2.isResolvedBlock, true);
  assert.equal(d2.statusText, "曾退修 · 已过");

  const chainHtml = renderAgentsBlock(chainedProject, false, {
    activeStep: { id: "step3_samples" },
    activeStepCode: "S3",
    agentsFilter: "all",
    agentsHistoryOpen: false,
  });
  assert.match(chainHtml, /异构合规/);
  assert.match(chainHtml, /查看更早记录（其余 2 条）/);
  assert.match(chainHtml, /当前工序 \(S3\)/);
  // 当前工序筛选仅保留 step3-*
  const stepFilteredHtml = renderAgentsBlock(chainedProject, false, {
    activeStep: { id: "step3_samples" },
    activeStepCode: "S3",
    agentsFilter: "step",
  });
  assert.match(stepFilteredHtml, /初审 v9/);
  assert.doesNotMatch(stepFilteredHtml, /分镜最新审查/);
  assert.doesNotMatch(stepFilteredHtml, /查看更早记录/);

  // d) 同阶段 writer 与 reviewer 同为 Google（含 -audit 后缀归一）准确报碰撞
  const collisionAnalysis = analyzeAgents([
    { stage: "step3-table-v10", role: "writer", label: "执笔", providerFamily: "google", status: "completed" },
    { stage: "step3-table-audit-v10", role: "reviewer", label: "盲审", providerFamily: "google", status: "completed", verdict: "PASS" },
  ]);
  assert.equal(collisionAnalysis.hasCollision, true);
  const collisionHtml = renderAgentsBlock({
    slug: "demo-hit",
    skill: "scenic-history-video",
    agents: [
      { stage: "step3-table-v10", role: "writer", label: "执笔", providerFamily: "google", status: "completed" },
      { stage: "step3-table-audit-v10", role: "reviewer", label: "盲审", providerFamily: "google", status: "completed", verdict: "PASS" },
    ],
  });
  assert.match(collisionHtml, /同厂商碰撞需核查/);
  assert.match(collisionHtml, /is-violation/);

  // e) budgets.gflow 点数预算台账与余额快照渲染
  const gflowHtml = renderBudgetBlock({
    budgets: {
      gflow: {
        spentCredits: 42,
        pendingCredits: 12,
        activeLimit: 120,
        hardLimit: 200,
        estimatedVideoCredits: 159,
        accountCap: 350,
        balanceAtCheck: 24958,
      },
      twoStrikeAlerts: [],
    },
  });
  assert.match(gflowHtml, /预算台账与止损警示/);
  assert.match(gflowHtml, /Flow 当前档点数/);
  assert.match(gflowHtml, /42 \+ 12 待核 \/ 120 点/);
  assert.match(gflowHtml, /Flow 本片硬上限/);
  assert.match(gflowHtml, /42 \+ 12 待核 \/ 200 点/);
  assert.match(gflowHtml, /预计动态 159 点 · 跨片总限 350 点 · 余额快照 24,958 点/);
});

test("item 382：附件上传、画布抓帧元数据、/api/media 安全放行、gates/decide 签批零污染与 session/message 直发", async () => {
  const tmp = fixtureDir("wb-attach-");
  const travelRoot = path.join(tmp, "travel");
  const videoRoot = path.join(tmp, "video");
  const dataDir = path.join(tmp, "data");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(path.join(travelRoot, "projects"), { recursive: true });
  fs.mkdirSync(videoRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const { stubPath, logFile } = createFakeOrcaStub(binDir);
  const projDir = path.join(travelRoot, "projects", "bell-demo");
  fs.mkdirSync(path.join(projDir, "chunks", "C02"), { recursive: true });
  fs.mkdirSync(path.join(projDir, "reviews"), { recursive: true });

  // 构造满足 wb_sign.py 自动签名校验的真实分段文件与 hash
  const previewBuf = Buffer.from("fake-c02-preview-bytes");
  const outputBuf = Buffer.from("fake-c02-output-bytes");
  const boardBuf = Buffer.from("fake-c02-board-bytes");
  const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
  fs.writeFileSync(path.join(projDir, "chunks", "C02", "preview.mp4"), previewBuf);
  fs.writeFileSync(path.join(projDir, "chunks", "C02", "output.mp4"), outputBuf);
  fs.writeFileSync(path.join(projDir, "chunks", "C02", "board.png"), boardBuf);

  const chunkSig = crypto.createHash("sha256").update("bell-demo-C02-sig").digest("hex");
  const manifestObj = {
    schema: 1,
    profile: "scenic",
    canvas: { width: 1080, height: 1920, fps: 30 },
    chunks: [
      {
        id: "C02",
        start: 1841,
        end: 2843,
        signature: chunkSig,
        preview: { path: "chunks/C02/preview.mp4", sha256: sha(previewBuf) },
        output: { path: "chunks/C02/output.mp4", sha256: sha(outputBuf) },
        board: { path: "chunks/C02/board.png", sha256: sha(boardBuf) },
        shots: [{ shotId: "S07", frameStart: 2200, frameEnd: 2300 }],
      },
    ],
    total_frames: 2843,
  };
  writeJson(path.join(projDir, "render-manifest.json"), manifestObj);
  writeJson(path.join(projDir, "scenic.json"), { slug: "bell-demo", title: "钟楼测试" });
  writeJson(path.join(projDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "bell-demo",
    title: "钟楼测试",
    skill: "scenic-history-video",
    status: "needs_user",
    orca: {
      sessionId: "orca_session_id:bbbb1111-2222-3333-4444-555566667777",
      chatId: "bbbb1111-2222-3333-4444-555566667777",
    },
    pendingGate: {
      gateId: "gate-bell-demo-C02",
      kind: "engine_approval",
      scope: "C02",
      title: "C02 预览待拍板",
      canonicalApproveText: "同意按此预览继续",
    },
  });
  fs.writeFileSync(path.join(projDir, ".env"), "SECRET_KEY=top-secret");

  // 无绑定会话的现代项目（验证 400 no_active_session）
  const unboundDir = path.join(travelRoot, "projects", "unbound-demo");
  writeJson(path.join(unboundDir, "scenic.json"), { slug: "unbound-demo", title: "未绑定项目" });
  writeJson(path.join(unboundDir, ".workbench", "state.json"), {
    schema: 1,
    slug: "unbound-demo",
    title: "未绑定项目",
    skill: "scenic-history-video",
    status: "running",
    orca: {},
  });

  // 只读历史旧片
  const legacyDir = path.join(videoRoot, "legacy-demo");
  fs.mkdirSync(path.join(legacyDir, "output"), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "output", "demo.mp4"), Buffer.from("legacy-mp4"));

  const frozenHashesBefore = {
    manifest: sha(fs.readFileSync(path.join(projDir, "render-manifest.json"))),
    scenic: sha(fs.readFileSync(path.join(projDir, "scenic.json"))),
    preview: sha(fs.readFileSync(path.join(projDir, "chunks", "C02", "preview.mp4"))),
    output: sha(fs.readFileSync(path.join(projDir, "chunks", "C02", "output.mp4"))),
    board: sha(fs.readFileSync(path.join(projDir, "chunks", "C02", "board.png"))),
  };

  // 1x1 合法 PNG
  const tinyPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  const prevRoots = process.env.WORKBENCH_DEFAULT_ROOTS;
  const prevOrca = process.env.WORKBENCH_ORCA_BIN;
  process.env.WORKBENCH_DEFAULT_ROOTS = JSON.stringify([
    { path: travelRoot, kind: "travel", external: true },
    { path: videoRoot, kind: "video", external: false },
  ]);
  process.env.WORKBENCH_ORCA_BIN = stubPath;

  const app = createWorkbenchServer({ dataDir, host: "127.0.0.1", port: 0, orcaBin: stubPath });
  const addr = await app.listen();
  const baseUrl = `http://${addr.host}:${addr.port}`;
  const headers = { "x-workbench-csrf": app.csrfToken };

  try {
    // 1. 校验 scanner 暴露分段帧区间与镜头表
    const detail = await httpRequest(`${baseUrl}/api/projects/bell-demo`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.project.chunkRanges.length, 1);
    assert.equal(detail.json.project.chunkRanges[0].id, "C02");
    assert.equal(detail.json.project.chunkRanges[0].frameStart, 1841);
    assert.equal(detail.json.project.chunkRanges[0].frameEnd, 2843);
    assert.equal(detail.json.project.chunkRanges[0].previewRelPath, "chunks/C02/preview.mp4");
    assert.equal(detail.json.project.shots[0].shotId, "S07");

    // 2. 上传拒绝危险后缀与只读旧片
    for (const badName of ["xss.html", "icon.svg", "run.sh", "script.js", "hack.mjs", "env.env"]) {
      const badRes = await httpRequest(`${baseUrl}/api/projects/bell-demo/attachments`, {
        method: "POST",
        headers,
        json: { files: [{ name: badName, mimeType: "text/plain", dataBase64: Buffer.from("x").toString("base64") }] },
      });
      assert.equal(badRes.status, 400, `${badName} 应被拒绝`);
      assert.equal(badRes.json.error, "unsupported_attachment_type");
    }
    const legacyUpload = await httpRequest(`${baseUrl}/api/projects/legacy-demo/attachments`, {
      method: "POST",
      headers,
      json: { files: [{ name: "a.png", mimeType: "image/png", dataBase64: tinyPngBase64 }] },
    });
    assert.equal(legacyUpload.status, 400);
    assert.equal(legacyUpload.json.error, "legacy_project_read_only");

    // 3. 合法上传画布抓帧 PNG + 普通图片/文稿 + 短假 HEIC（优雅降级不崩溃）
    const upRes = await httpRequest(`${baseUrl}/api/projects/bell-demo/attachments`, {
      method: "POST",
      headers,
      json: {
        files: [
          {
            name: "canvas-C02-F2213.png",
            mimeType: "image/png",
            dataBase64: tinyPngBase64,
            kind: "canvas_frame",
            frameMeta: {
              sourceRelPath: "chunks/C02/preview.mp4",
              mode: "video",
              aspect: "9x16",
              fps: 30,
              currentTimeSec: 12.4,
              localFrame: 372,
              globalFrame: 2213,
              chunkId: "C02",
              shotId: "S07",
              withRuler: true,
            },
          },
          {
            name: "参考图_屋脊.png",
            mimeType: "image/png",
            dataBase64: tinyPngBase64,
            kind: "upload",
          },
          {
            name: "校对意见.md",
            mimeType: "text/markdown",
            dataBase64: Buffer.from("# 修改清单\n- 第 3 句慢半拍\n").toString("base64"),
            kind: "upload",
          },
          {
            name: "photo.heic",
            mimeType: "image/heic",
            dataBase64: Buffer.from("short-heic-stub").toString("base64"),
            kind: "upload",
          },
        ],
      },
    });
    assert.equal(upRes.status, 200);
    assert.equal(upRes.json.attachments.length, 4);
    const [frameAtt, refImgAtt, docAtt] = upRes.json.attachments;
    assert.match(frameAtt.relPath, /^\.workbench\/uploads\/\d{8}-\d{6}-[0-9a-f]{6}-canvas-C02-F2213\.png$/);
    assert.equal(frameAtt.isImage, true);
    assert.equal(frameAtt.kind, "canvas_frame");
    assert.equal(frameAtt.frameMeta.globalFrame, 2213);
    assert.equal(docAtt.isImage, false);
    assert.equal(fs.existsSync(path.join(projDir, frameAtt.relPath)), true);

    // 4. /api/media 可预览上传图，但仍严格拦截 .env、.workbench/state.json 与 events.jsonl
    const previewRes = await httpGet(`${baseUrl}${frameAtt.previewUrl}`);
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers["content-type"], "image/png");
    assert.equal((await httpGet(`${baseUrl}/api/media?root=bell-demo&path=.env`)).status, 403);
    assert.equal((await httpGet(`${baseUrl}/api/media?root=bell-demo&path=.workbench/state.json`)).status, 403);
    assert.equal((await httpGet(`${baseUrl}/api/media?root=bell-demo&path=.workbench/events.jsonl`)).status, 403);

    // 5. 冻结文件哈希零污染
    const frozenHashesAfter = {
      manifest: sha(fs.readFileSync(path.join(projDir, "render-manifest.json"))),
      scenic: sha(fs.readFileSync(path.join(projDir, "scenic.json"))),
      preview: sha(fs.readFileSync(path.join(projDir, "chunks", "C02", "preview.mp4"))),
      output: sha(fs.readFileSync(path.join(projDir, "chunks", "C02", "output.mp4"))),
      board: sha(fs.readFileSync(path.join(projDir, "chunks", "C02", "board.png"))),
    };
    assert.deepEqual(frozenHashesAfter, frozenHashesBefore);

    // 6. 伪造越界路径被 400 拦截
    for (const forgedRel of [
      ".workbench/uploads/../../scenic.json",
      "../unbound-demo/.workbench/state.json",
      ".workbench/state.json",
    ]) {
      const forgedGate = await httpRequest(`${baseUrl}/api/projects/bell-demo/gates/decide`, {
        method: "POST",
        headers,
        json: { gateId:"gate-bell-demo-C02", scope: "C02", action: "reject", note: "测试", attachments: [{ relPath: forgedRel }] },
      });
      assert.equal(forgedGate.status, 400, `伪造路径 ${forgedRel} 应返回 400`);
      assert.equal(forgedGate.json.error, "attachment_path_forbidden");
    }

    // 7. reject 无文字无附件仍返回 400 reject_note_required
    const emptyRej = await httpRequest(`${baseUrl}/api/projects/bell-demo/gates/decide`, {
      method: "POST",
      headers,
      json: { gateId:"gate-bell-demo-C02", scope: "C02", action: "reject", note: "  ", attachments: [] },
    });
    assert.equal(emptyRej.status, 400);
    assert.equal(emptyRej.json.error, "reject_note_required");

    // 8. approve 携带抓帧与上传附件：wb_sign.py 落签 100% 通过且 Orca 消息含帧坐标与绝对路径
    const approveRes = await httpRequest(`${baseUrl}/api/projects/bell-demo/gates/decide`, {
      method: "POST",
      headers,
      json: {
        gateId: "gate-bell-demo-C02",
        scope: "C02",
        action: "approve",
        attachments: [frameAtt, refImgAtt],
      },
    });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.json.ok, true);

    const userReceipt = JSON.parse(fs.readFileSync(path.join(projDir, "reviews", "C02-user.json"), "utf8"));
    assert.equal(userReceipt.decision, "APPROVED");
    // 确保 wb_sign.py 的原始决定句未被附件路径污染，且 verify 通过
    const userMdFirstLine = fs.readFileSync(path.join(projDir, "reviews", "C02-user.md"), "utf8").split("\n")[0];
    assert.equal(userMdFirstLine, "同意按此预览继续");
    const verifyOut = execFileSync("python3", ["scripts/wb_sign.py", "verify", "--project", projDir, "--scope", "C02", "--role", "user"], { encoding: "utf8" });
    assert.equal(JSON.parse(verifyOut).ok, true);

    const callsAfterApprove = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l).args);
    const approveSend = callsAfterApprove.filter((a) => a[0] === "agent" && a[1] === "send").at(-1);
    assert.ok(approveSend);
    const approveMsg = approveSend[3];
    assert.match(approveMsg, /^同意按此预览继续/);
    assert.match(approveMsg, /\[画布抓帧 #1\]/);
    assert.match(approveMsg, /全局帧：F2213/);
    assert.match(approveMsg, /段内帧：F372/);
    assert.match(approveMsg, /分段：C02/);
    assert.match(approveMsg, /镜号：S07/);
    assert.match(approveMsg, /已叠五分区甜区标尺/);
    assert.ok(approveMsg.includes(path.join(fs.realpathSync(projDir), frameAtt.relPath)));
    assert.match(approveMsg, /\[主人附件 #2\]/);
    assert.match(approveMsg, /参考图_屋脊\.png/);

    // 9. reject 仅附带画布帧不填文字也可发出
    const reviewState = path.join(projDir, ".workbench", "state.json");
    writeJson(reviewState, { ...JSON.parse(fs.readFileSync(reviewState)),
      pendingGate:{ gateId:"gate-bell-demo-C02", kind:"engine_approval", scope:"C02", signature:"c".repeat(64) } });
    const rejWithFrame = await httpRequest(`${baseUrl}/api/projects/bell-demo/gates/decide`, {
      method: "POST",
      headers,
      json: { gateId:"gate-bell-demo-C02", scope: "C02", action: "reject", note: "", signature:"c".repeat(64), attachments: [frameAtt] },
    });
    assert.equal(rejWithFrame.status, 200);
    const rejSend = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l).args)
      .filter((a) => a[0] === "agent" && a[1] === "send").at(-1);
    assert.match(rejSend[3], /【打回返修 · C02】/);
    assert.match(rejSend[3], /\[画布抓帧 #1\]/);

    // 10. POST /api/projects/:slug/session/message 校验
    const emptyMsg = await httpRequest(`${baseUrl}/api/projects/bell-demo/session/message`, {
      method: "POST",
      headers,
      json: { text: "  ", attachments: [] },
    });
    assert.equal(emptyMsg.status, 400);
    assert.equal(emptyMsg.json.error, "message_empty");

    const noSessMsg = await httpRequest(`${baseUrl}/api/projects/unbound-demo/session/message`, {
      method: "POST",
      headers,
      json: { text: "你好" },
    });
    assert.equal(noSessMsg.status, 400);
    assert.equal(noSessMsg.json.error, "no_active_session");

    const pureAttMsg = await httpRequest(`${baseUrl}/api/projects/bell-demo/session/message`, {
      method: "POST",
      headers,
      json: { text: "", attachments: [docAtt] },
    });
    assert.equal(pureAttMsg.status, 200);
    assert.equal(pureAttMsg.json.sentAttachmentsCount, 1);
    assert.ok(pureAttMsg.json.requestId);
    const pureSend = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l).args)
      .filter((a) => a[0] === "agent" && a[1] === "send").at(-1);
    assert.match(pureSend[3], /^请查看附带的画面\/文件并按此跟进处理。/);
    assert.match(pureSend[3], /校对意见\.md/);

    const textAttMsg = await httpRequest(`${baseUrl}/api/projects/bell-demo/session/message`, {
      method: "POST",
      headers,
      json: { text: "这里字号稍微放大一点", attachments: [frameAtt, refImgAtt] },
    });
    assert.equal(textAttMsg.status, 200);
    assert.equal(textAttMsg.json.sentAttachmentsCount, 2);

    const eventsLines = fs.readFileSync(path.join(projDir, ".workbench", "events.jsonl"), "utf8")
      .trim().split("\n").map((l) => JSON.parse(l));
    const ownerEvents = eventsLines.filter((ev) => ev.kind === "owner_message");
    assert.equal(ownerEvents.length, 2);
    assert.equal(ownerEvents[1].payload.text, "这里字号稍微放大一点");
    assert.equal(ownerEvents[1].payload.attachments.length, 2);
  } finally {
    await app.close();
    if (prevRoots === undefined) delete process.env.WORKBENCH_DEFAULT_ROOTS;
    else process.env.WORKBENCH_DEFAULT_ROOTS = prevRoots;
    if (prevOrca === undefined) delete process.env.WORKBENCH_ORCA_BIN;
    else process.env.WORKBENCH_ORCA_BIN = prevOrca;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
