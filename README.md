# 制片台 · VideoWorkbench

运行于本机回环地址 `127.0.0.1:18420`（也支持显式配置 `HOST=0.0.0.0` 开启物理局域网安全访问）的零第三方依赖常驻 Web 视频制作工作台，专为 `scenic-history-video`、`artifact-teardown-video`、`cooking-process-video` 三大视频 Skill 提供跨盘聚合监控、原生双画幅审片、全渠道矩阵成品柜、小红书三馆合集沙盒、共用确定性签批与双模式 Orca 会话驱动。

## 快速使用

```bash
# 按需配置外置盘根目录与远端算力节点（均可选）
export WORKBENCH_EXTERNAL_ROOT=/path/to/external-media
export REMOTE_COMPUTE_SSH=user@render-node.local

# 启动本地服务（默认绑定 127.0.0.1:18420，仅限本机回环访问）
npm start

# 开启物理局域网安全访问（动态放行本机活动网卡与 .local 主机名；本机免密，外部设备口令或扫码 30 天免登）
HOST=0.0.0.0 npm start

# 运行全套接缝与安全回归测试（Node 24 node:test + Python 3.12 签名核验）
npm test
```

打开浏览器或 Orca 内置浏览器访问：`http://127.0.0.1:18420`

## 核心特性

- **米白书卷审片室（Warm Paper Studio）**：采用 `#FAF8F3` / `#F5F2EB` / `#ECE7DC` 三层暖米白纸感明度阶与 `#1F1D1A` 浓墨炭黑文字（符合 WCAG AA 对比度），视频画框内部保留中性暗底以确保安全区标尺与边界清晰可辨。
- **免费可商用开源字体（SIL OFL 1.1）**：由本机字库白名单直供 `LXGW WenKai`（霞鹜文楷，字标与标题）与 `Noto Sans SC`（思源黑体，正文与表格），结合 `tabular-nums` 等宽数字对齐，零外网依赖。
- **原生 `16:9 + 9:16` 双画幅审片台**：三种技能均内置独立横竖双画幅模板与五分区黄金甜区像素标尺，支持逐帧、接缝、卷帘、三图对比以及双列封面模拟和字幕读速核查。
- **全渠道矩阵成品柜**：集中检视正片与老照片短片双画幅母版/水印版、YouTube 双语草稿、公众号长文（无脚本沙盒 HTML 预览）与贴图、小红书主题/老照片图文以及视频号与小红书视频草稿状态；屏蔽原始回执与敏感字段。
- **小红书三馆合集沙盒**：内置 `390×844` `<iframe sandbox="allow-scripts">` 受控预览与右上宿主胶囊避让框，支持《器物拆解博物架》《古今城迹时空图集》《风味食材与炊具图鉴》三馆展品及历史独立小工具仓（含 ZIP 10 MiB 体积条）。
- **动态局域网安全访问**：设置 `HOST=0.0.0.0` 后，自动实时放行活动网卡 IP 与本机 `.local` 主机名（换路由器或变网段零重启）；陌生域名仍返回 `403`。本机 `127.0.0.1` / `localhost` 直连免密，外部设备支持顶栏「局域网连接」一次性二维码扫码或访问口令验证并保持 30 天免登，支持本机一键重置口令吊销全部旧设备；二维码使用零依赖原生 ISO/IEC 18004 SVG 生成器渲染。
- **确定性签批与旁路运行态**：`scripts/wb_sign.py` 与引擎 `common.py` 逐字符兼容；`scripts/wb_state.py` 仅写入隐藏目录 `.workbench/`，绝不污染冻结哈希。

## 环境变量说明

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `HOST` | `127.0.0.1` | 服务监听地址。默认仅监听本机回环；允许 `127.0.0.1`、`::1`、`0.0.0.0`、`::` 或本机活动网卡地址。 |
| `PORT` | `18420` | 服务监听端口。 |
| `WORKBENCH_ACCESS_CODE` | 空（自动生成并持久化至 `.data/lan-auth.json`） | 可选的固定局域网外部设备访问口令；留空时自动生成 12 位易读高熵分组口令（`0600` 权限）。 |
| `WORKBENCH_ALLOWED_HOSTS` | 空 | 可选的额外允许 `Host`/`Origin` 主机名（逗号分隔），用于受控自定义局域网域名。 |
| `WORKBENCH_EXTERNAL_ROOT` | 空（不挂载默认外置盘） | 外置素材盘根目录；设置后自动派生 `<EXT>/travel`、`<EXT>/video`、`<EXT>/video/xhs-minitools`。 |
| `WORKBENCH_DEFAULT_ROOTS` | 空 | 可选 JSON 数组或逗号分隔路径，直接覆盖默认扫描根目录（常用于自定义路径或隔离测试）。 |
| `REMOTE_COMPUTE_SSH` | 空（安全降级为未配置） | 远端算力节点 SSH 目标（如 `user@render-node.local`）；留空时不会发起 SSH/SCP 请求。 |
| `WORKBENCH_FONT_DIR` | `~/Library/Fonts` | 本地开源字库目录，按白名单提供 `LxgwWenKai-Regular.ttf`、`NotoSansSC-Regular.otf`、`NotoSansSC-Bold.otf`。 |
| `WORKBENCH_PM_WORKSPACE` | `folder:pm-workspace` | Orca 主控 PM 会话工作区标识（如 `folder:<uuid>`）。 |
| `WORKBENCH_AGENTS_ROOT` | `~/.agents` | 公共视频规范与模板根目录（读取 `references/video-production/templates/design-tokens.json`）。 |
| `ORCA_CLI_COMMAND` | `orca` | Orca CLI 可执行文件路径，用于拉取模型列表与驱动会话。 |

## 目录结构

- `DESIGN.md`：米白书卷审片室设计规范（`design.md lint` 0 errors / 0 warnings）。
- `CONTRACT.md`：后端接口、确定性签批、双画幅与三馆合集契约。
- `server/`：基于 Node.js 24 原生模块（`node:http`、`node:sqlite`、`node:fs`、`node:child_process`）的本地网关、跨盘扫描器、Orca 调度桥与按需 SSH 探针。
- `web/`：零构建原生 ES 模块前端（审片驾驶舱、五轨材料灯箱、片库与新片立项）。
- `scripts/`：`wb_sign.py` 确定性签批器与 `wb_state.py` 旁路状态工具。
- `launchd/com.example.video-workbench.plist`：macOS LaunchAgent 通用示例模板（按需替换占位符后复制到 `~/Library/LaunchAgents/` 加载）。
