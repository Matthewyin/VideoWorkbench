# Video Production Workbench (`~/Coding/video-workbench`) Frozen Architecture & Interface Contract

## 0. Hard Safety & Environment Guardrails (ALL Workers MUST Obey)

1. **Zero Package Installation**: Do NOT run `npm install`, `pnpm add`, `npx -y`, `pip install`, `brew`, or `launchctl load`. Use **ONLY**:
   - Node.js `v24.22.1` built-ins (`node:http`, `node:sqlite`, `node:fs`, `node:path`, `node:crypto`, `node:child_process`, `node:url`, `node:test`, `node:assert`);
   - Python `3.12.1` standard library (`argparse`, `fcntl`, `hashlib`, `json`, `os`, `pathlib`, `re`, `shutil`, `sys`, `tempfile`, `time`, `datetime`, `unittest`);
   - Pre-cached `DESIGN.md` linter binary: `npx @google/design.md lint DESIGN.md` (or local cached binary).
2. **Read-Only Protection on Real Projects**: During development and automated testing, NEVER write, modify, or delete any file inside `<EXTERNAL_ROOT>/travel`, `<EXTERNAL_ROOT>/video`, `<HOME>/Coding/travel`, `<HOME>/Coding/video`, or `<HOME>/.agents`. All write tests (`wb_sign.py`, `wb_state.py`, gate approval, project launch) MUST run against temporary fixture directories (`fs.mkdtempSync` / `tempfile.TemporaryDirectory`) and an injected `WORKBENCH_ORCA_BIN` CLI stub.
3. **File Ownership Boundaries (Zero Cross-Worker Collisions)**:
   - `engine-scripts` owns: `scripts/wb_state.py`, `scripts/wb_sign.py`, `tests/signer-and-state.test.mjs`
   - `backend-core` owns: `package.json`, `server/*.mjs`, `launchd/com.example.video-workbench.plist`, `tests/scanner-and-api.test.mjs`
   - `design-and-ui` owns: `DESIGN.md`, `web/*` (`web/index.html`, `web/styles.css`, `web/app.mjs`, `web/views/*.mjs`)
   - `qa-auditor` is read-only reviewer during audit (runs tests, linter, live server on temporary port or `127.0.0.1:18420`, and headless Chrome desktop/mobile screenshots; posts `PASS` or `BLOCK` findings with exact file/line evidence on the swarm board).

---

## 1. Python Deterministic Helpers (`scripts/`)

### 1.1 `scripts/wb_state.py` (Sidecar State in Hidden `.workbench/` Directory)
Because `scenic-history-video/scripts/engine/common.py` `local()` and `reel.py` ignore dot-prefixed paths, `.workbench/` never pollutes frozen hashes.
- Subcommands:
  - `python3 scripts/wb_state.py read --project <project_dir>` -> prints JSON (`{"exists": false}` if absent, else full `state.json` object).
  - `python3 scripts/wb_state.py init --project <project_dir> --slug <slug> --skill <scenic-history-video|artifact-teardown-video|cooking-process-video> [--title <title>] [--mode <pm|direct>] [--session-id <id>] [--chat-id <id>] [--item-id <n>]` -> creates `<project_dir>/.workbench/state.json` (schema v1) under `fcntl.flock` on `<project_dir>/.workbench/.lock` and appends an `init` event to `<project_dir>/.workbench/events.jsonl`.
  - `python3 scripts/wb_state.py patch --project <project_dir> --json <json_patch_string>` -> deep-merges `tracks`, `orca`, `pendingGate`, `budgets`, `remote`, `title`, updates `updatedAt` (ISO-8601), writes atomically via `NamedTemporaryFile` + `os.replace`, and appends event to `events.jsonl`.
  - `python3 scripts/wb_state.py record-agent --project <project_dir> --json <agent_entry_json>` -> upserts an entry into `agents[]` (keyed by `stage + role`) and appends event.
  - `python3 scripts/wb_state.py event --project <project_dir> --kind <kind> --json <payload_json>` -> appends structured event (e.g. `gate_rejected`, `gate_approved`, `handoff_resumed`) to `events.jsonl`.

