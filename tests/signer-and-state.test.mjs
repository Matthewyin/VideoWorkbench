import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const WB_SIGN = path.join(REPO_ROOT, "scripts", "wb_sign.py");
const WB_STATE = path.join(REPO_ROOT, "scripts", "wb_state.py");
const AGENTS_ROOT = process.env.WORKBENCH_AGENTS_ROOT || path.join(os.homedir(), ".agents");
const COMMON_DIR = path.join(AGENTS_ROOT, "skills/scenic-history-video/scripts/engine");
const PROJECT_PY = path.join(AGENTS_ROOT, "references/video-production/scripts/project.py");
const TEMPLATES_DIR = path.join(AGENTS_ROOT, "references/video-production/templates");

const FALLBACK_SCENIC_TEMPLATE = {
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
};

function loadScenicTemplate() {
  const tokensPath = path.join(TEMPLATES_DIR, "design-tokens.json");
  if (fs.existsSync(tokensPath)) {
    const parsed = JSON.parse(fs.readFileSync(tokensPath, "utf-8"));
    if (parsed?.scenic) return parsed.scenic;
  }
  return FALLBACK_SCENIC_TEMPLATE;
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function runPy(script, args, opts = {}) {
  const res = spawnSync("python3", [script, ...args], {
    encoding: "utf-8",
    cwd: opts.cwd || REPO_ROOT,
    env: { ...process.env, ...(opts.env || {}) },
  });
  let json = null;
  if (res.stdout && res.stdout.trim()) {
    json = JSON.parse(res.stdout.trim());
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function runPyAsync(script, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn("python3", [script, ...args], {
      cwd: opts.cwd || REPO_ROOT,
      env: { ...process.env, ...(opts.env || {}) },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf-8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf-8")));
    child.on("close", (status) => {
      let json = null;
      if (stdout.trim()) {
        try {
          json = JSON.parse(stdout.trim());
        } catch {
          json = null;
        }
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function createFixtureProject(t, slug = "scenic-demo-wb") {
  const root = process.env.WORKBENCH_TEST_LOCK_DIR || os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, "wb-fixture-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, "research"), { recursive: true });
  fs.mkdirSync(path.join(dir, "chunks", "C01"), { recursive: true });

  // 创建立项配色文档，供真实 project.py check 核对
  fs.writeFileSync(
    path.join(dir, "research", "资料阶段计划.md"),
    [
      "# 资料阶段计划",
      "- **成片背景色**：#254F60",
      "- **主字幕字色**：#FFF8E7",
      "- **主字幕描边色**：#141414",
      "",
    ].join("\n"),
    "utf-8",
  );

  const scenicTemplate = loadScenicTemplate();
  const designTokens = {
    profile: "scenic",
    ...scenicTemplate,
    colors: {
      background: "#254F60",
      subtitle: "#FFF8E7",
      outline: "#141414",
    },
  };
  const designPath = path.join(dir, "design-tokens.json");
  fs.writeFileSync(designPath, JSON.stringify(designTokens, null, 2), "utf-8");

  const previewBuf = Buffer.from("fake-preview-mp4-bytes-v1");
  const outputBuf = Buffer.from("fake-output-mp4-bytes-v1");
  const boardBuf = Buffer.from("fake-board-png-bytes-v1");
  fs.writeFileSync(path.join(dir, "chunks", "C01", "preview.mp4"), previewBuf);
  fs.writeFileSync(path.join(dir, "chunks", "C01", "output.mp4"), outputBuf);
  fs.writeFileSync(path.join(dir, "chunks", "C01", "board.png"), boardBuf);

  const chunkSig = sha256Buffer(Buffer.from(`${slug}-C01-chunk-signature-v1`));
  const manifest = {
    schema: 1,
    profile: "scenic",
    version: "v1",
    canvas: scenicTemplate.canvas,
    seed: 123456,
    tools: {},
    audio: { mode: "tts", voice: null, bgm: null },
    inputs: {
      design: {
        path: "design-tokens.json",
        sha256: sha256Buffer(fs.readFileSync(designPath)),
      },
    },
    chunks: [
      {
        id: "C01",
        start: 0,
        end: 300,
        depends: ["design"],
        signature: chunkSig,
        preview: { path: "chunks/C01/preview.mp4", sha256: sha256Buffer(previewBuf) },
        output: { path: "chunks/C01/output.mp4", sha256: sha256Buffer(outputBuf) },
        board: { path: "chunks/C01/board.png", sha256: sha256Buffer(boardBuf) },
      },
    ],
    deliverables: [],
    total_frames: 300,
  };
  fs.writeFileSync(path.join(dir, "render-manifest.json"), JSON.stringify(manifest, null, 2), "utf-8");

  fs.writeFileSync(
    path.join(dir, "scenic.json"),
    JSON.stringify({ slug, title: "隔离验收样例", fixture: true }, null, 2),
    "utf-8",
  );

  return { dir, slug, manifest };
}

test("wb_sign 与真实 common.py approval/confirmed 全范围逐字符兼容且不建 .workbench", (t) => {
  const { dir, slug, manifest } = createFixtureProject(t);

  const cases = [
    { scope: "voice", inputs: { audioSha: sha256Buffer(Buffer.from("voice-1")) }, userRef: "msg_voice_20261227a", indRef: "rev_voice_20261227a", expectedPhrase: "同意按此版锁轴" },
    { scope: "samples-C01", inputs: { cards: ["a", "b"] }, userRef: "msg_samples_20261227a", indRef: "rev_samples_20261227a", expectedPhrase: "同意按此样张继续" },
    { scope: "C01", autoChunk: true, userRef: "msg_chunk_c01_2026a", indRef: "rev_chunk_c01_2026a", expectedPhrase: "同意按此预览继续" },
    { scope: "music-0", inputs: { trackSha: sha256Buffer(Buffer.from("bgm-0")) }, userRef: "msg_music_0_2026a", indRef: "rev_music_0_2026a", expectedPhrase: "同意使用本片的配乐" },
    { scope: "archival-selection", inputs: { photos: ["p1", "p2"] }, userRef: "msg_archival_sel_a", indRef: "rev_archival_sel_a", expectedPhrase: "同意按此版继续" },
    { scope: "archival-v1-cover-image", inputs: { image: sha256Buffer(Buffer.from("cover")) }, userRef: "msg_archival_cov_a", indRef: "rev_archival_cov_a", expectedPhrase: "同意按此版继续" },
    { scope: "title", inputs: { title: "城门为什么重修" }, userRef: "msg_title_20261227a", indRef: "rev_title_20261227a", expectedPhrase: "同意使用此标题" },
    { scope: "cover-A", inputs: { image: sha256Buffer(Buffer.from("cover-a")) }, userRef: "msg_cover_a_2026a", indRef: "rev_cover_a_2026a", expectedPhrase: "同意使用此封面" },
  ];

  for (const item of cases) {
    const phraseRes = runPy(WB_SIGN, ["canonical-phrase", "--scope", item.scope]);
    assert.equal(phraseRes.status, 0, phraseRes.stderr);
    assert.equal(phraseRes.json.phrase, item.expectedPhrase);

    const commonArgs = ["--project", dir, "--scope", item.scope];
    if (!item.autoChunk) {
      commonArgs.push("--inputs-json", JSON.stringify(item.inputs));
    }

    // 独立审核 PASS
    const indRes = runPy(WB_SIGN, [
      "sign",
      ...commonArgs,
      "--role",
      "independent",
      "--ref",
      item.indRef,
      "--note",
      `独立复核通过 ${item.scope}`,
    ]);
    assert.equal(indRes.status, 0, `${item.scope} ind: ${JSON.stringify(indRes.json)} ${indRes.stderr}`);
    assert.equal(indRes.json.ok, true);
    assert.equal(indRes.json.decision, "PASS");

    // 用户 APPROVED
    const userRes = runPy(WB_SIGN, [
      "sign",
      ...commonArgs,
      "--role",
      "user",
      "--ref",
      item.userRef,
      "--note",
      `用户拍板 ${item.scope}`,
    ]);
    assert.equal(userRes.status, 0, `${item.scope} user: ${JSON.stringify(userRes.json)} ${userRes.stderr}`);
    assert.equal(userRes.json.ok, true);
    assert.equal(userRes.json.decision, "APPROVED");
    assert.equal(userRes.json.idempotent, false);

    // 校验幂等：同 scope+role+signature+ref 重复签批不重复写 DECISIONS.md
    const decisionsBefore = fs.readFileSync(path.join(dir, "DECISIONS.md"), "utf-8");
    const dupRes = runPy(WB_SIGN, [
      "sign",
      ...commonArgs,
      "--role",
      "user",
      "--ref",
      item.userRef,
    ]);
    assert.equal(dupRes.status, 0, dupRes.stderr);
    assert.equal(dupRes.json.idempotent, true);
    const decisionsAfter = fs.readFileSync(path.join(dir, "DECISIONS.md"), "utf-8");
    assert.equal(decisionsAfter, decisionsBefore, `${item.scope} 幂等重复调用不应追加重复行`);

    // 调 wb_sign.py verify
    const verifyRes = runPy(WB_SIGN, ["verify", ...commonArgs, "--role", "user"]);
    assert.equal(verifyRes.status, 0, verifyRes.stderr);
    assert.equal(verifyRes.json.ok, true);
  }

  const hasCommonPy = fs.existsSync(path.join(COMMON_DIR, "common.py"));
  if (hasCommonPy) {
    // 直接用真实 common.py 的 approval() 与 confirmed() 验收全部范围
    const pyCheck = `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(COMMON_DIR)})
import common

os.chdir(${JSON.stringify(dir)})
cases = json.loads(${JSON.stringify(JSON.stringify(cases))})
for item in cases:
    if item.get("autoChunk"):
        mf = common.read("render-manifest.json")
        chunk = mf["chunks"][0]
        common.confirmed(chunk)
        assert chunk["state"] == "confirmed", chunk
        assert len(chunk["review"]) == 2, chunk["review"]
    else:
        ev = common.approval(item["scope"], item["inputs"], ("independent", "user"))
        assert len(ev) == 2, (item["scope"], ev)
print(json.dumps({"ok": True, "checked": len(cases)}))
`;
    const realCheck = spawnSync("python3", ["-c", pyCheck], { encoding: "utf-8" });
    assert.equal(realCheck.status, 0, `真实 common.py 验收失败:\nstdout=${realCheck.stdout}\nstderr=${realCheck.stderr}`);
    assert.equal(JSON.parse(realCheck.stdout).ok, true);
  } else {
    // 空白环境无 ~/.agents 时，使用标准库逐项复算签名、文件摘要与审批句式契约
    const fallbackCheck = `
import hashlib, json, os, pathlib

def key(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True, default=str).encode("utf-8")).hexdigest()

def digest(p):
    return hashlib.sha256(pathlib.Path(p).read_bytes()).hexdigest()

os.chdir(${JSON.stringify(dir)})
slug = ${JSON.stringify(slug)}
cases = json.loads(${JSON.stringify(JSON.stringify(cases))})
for item in cases:
    scope = item["scope"]
    if item.get("autoChunk"):
        mf = json.loads(pathlib.Path("render-manifest.json").read_text("utf-8"))
        chunk = mf["chunks"][0]
        inputs = {
            "signature": chunk["signature"],
            "preview": digest(chunk["preview"]["path"]),
            "output": digest(chunk["output"]["path"]),
            "board": digest(chunk["board"]["path"]),
        }
    else:
        inputs = item["inputs"]
    expected_sig = key([slug, scope, inputs])
    for role, dec, ref in (("independent", "PASS", item["indRef"]), ("user", "APPROVED", item["userRef"])):
        md_path = pathlib.Path("reviews") / f"{scope}-{role}.md"
        js_path = pathlib.Path("reviews") / f"{scope}-{role}.json"
        md_bytes = md_path.read_bytes()
        rec = json.loads(js_path.read_text("utf-8"))
        assert rec["scope"] == scope and rec["role"] == role and rec["decision"] == dec, rec
        assert rec["reference"] == ref and rec["signature"] == expected_sig, rec
        assert rec["sha256"] == hashlib.sha256(md_bytes).hexdigest(), rec
        lines = md_bytes.decode("utf-8").strip().splitlines()
        assert len(lines) == 2 and lines[1] == f"{ref} {role} {dec} {scope} {expected_sig}", lines
        if role == "user":
            assert lines[0] == item["expectedPhrase"], lines[0]
print(json.dumps({"ok": True, "checked": len(cases), "mode": "standalone"}))
`;
    const standaloneCheck = spawnSync("python3", ["-c", fallbackCheck], { encoding: "utf-8" });
    assert.equal(standaloneCheck.status, 0, `独立签名复算失败:\nstdout=${standaloneCheck.stdout}\nstderr=${standaloneCheck.stderr}`);
    assert.equal(JSON.parse(standaloneCheck.stdout).ok, true);
  }

  // wb_sign.py 绝不能在项目里新建 .workbench 目录
  assert.equal(fs.existsSync(path.join(dir, ".workbench")), false);
  // 生产锁默认在 /tmp，隔离夹具使用显式测试锁目录。
  const realDir = fs.realpathSync(dir);
  const lockHash = sha256Buffer(Buffer.from(realDir));
  assert.equal(fs.existsSync(path.join(process.env.WORKBENCH_TEST_LOCK_DIR || "/tmp", `wb-sign-${lockHash}.lock`)), true);

  // compute-signature 与 common.key 一致
  const sigRes = runPy(WB_SIGN, ["compute-signature", "--project", dir, "--scope", "C01"]);
  assert.equal(sigRes.status, 0, sigRes.stderr);
  assert.equal(sigRes.json.slug, slug);
  assert.equal(sigRes.json.inputs.signature, manifest.chunks[0].signature);
  assert.match(sigRes.json.signature, /^[0-9a-f]{64}$/);
});

test("wb_sign 拒绝非法 ref、角色编号碰撞、错误决定句、篡改与占用发布锁", (t) => {
  const { dir } = createFixtureProject(t);
  const inputsJson = JSON.stringify({ step: 1 });

  // 非法 ref 必须拦截
  for (const badRef of ["test-123", "mock_01", "pending_99", "00000000", "abc", "bad ref!", "reject_a1"]) {
    const res = runPy(WB_SIGN, [
      "sign",
      "--project",
      dir,
      "--scope",
      "title",
      "--ref",
      badRef,
      "--inputs-json",
      inputsJson,
    ]);
    assert.notEqual(res.status, 0, `应拦截非法 ref: ${badRef}`);
    assert.equal(res.json.ok, false);
  }

  // 先签 independent，再用相同 ref 签 user 应拦截碰撞
  const okInd = runPy(WB_SIGN, [
    "sign",
    "--project",
    dir,
    "--scope",
    "title",
    "--role",
    "independent",
    "--ref",
    "msg_shared_9988",
    "--inputs-json",
    inputsJson,
  ]);
  assert.equal(okInd.status, 0, okInd.stderr);

  const collideUser = runPy(WB_SIGN, [
    "sign",
    "--project",
    dir,
    "--scope",
    "title",
    "--role",
    "user",
    "--ref",
    "msg_shared_9988",
    "--inputs-json",
    inputsJson,
  ]);
  assert.notEqual(collideUser.status, 0);
  assert.match(collideUser.json.error, /共用编号/);

  // 不规范决定句拦截
  const badPhrase = runPy(WB_SIGN, [
    "sign",
    "--project",
    dir,
    "--scope",
    "title",
    "--role",
    "user",
    "--ref",
    "msg_valid_7766",
    "--decision-text",
    "好像还行吧",
    "--inputs-json",
    inputsJson,
  ]);
  assert.notEqual(badPhrase.status, 0);
  assert.equal(badPhrase.json.ok, false);

  // 占用 .scenic-publish.lock 时签批必须被拒
  const lockHolderCode = `
import fcntl, os, sys, time
p = sys.argv[1]
fd = os.open(p, os.O_CREAT | os.O_RDWR, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
print("LOCKED", flush=True)
time.sleep(5)
`;
  const lockFile = path.join(dir, ".scenic-publish.lock");
  const holder = spawn("python3", ["-c", lockHolderCode, lockFile]);
  t.after(() => holder.kill("SIGKILL"));

  // 等待锁就绪
  const start = Date.now();
  while (!fs.existsSync(lockFile) && Date.now() - start < 2000) {
    spawnSync("python3", ["-c", "import time; time.sleep(0.05)"]);
  }
  // 额外稍等确保 flock 生效
  spawnSync("python3", ["-c", "import time; time.sleep(0.15)"]);
  const blockedRes = runPy(WB_SIGN, [
    "sign",
    "--project",
    dir,
    "--scope",
    "title",
    "--role",
    "user",
    "--ref",
    "msg_lock_check_11",
    "--inputs-json",
    inputsJson,
  ]);
  assert.notEqual(blockedRes.status, 0);
  assert.match(blockedRes.json.error, /scenic-publish\.lock/);
  holder.kill("SIGKILL");

  // 正常签批后篡改 md 原件，verify 必须失败
  const goodUser = runPy(WB_SIGN, [
    "sign",
    "--project",
    dir,
    "--scope",
    "title",
    "--role",
    "user",
    "--ref",
    "msg_tamper_chk_22",
    "--inputs-json",
    inputsJson,
  ]);
  assert.equal(goodUser.status, 0, goodUser.stderr);
  const mdFile = path.join(dir, "reviews", "title-user.md");
  fs.appendFileSync(mdFile, "tampered\n", "utf-8");
  const tamperedVerify = runPy(WB_SIGN, [
    "verify",
    "--project",
    dir,
    "--scope",
    "title",
    "--role",
    "user",
    "--inputs-json",
    inputsJson,
  ]);
  assert.notEqual(tamperedVerify.status, 0);
  assert.equal(tamperedVerify.json.ok, false);

  // 篡改分段 preview 后，自动签批 C01 必须失败
  fs.writeFileSync(path.join(dir, "chunks", "C01", "preview.mp4"), Buffer.from("corrupted"));
  const badChunk = runPy(WB_SIGN, [
    "sign",
    "--project",
    dir,
    "--scope",
    "C01",
    "--role",
    "user",
    "--ref",
    "msg_chunk_bad_33",
  ]);
  assert.notEqual(badChunk.status, 0);
  assert.match(badChunk.json.error, /SHA-256/);
});

test("wb_sign 并发多进程签批无损坏且 DECISIONS.md 行数精确", async (t) => {
  const { dir } = createFixtureProject(t);

  const scopes = [
    { scope: "music-1", ref: "msg_conc_music_01" },
    { scope: "music-2", ref: "msg_conc_music_02" },
    { scope: "cover-A", ref: "msg_conc_cover_a1" },
    { scope: "cover-B", ref: "msg_conc_cover_b1" },
    { scope: "samples-C01", ref: "msg_conc_samp_01" },
    { scope: "voice", ref: "msg_conc_voice_01" },
  ];

  const results = await Promise.all(
    scopes.map((s) =>
      runPyAsync(WB_SIGN, [
        "sign",
        "--project",
        dir,
        "--scope",
        s.scope,
        "--ref",
        s.ref,
        "--inputs-json",
        JSON.stringify({ idx: s.scope }),
      ]),
    ),
  );

  for (const r of results) {
    assert.equal(r.status, 0, `并发签批失败: ${r.stdout} ${r.stderr}`);
    assert.equal(r.json.ok, true);
  }

  // 所有签批都能 verify 通过
  for (const s of scopes) {
    const v = runPy(WB_SIGN, [
      "verify",
      "--project",
      dir,
      "--scope",
      s.scope,
      "--inputs-json",
      JSON.stringify({ idx: s.scope }),
    ]);
    assert.equal(v.status, 0, v.stderr);
    assert.equal(v.json.ok, true);
  }

  const lines = fs
    .readFileSync(path.join(dir, "DECISIONS.md"), "utf-8")
    .trim()
    .split("\n")
    .filter((l) => l.startsWith("| ") && !l.startsWith("| 日期") && !l.startsWith("| ---"));
  assert.equal(lines.length, scopes.length, `DECISIONS.md 应恰好有 ${scopes.length} 条记录`);
});

test("wb_state 全子命令、并发写入及真实 project.py check 冻结哈希零污染", async (t) => {
  const { dir, slug } = createFixtureProject(t);

  // 未初始化时 read 返回 { exists: false } 且不建目录
  const emptyRead = runPy(WB_STATE, ["read", "--project", dir]);
  assert.equal(emptyRead.status, 0, emptyRead.stderr);
  assert.deepEqual(emptyRead.json, { exists: false });
  assert.equal(fs.existsSync(path.join(dir, ".workbench")), false);

  // init
  const initRes = runPy(WB_STATE, [
    "init",
    "--project",
    dir,
    "--slug",
    slug,
    "--skill",
    "scenic-history-video",
    "--title",
    "隔离验收样例",
    "--mode",
    "pm",
    "--session-id",
    "orca_session_id:abc",
    "--item-id",
    "42",
  ]);
  assert.equal(initRes.status, 0, initRes.stderr);
  assert.equal(initRes.json.ok, true);
  assert.equal(initRes.json.state.schema, 1);
  assert.equal(initRes.json.state.orca.itemId, 42);

  // patch 深合并 + 显式 null 清空
  const patch1 = runPy(WB_STATE, [
    "patch",
    "--project",
    dir,
    "--json",
    JSON.stringify({
      tracks: { main: { status: "needs_user", detail: "C01 待拍板" } },
      pendingGate: { scope: "C01", title: "C01 预览" },
      remote: { host: "render-node.local", framesDone: 10 },
      title: "新标题",
    }),
  ]);
  assert.equal(patch1.status, 0, patch1.stderr);
  assert.equal(patch1.json.state.tracks.main.status, "needs_user");
  assert.equal(patch1.json.state.pendingGate.scope, "C01");

  const patch2 = runPy(WB_STATE, [
    "patch",
    "--project",
    dir,
    "--json",
    JSON.stringify({
      tracks: { archival: { status: "ready" } },
      pendingGate: null,
    }),
  ]);
  assert.equal(patch2.status, 0, patch2.stderr);
  assert.equal(patch2.json.state.tracks.main.status, "needs_user");
  assert.equal(patch2.json.state.tracks.archival.status, "ready");
  assert.equal(patch2.json.state.pendingGate, null);

  // 拒绝非法 patch 字段
  const badPatch = runPy(WB_STATE, [
    "patch",
    "--project",
    dir,
    "--json",
    JSON.stringify({ schema: 999 }),
  ]);
  assert.notEqual(badPatch.status, 0);
  assert.equal(badPatch.json.ok, false);

  // record-agent 按 stage+role upsert
  const ag1 = runPy(WB_STATE, [
    "record-agent",
    "--project",
    dir,
    "--json",
    JSON.stringify({ stage: "C01", role: "independent", agent: "codex", model: "gpt-5.4", verdict: "PENDING" }),
  ]);
  assert.equal(ag1.status, 0, ag1.stderr);
  assert.equal(ag1.json.state.agents.length, 1);

  const ag2 = runPy(WB_STATE, [
    "record-agent",
    "--project",
    dir,
    "--json",
    JSON.stringify({ stage: "C01", role: "independent", verdict: "PASS" }),
  ]);
  assert.equal(ag2.status, 0, ag2.stderr);
  assert.equal(ag2.json.state.agents.length, 1);
  assert.equal(ag2.json.state.agents[0].model, "gpt-5.4");
  assert.equal(ag2.json.state.agents[0].verdict, "PASS");

  // 并发追加事件
  const evResults = await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      runPyAsync(WB_STATE, [
        "event",
        "--project",
        dir,
        "--kind",
        "gate_approved",
        "--json",
        JSON.stringify({ index: idx }),
      ]),
    ),
  );
  for (const r of evResults) {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.ok, true);
  }

  // 验证 events.jsonl 每行均为合法 JSON
  const evLines = fs
    .readFileSync(path.join(dir, ".workbench", "events.jsonl"), "utf-8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const approvedCount = evLines.filter((e) => e.kind === "gate_approved").length;
  assert.equal(approvedCount, 8);

  // read 回读
  const finalRead = runPy(WB_STATE, ["read", "--project", dir]);
  assert.equal(finalRead.status, 0, finalRead.stderr);
  assert.equal(finalRead.json.exists, true);
  assert.equal(finalRead.json.title, "新标题");

  if (fs.existsSync(PROJECT_PY)) {
    // 真实 project.py check 冻结哈希零报错、零污染
    const projCheck = spawnSync("python3", [PROJECT_PY, "check", dir], { encoding: "utf-8" });
    assert.equal(projCheck.status, 0, `project.py check 失败:\n${projCheck.stdout}\n${projCheck.stderr}`);
    const projReport = JSON.parse(projCheck.stdout);
    assert.deepEqual(projReport.changed, []);
    assert.deepEqual(projReport.rerender, []);
  } else {
    // 空白环境无 ~/.agents 时，核验所有顶层非点目录受管文件未被 wb_state 污染
    const entries = fs.readdirSync(dir).sort();
    assert.deepEqual(entries, [".workbench", "chunks", "design-tokens.json", "render-manifest.json", "research", "scenic.json"]);
    assert.equal(fs.existsSync(path.join(dir, ".workbench", "state.json")), true);
    assert.equal(fs.existsSync(path.join(dir, ".workbench", "events.jsonl")), true);
  }

  if (fs.existsSync(path.join(COMMON_DIR, "common.py"))) {
    // 真实 common.py local() 明确拒绝 .workbench 路径
    const localCheck = spawnSync(
      "python3",
      [
        "-c",
        `import sys; sys.path.insert(0, ${JSON.stringify(COMMON_DIR)}); import common; common.local(".workbench/state.json")`,
      ],
      { encoding: "utf-8" },
    );
    assert.notEqual(localCheck.status, 0, "common.local() 必须拒绝 .workbench 点目录路径");
  }
});

test("双画幅立项不重置历史选项，签批输入哈希与画幅状态无关", (t) => {
  const { dir, slug } = createFixtureProject(t);
  const args = ["init", "--project", dir, "--slug", slug, "--skill", "scenic-history-video"];
  const sig = () => runPy(WB_SIGN, ["compute-signature", "--project", dir, "--scope", "C01"]).json.signature;
  const before = sig();
  assert.match(before, /^[0-9a-f]{64}$/);
  const options = { aspect: "dual", wechatArticle: true, xhsTopic: true, youtube: true };
  assert.deepEqual(runPy(WB_STATE, [...args, "--options-json", JSON.stringify(options)]).json.state.options, options);
  assert.deepEqual(runPy(WB_STATE, [...args, "--options-json", '{"aspect":"9x16"}']).json.state.options, options);
  assert.equal(runPy(WB_STATE, ["patch", "--project", dir, "--json", '{"options":{"wechatArticle":false}}']).json.state.options.aspect, "dual");
  assert.equal(sig(), before);
  const old = createFixtureProject(t, "old-vertical");
  const oldArgs = ["init", "--project", old.dir, "--slug", old.slug, "--skill", "scenic-history-video"];
  assert.equal("options" in runPy(WB_STATE, oldArgs).json.state, false);
  assert.equal("options" in runPy(WB_STATE, [...oldArgs, "--options-json", JSON.stringify(options)]).json.state, false);
});

test("wb_state patch 裸 blocked 自动合成解封门禁，恢复 running 时仅清理自动合成门禁", (t) => {
  const { dir, slug } = createFixtureProject(t, "blocked-synth-demo");
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs", "offline-plan.md"), "# 离线准备\n", "utf-8");
  fs.writeFileSync(path.join(dir, "docs", "index.json"), "{}", "utf-8");
  fs.writeFileSync(path.join(dir, "docs", "preview.png"), "png", "utf-8");
  fs.writeFileSync(path.join(dir, "docs", "recheck.csv"), "a,b\n", "utf-8");
  fs.writeFileSync(path.join(dir, "docs", "pack.zip"), "zip", "utf-8");
  fs.writeFileSync(path.join(dir, "docs", "run.command"), "#!/bin/sh\n", "utf-8");
  fs.writeFileSync(path.join(dir, ".env"), "KEY=1", "utf-8");

  const initRes = runPy(WB_STATE, [
    "init",
    "--project",
    dir,
    "--slug",
    slug,
    "--skill",
    "scenic-history-video",
    "--title",
    "暂停解封合成测试",
  ]);
  assert.equal(initRes.status, 0, initRes.stderr);

  const blockedRes = runPy(WB_STATE, [
    "patch",
    "--project",
    dir,
    "--json",
    JSON.stringify({
      tracks: {
        main: {
          status: "blocked",
          stage: "Step 3.1 · 三镜离线准备完成，生成暂停",
          detail: "上游超时已暂停，等待决定下一步。",
          latestOfflinePlan: "docs/offline-plan.md",
          latestIndex: "docs/index.json",
          latestPreview: "docs/preview.png",
          latestRecheck: "docs/recheck.csv",
          latestDraftZip: "docs/pack.zip",
          runScript: "docs/run.command",
          envPath: ".env",
          escapePath: "../outside.md",
          missingFile: "docs/not-exists.md",
        },
      },
      pendingGate: null,
    }),
  ]);
  assert.equal(blockedRes.status, 0, blockedRes.stderr);
  const pg = blockedRes.json.state.pendingGate;
  assert.ok(pg, "裸 blocked 必须自动合成 pendingGate");
  assert.equal(pg.gateId, `${slug}-blocked-unblock`);
  assert.equal(pg.kind, "blocked_resolution");
  assert.equal(pg.scope, "unblock");
  assert.equal(pg.autoSynthesized, true);
  assert.equal(pg.title, "Step 3.1 · 三镜离线准备完成，生成暂停");
  assert.equal(pg.description, "上游超时已暂停，等待决定下一步。");
  assert.ok(pg.artifacts.includes("docs/offline-plan.md"));
  assert.ok(pg.artifacts.includes("docs/pack.zip"));
  assert.equal(pg.artifacts.includes("docs/run.command"), false);
  assert.equal(pg.artifacts.includes(".env"), false);
  assert.equal(pg.artifacts.includes("../outside.md"), false);
  assert.equal(pg.artifacts.includes("docs/not-exists.md"), false);

  // 恢复 running 且未传 pendingGate 时自动清理 autoSynthesized 门禁
  const resumeRes = runPy(WB_STATE, [
    "patch",
    "--project",
    dir,
    "--json",
    JSON.stringify({ tracks: { main: { status: "running", stage: "Step 3.2 · 继续推进" } } }),
  ]);
  assert.equal(resumeRes.status, 0, resumeRes.stderr);
  assert.equal(resumeRes.json.state.pendingGate, null);

  // 显式写入的非自动门禁，在 status 切为 running 时不得被误清
  const explicitGate = { gateId: "explicit-1", kind: "engine_approval", scope: "flow-group", title: "手工挂出" };
  const blockWithExplicit = runPy(WB_STATE, [
    "patch",
    "--project",
    dir,
    "--json",
    JSON.stringify({ status: "blocked", pendingGate: explicitGate }),
  ]);
  assert.equal(blockWithExplicit.status, 0, blockWithExplicit.stderr);
  assert.equal(blockWithExplicit.json.state.pendingGate.gateId, "explicit-1");

  const runKeepExplicit = runPy(WB_STATE, [
    "patch",
    "--project",
    dir,
    "--json",
    JSON.stringify({ status: "running" }),
  ]);
  assert.equal(runKeepExplicit.status, 0, runKeepExplicit.stderr);
  assert.equal(runKeepExplicit.json.state.pendingGate.gateId, "explicit-1");
});