### 1.2 `scripts/wb_sign.py` (Shared Deterministic Cryptographic Gate Signer)
Must be 100% compatible with `<HOME>/.agents/skills/scenic-history-video/scripts/engine/common.py` (`key`, `digest`, `explicit_decision`, `approval`).
- Signature formula (`common.py` exact match):
  - `key(data) = hashlib.sha256(json.dumps(data, sort_keys=True, default=str).encode("utf-8")).hexdigest()`
  - `expected_signature = key([slug, scope, inputs_obj])`
- Canonical user approval sentences (accepted by `common.explicit_decision(body, "user", scope)`):
  - `voice`: `"同意按此版锁轴"`
  - `samples-*` or `visual-*`: `"同意按此样张继续"`
  - `C01`, `C02`, ... (`^C[0-9]+$`): `"同意按此预览继续"`
  - `music-*`: `"同意使用本片的配乐"` (Note: `common.py` regex requires `"的"` when `"本片"` is present, or `"同意使用此配乐"`; prefer querying `python3 scripts/wb_sign.py canonical-phrase --scope <scope>`)
  - `title`: `"同意使用此标题"`
  - `cover-*`: `"同意使用此封面"`
  - `archival-selection` / `archival-*-cover-image` / general fallback: `"同意按此版继续"`
- Input resolution (`resolve_inputs(project_dir, scope)` when `--inputs-json` is omitted):
  - If `scope` matches `^C[0-9]+$`: reads `render-manifest.json` chunk with `id == scope`; `inputs = {"signature": chunk["signature"], "preview": digest(chunk["preview"]["path"]), "output": digest(chunk["output"]["path"]), "board": digest(chunk["board"]["path"])}` (verifying chunk SHA-256 matches actual file bytes on disk).
  - If `--signature <64hex>` is explicitly supplied (e.g. from `pendingGate.signature` printed by engine): uses `--signature` directly after validating 64 lowercase hex chars.
  - If `--inputs-json <json>` is supplied: computes `expected_signature = key([slug, scope, json.loads(inputs_json)])`.
- Subcommands:
  - `python3 scripts/wb_sign.py sign --project <project_dir> --scope <scope> --ref <reference_id> [--slug <slug>] [--role user|independent] [--decision-text <text>] [--inputs-json <json> | --signature <64hex>] [--note <summary_for_decisions_md>]`
    - Validates `scope` matches `^[A-Za-z0-9_-]+$`.
    - Validates `ref` matches `^[A-Za-z0-9_-]{6,100}$` and does NOT match `pending|reject|placeholder|unknown|mock|test|todo|false|denied|example|dummy|^0+$` (case-insensitive) and does not collide with the other role's `reference` for the same `scope`.
    - Validates `decision_text` passes `explicit_decision(decision_text, role, scope)`!
    - Acquires `<project_dir>/.workbench.lock` (or temp lock outside hidden path if needed; note: keep lock inside `.workbench/.lock` if `.workbench` exists, or `/tmp/wb-sign-<sha256(project_dir)>.lock` so ZERO unexpected files are added to project root! Also check `.scenic-publish.lock` is not held when touching `发布稿.md`). **IMPORTANT**: Put the signer lock at `/tmp/wb-sign-<hash>.lock` so `wb_sign.py` NEVER creates a `.workbench` folder in a project that doesn't already have one, and only writes `reviews/<scope>-<role>.md`, `reviews/<scope>-<role>.json`, and `DECISIONS.md`!
    - Writes `reviews/<scope>-<role>.md` with exact format:
      ```text
      <decision_text>
      <ref> <role> <APPROVED|PASS> <scope> <expected_signature>
      ```
    - Computes `md_sha256 = sha256(md_bytes)` and atomically writes `reviews/<scope>-<role>.json`:
      ```json
      {
        "reference": "<ref>",
        "role": "<role>",
        "decision": "APPROVED",
        "scope": "<scope>",
        "signature": "<expected_signature>",
        "sha256": "<md_sha256>"
      }
      ```
    - Appends a row to `<project_dir>/DECISIONS.md` (creating from header template if absent) recording date, scope, canonical decision, `user (<ref>)`, and `reviews/<scope>-<role>.json`.
    - Prints JSON receipt: `{"ok": true, "scope": "...", "role": "...", "reference": "...", "signature": "...", "mdPath": "reviews/...", "jsonPath": "reviews/...", "sha256": "..."}`.
  - `python3 scripts/wb_sign.py verify --project <project_dir> --scope <scope> [--role user] [--inputs-json <json> | --signature <64hex>]` -> verifies disk files and prints `{"ok": true, ...}` or exits non-zero with `{"ok": false, "error": "..."}`.

---

## 2. Backend HTTP + Range + SSE API Contract (`server/index.mjs`)

- Default bind: `127.0.0.1:18420` (`HOST=127.0.0.1`, `PORT=18420` env overrides). Allowed listen hosts: `127.0.0.1`, `::1`, `0.0.0.0`, `::`, or any live local interface address from `os.networkInterfaces()` (arbitrary external addresses are refused).
- Dynamic Host/Origin & LAN Auth (`server/lan-auth.mjs` + `server/qr-svg.mjs`):
  - When listening on loopback only (and `allowLan` is false): only `127.0.0.1`, `localhost`, and `::1` are allowed in `Host` / `Origin`.
  - When `HOST=0.0.0.0` / `::` / non-loopback (or `allowLan: true`): `Host` / `Origin` dynamically allow live `os.networkInterfaces()` IPv4/IPv6 addresses (no restart required on subnet/DHCP changes), 30s-cached local hostnames (`os.hostname()` and macOS `scutil --get LocalHostName` with/without `.local`), and optional `WORKBENCH_ALLOWED_HOSTS`. Unknown domains still return `403 origin_forbidden`.
  - Direct loopback bypass requires ALL three: socket `remoteAddress` is loopback (`127.0.0.1` / `::1` / `::ffff:127.0.0.1`), `Host` hostname is `127.0.0.1` / `localhost` / `::1`, and neither `x-forwarded-for` nor `forwarded` is present.
  - Non-loopback requests require a valid HMAC-SHA256 signed `wb_session` cookie (30-day `Max-Age=2592000`, `HttpOnly`, `SameSite=Lax`, HMAC bound to `accessCode` stored in `<dataDir>/lan-auth.json` with mode `0o600` or overridden by `WORKBENCH_ACCESS_CODE`).
  - Unauthenticated non-loopback requests are only allowed static shell files, `GET /sandbox/*`, `GET /api/auth/status`, `POST /api/auth/login` (rate-limited: 8 consecutive failures per 5 min per IP -> `429 too_many_attempts`), and `GET /api/auth/qr-login?ticket=...` (5-min single-use memory ticket). All other `/api/*` routes return `401 auth_required`.
  - `GET /api/lan-info?base=<optional>` returns `endpoints`, `listenHost`, `lanReachable`, `lanEnabled`, `isLoopback`. Only direct loopback requests receive `accessCode`, `qrLoginUrl` (validated strictly against enumerated local endpoints), and zero-dependency SVG `qrSvg` (ISO/IEC 18004 Byte mode).
  - `POST /api/lan-info/rotate` (direct loopback only, else `403 loopback_only`) rotates `accessCode`, clears unused QR tickets, and invalidates all previously issued `wb_session` cookies.
  - `POST /api/auth/logout` clears `wb_session` cookie (`Max-Age=0`).
- Security headers & CSRF:
  - `GET /api/bootstrap` returns `{ csrfToken, version, serverTime, storageRoots, externalVolumeMounted, remoteHost, activeProjectCount, needsYouCount }`.
  - All mutating endpoints (`POST`, `PUT`, `DELETE`) verify `Origin` / `Host` against the dynamic whitelist AND require header `x-workbench-csrf: <csrfToken>` (returns `403` JSON `{ ok: false, error: "csrf_invalid" }` otherwise).

### 2.1 Endpoints

1. **`GET /api/bootstrap`**
   - Returns `{ ok: true, csrfToken, storageRoots: [{ path, realPath, kind, mounted, exists }], externalVolumeMounted: boolean, remote: { host, configured, lastStatus }, counts: { total, needsYou, running, archived, legacy } }`.

2. **`GET /api/agents?refresh=0|1`**
   - Calls `orca agent installed --json` and `orca agent models --environment local --agent <id> --json` (via `WORKBENCH_ORCA_BIN || process.env.ORCA_CLI_COMMAND || "orca"`).
   - Annotates each model with inferred `providerFamily` (`"google"`, `"openai"`, `"anthropic"`, `"kimi"`, `"deepseek"`, `"xai"`, `"zai"`, `"other"`), `triggerPrefix` (`"$"` for `codex`, `"/"` for `antigravity` & `cursor`).
   - Returns:
     ```json
     {
       "ok": true,
       "fetchedAt": "2026-12-27T10:45:00+08:00",
       "pmWorkspace": "folder:pm-workspace",
       "hosts": [
         {
           "id": "antigravity",
           "name": "Antigravity",
           "default": false,
           "triggerPrefix": "/",
           "models": [
             { "id": "gemini-4-carbon", "label": "Gemini Carbon", "providerFamily": "google", "defaultEffort": "high", "efforts": ["low","medium","high"] }
           ]
         }
       ]
     }
     ```

3. **`GET /api/projects`**
   - Scans configured roots (or falls back to SQLite `projects_cache` with `cachedOffline: true` if `<EXTERNAL_ROOT>` is unmounted).
   - Returns `{ ok: true, externalVolumeMounted: boolean, projects: [ProjectSummary, ...] }` sorted by: `status === "needs_user"` first, then `"running"`, then most recently updated `"archived"` / `"legacy"`.
   - `ProjectSummary` shape:
     ```json
     {
       "slug": "sample-project",
       "title": "示例景点",
       "skill": "scenic-history-video",
       "generation": "modern",
       "readOnlyLegacy": false,
       "cachedOffline": false,
       "status": "needs_user",
       "currentStageLabel": "Step 4 · C02 预览待拍板",
       "colors": { "background": "#254F60", "subtitle": "#FFF8E7", "outline": "#141414" },
       "canvas": { "width": 1080, "height": 1920, "fps": 30 },
       "paths": {
         "main": "<EXTERNAL_ROOT>/travel/projects/sample-project",
         "archival": "<EXTERNAL_ROOT>/travel/projects/sample-project-archival",
         "minitool": "<EXTERNAL_ROOT>/video/xhs-minitools/sample-project"
       },
       "orca": { "mode": "pm", "sessionId": "orca_session_id:...", "chatId": "...", "itemId": 312, "liveState": "idle" },
       "tracksSummary": [
         { "id": "main", "label": "正片主轴", "status": "needs_user", "detail": "C02 待拍板" },
         { "id": "archival", "label": "老照片短片", "status": "pending", "detail": "待选片" },
         { "id": "wechatPhotos", "label": "公众号贴图", "status": "ready", "detail": "已登记 6 图" },
         { "id": "minitool", "label": "小红书小工具", "status": "disabled", "detail": "可单补开启" },
         { "id": "platformDrafts", "label": "双平台草稿", "status": "pending", "detail": "待终审" }
       ],
       "pendingGatesCount": 1,
       "updatedAt": "2026-12-27T10:40:00+08:00"
     }
     ```

4. **`GET /api/projects/:slug`**
   - Returns `{ ok: true, project: ProjectDetail }` containing everything in `ProjectSummary` PLUS:
     - `designTokens`: parsed `design-tokens.json` (or skill default template tokens so the 5-zone Sweet-Spot Ruler always has exact pixel bounds `safe.topClear`, `safe.header`, `safe.leftTag`, `safe.watermark`, `safe.subject`, `safe.subtitle`, `safe.bottomClear`!);
     - `profiles`: for `cooking-process-video`, supports dual aspect-ratio manifests (`9x16` & `16x9`) if present;
     - `steps`: ordered array of main spine steps & parallel branch tracks tailored to `project.skill` (`id`, `group`: `"spine"|"branch"`, `label`, `status`: `"done"|"running"|"needs_user"|"blocked"|"pending"`, `gateScope`, `reviewEvidence`, `defaultLens`, `primaryMedia`, `compareMedia`, `details`);
     - `pendingGates`: array of actionable gates (`gateId`, `kind`: `"engine_approval"|"provider_selection"|"route_selection"|"external_qr"|"browser_handoff"|"general_confirm"`, `scope`, `title`, `description`, `canonicalApproveText`, `signature`, `candidateModels`, `routeOptions`, `qrImageUrl`, `taskSpaceName`, `artifacts`);
     - `agents`: heterogeneous provider matrix (`role`, `label`, `agent`, `model`, `providerFamily`, `stage`, `verdict`, `reportPath`, `updatedAt`);
     - `remote`: `{ host, activeStage, framesDone, totalFrames, processes, services: { tts8000: boolean, asr8001: boolean }, logTail: string[], lastProbedAt }`;
     - `budgets`: `{ stillSlots, layerSplits, videoCredits, reworkBuffer, twoStrikeAlerts: [], paidCalls: [] }` (populated for cooking & paid 3D/gflow);
     - `ttsCompliance`: `{ segments: [{ index, text, charCount, durationSec, hanPerSec, audioUrl, violations: string[] }], violationCount }`;
     - `cabinets`: `{ videos: MediaItem[], archivalPhotos: MediaItem[], wechatSticker: { lines: string[], pureCopyText: string, draftStatus: string, images: MediaItem[] }, minitool: { exists: boolean, sandboxUrl: string|null, zipSizeBytes: number|null, auditPassed: boolean|null, appId: string|null, qrUrl: string|null, status: string }, coversAndCopy: { titles: { cover, channels, xhs }, covers: MediaItem[], rawCovers: MediaItem[], publishMarkdown: string, drafts: { channels: string, xhs: string } } }`;
     - `decisions`: parsed rows from `DECISIONS.md`;
     - `handoff`: parsed bullets from `HANDOFF.md`;
     - `messages`: recent Orca chat transcript turns if `orca.chatId` is bound (`GET /api/projects/:slug/messages` can also fetch on demand).

5. **`POST /api/projects/launch`**
   - Body: `{ skill, brief, slug?, mode: "pm"|"direct", hostId, modelId, effort?, options?: { tier?, voiceMode?, aspect?, architecture?, with3d?, minitool?, supplementForLegacySlug?, supplementKind?: "archival"|"minitool"|"drafts" } }`.
   - Creates project scaffold directory (unless `supplementForLegacySlug` targets `-archival` or a collection exhibit (see §3.4), NEVER modifying legacy main dir!), initializes `.workbench/state.json` via `wb_state.py init` (for modern/new project), launches isolated Orca chat session via `orca agent launch`, saves mapping in SQLite, returns `{ ok: true, slug, sessionId, projectPath }`.

6. **`POST /api/projects/:slug/gates/decide`**
   - Body: `{ gateId?, scope, action: "approve"|"reject"|"select_option"|"resume_handoff", note?, decisionText?, selectedOption?, selectedModel?: { agent, model, effort }, inputsJson?, signature? }`.
   - Behavior:
     - If `readOnlyLegacy` and attempting to write inside legacy main directory: returns `400 { ok: false, error: "legacy_project_read_only" }`.
     - If `action === "approve"` on an engine approval scope:
       1) Resolves canonical decision phrase (`decisionText` or default for `scope`);
       2) If `orca.sessionId` exists, calls `orca agent send <sessionId> "<canonicalPhrase>" --json` to get authentic `requestId` receipt (if unbound local manual sign-off, generates `wb-local-<timestamp>-<random6>` receipt ID);
       3) Invokes `python3 scripts/wb_sign.py sign ... --ref <receiptId>` to atomically write & verify `reviews/<scope>-user.{md,json}` + `DECISIONS.md`;
       4) Updates `.workbench/state.json` (if present) clearing `pendingGate`, broadcasts SSE `project_updated`, returns `{ ok: true, receipt }`.
     - If `action === "reject"`: requires non-empty `note`; records `gate_rejected` in `.workbench/events.jsonl` (if modern project) and sends rework instruction via `orca agent send`.
     - If `action === "select_option"` / `"resume_handoff"`: records decision in `DECISIONS.md` / `.workbench` and sends structured choice to `orca.sessionId`.

7. **`POST /api/projects/:slug/message`**
   - Body: `{ text }`. Sends direct owner message via `orca agent send <sessionId> <text> --json`.

8. **`POST /api/projects/:slug/remote/probe` & `POST /api/projects/:slug/remote/pull-frame`**
   - `probe`: triggers on-demand read-only BatchMode SSH probe to `REMOTE_COMPUTE_SSH` (if configured; returns `remote_not_configured` safely when unset).
   - `pull-frame`: Body `{ remoteRelPath }` (strictly validated single `.png`/`.jpg`/`preview.mp4` file, forbidding directory recursion or raw bulk sequence pulls), streams into `<project>/.workbench/cache/frames/` and returns `{ ok: true, mediaUrl }`.

9. **`POST /api/roots`**
   - Body `{ path, kind }` to add custom watched project directory in SQLite (`DELETE /api/roots` to remove custom root).

10. **`GET /api/media?root=<rootIdOrSlug>&path=<relPath>` & `GET /sandbox/:slug/*`**
    - Supports `Range: bytes=start-end` (`206 Partial Content`) for smooth HTML5 `<video>` & `<audio>` frame scrubbing!
    - Enforces `fs.realpathSync` containment within registered watched roots and **strictly blocks** `.env`, `*secret*`, `*token*`, `*credential*`, `id_rsa*`, `微信回执.json`, and `..` path segments (`403 Forbidden`).
    - `/sandbox/:slug/*` serves `<EXTERNAL_ROOT>/video/xhs-minitools/<slug>/dist/*` (or root `index.html` if unpacked) with strict CSP headers so the `390×844` `<iframe sandbox="allow-scripts">` works cleanly offline!

11. **`GET /api/events`**
    - Server-Sent Events (`text/event-stream`) emitting `event: snapshot` on connect, `event: project_updated` on FSEvents / gate actions, and `event: runtime_tick` on active Orca/remote status updates.

## 3. 双画幅与多渠道交付补充契约

本节补充前述 v1 契约。旧片和已存在的状态文件不迁移、不回填。扫描只读项目，缓存沿用原 SQLite 表。`TMPDIR` 与 `WORKBENCH_TEST_LOCK_DIR` 可独立指定。签批测试自动在后者下创建工程夹具及锁文件，生产默认仍为 `/tmp`。签批输入、哈希、回执和落盘格式沿用 1.2。

### 3.1 立项与状态

`POST /api/projects/launch` 的 `options` 增加以下可选项。普通新片按技能填充默认值，历史单补不套用新片默认矩阵。工作台将选项同时传给会话与 `wb_state.py init --options-json`。仅首次建档写入，重复初始化不覆盖已有选项，后续仍可用 `patch` 深合并。直接运行旧版参数的 `init` 不强制新增字段。

| 字段 | scenic | artifact | cooking |
|---|---|---|---|
| aspect | dual | dual | dual |
| youtube | true | true | true |
| wechatArticle | true | true | false |
| wechatPhotos | true | false | false |
| xhsTopic | true | true | true |
| xhsArchival | true | false | false |

`aspect` 也可填 `9x16` 或 `16x9`。烹饪双幅显示预算 ×2，不会自动修改预算上限或授权付费。平台操作仅限草稿。

### 3.2 成片与画幅

- `profiles` 扩展到三种技能。按项目声明、清单与实物建立画幅索引，历史未标注单片按原画布或竖屏处理。`scenic.json`、`teardown.json`、根或画幅子目录的 `render-manifest.json` 均是现代工程依据，出片前按 aspect、views 和子目录清单判断。保留烹饪 `work/v3_9x16` 和 `work/v3` 两套时间轴。横屏画布 1920×1080，`safe` 对应 topClear [0,36]、header [40,96]、leftTag [56,760]、watermark [1420,44,1864,96]、subject [64,108,1856,924]、subtitle [936,1016]、bottomClear [1024,1080]、youtubeBadge [1740,980,1920,1080]。竖屏画布 1080×1920，沿用原项目标尺。
- 公共模板从 `WORKBENCH_AGENTS_ROOT`（默认 `~/.agents`）下的 `references/video-production/templates/design-tokens.json` 读取。三种横屏均使用独立 `*-16x9` 模板，缺项回退内置值，片内 `design-tokens-16x9.json` 或 `16x9/design-tokens.json` 优先。景点与器物横版字幕中心 [960,976]、宽 1680、上限 26 字。烹饪横版字号 36、水平范围 [96,1824]。
- `cabinets.videos[]` 在原有字段上增加 `track`（main / archival）、`aspect`、`durationSec` 和 `overLimit`。读取 `render-manifest.json` 的 `deliverables[]`，支持按画幅分目录、`output/` 分版本和同级 `<slug>-archival/`。按画幅标识、尺寸和文件名识别，`无水印` 为 master，`水印版` 为 watermark。预览与分段不算成片。同目录 `qc.json` 的帧数和帧率优先。烹饪按子目录清单计时，短片可读当前或上级目录 `inputs.json` 中的装配计划，不继承正片总帧数。同版本、画幅、角色的短片同步副本与独立短片仅计一次。时长未知为 null，播放时另按媒体时长提示。超过 60 秒标记超限。
- `tracksSummary` 的 main 和 archival 增加 `versions[]`，每项为 `{aspect,master,watermark,overLimit}`。双画幅正片按两幅各两版判断就绪，短片按两幅各有成片判断。旧单幅不要求补齐另一幅。封面从 `cover-image/` 各版本读取，3:4 双列与 16:9 列表分开预览，缺少对应比例时提示裁切模拟。

### 3.3 材料柜与草稿

- `cabinets.youtubeDrafts[]` 按 `main-16x9`、`archival-16x9`、`archival-9x16` 分组，后两项仅属于 scenic。读取主项目和短片目录的 `youtube-drafts.json` 及 `DECISIONS.md`，标题和简介均有中英文时识别为本地包 ready，已登记的 draft_saved 不因本地包回退。支持 drafts 数组或按标识索引的对象。只返回 `id,label,status,zh,en`。显式无水印记录不计。草稿保存与双语元数据分开核对。示例记录如下。

```json
{"drafts":[{"id":"archival-9x16","title":"百年旧影 | Archival Photos","description":"旧城南门。The southern gate."}]}
```

- `wechatSticker`、`wechatArticle`、`xhsTopic`、`xhsArchival` 对应 `公众号贴图/`、`公众号长文/`、`小红书主题图文/`、`小红书老照片图文/`，兼容 `小红书图文/主题/` 和 `小红书图文/老照片/`。从根目录及最新 vN 目录提取图卡或 HTML。各项包含 `enabled,images,html,draftStatus,type`，贴图保留文案与清单顺序。贴图以非空 drafts 映射识别已存，pending 非空或 verified 为 false 时禁止报已存。图卡依 `post.json` 的 cards[].file 排序，长文依 `manifest.json` 的 images[].src 排序，均读取 title。长文采用无脚本沙盒和响应 CSP，同目录普通图片名重写为受控媒体链接，外部资源默认阻止。
- 读取各目录的 `*回执.json`、`*receipt.json`、`*drafts.json` 或对应决策记录。只返回 pending / receipt_present / draft_saved / failed 等状态，媒体与沙盒路由禁止读取原始回执。视频号与小红书视频继续使用 `coversAndCopy.drafts`，只有标题时为 ready。离线快照保留上次回读状态，无法代替线上平台实时查询。

### 3.4 合集仓

在 minitool 根目录优先匹配 `{artifact,scenic,cooking}-collection/collection.json` 与实际 `exhibits/<slug>/`，同名历史独立仓作为回退。读取 collection.json 的 appId，排除 tests、shared、node_modules。合集本身不充当影片。展品独立于主片时仍可预览。馆名依次为《器物拆解博物架》《古今城迹时空图集》《风味食材与炊具图鉴》。

`cabinets.minitool.collection` 为 `{id,title,slug,isPinned}` 或 null，置顶读取 pinnedSlug / pinned_slug、featuredSlug / featured_slug 或 exhibits 条目。ZIP 取根、dist、release 中最新包，`zipSizeBytes`、`zipLimitBytes` 和 `zipUsagePct` 按 10 MiB 上限显示，未打包时使用量为 null。沙盒优先加载构建目录内的展品 index.html，否则以 `?exhibit=<slug>` 打开馆首页。历史独立仓仍使用原 `/sandbox/:slug/`。

小工具单补按技能选择对应馆，目标为 `<kind>-collection/exhibits/<slug>`，须通过 D1 的注册工具安装。单补返回的 `stateDir` 为工作台数据目录下的 `supplements/<kind>-collection/<slug>`，状态仅写入此处的 `.workbench/`，不在展品目录创建工作文件。未挂载或缺失对应馆时拒绝启动。
