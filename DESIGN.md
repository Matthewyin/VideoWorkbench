---
version: alpha
name: Warm Paper Studio
description: 制片台 · 视频制作工作台三栏护眼浅色审片室设计系统。顶栏采用暖象牙米白，左中右三栏分别采用豆沙浅青绿、温润宣纸暖亚麻与柔和杏仁米黄，全站无深色背景、无纯白眩光；搭配霞鹜文楷（LXGW WenKai）与思源黑体（Noto Sans SC）以及 22px / 16px / 15px 放大字阶，支持鼠标拖拽调整三栏宽度并记忆偏好。
colors:
  primary: "#1F1D1A"
  secondary: "#504B43"
  tertiary: "#9A4406"
  nav: "#FBF9F4"
  left-bg: "#EAF2E8"
  left-hover: "#DCE8DA"
  left-active: "#CFE0CC"
  left-line: "#C5D5C2"
  stage: "#F4F1EA"
  stage-slot: "#E8E3D8"
  right-bg: "#F8EFE2"
  right-card: "#FCF8F2"
  right-hover: "#EFE2CE"
  right-line: "#DFCDBA"
  surface: "#FBF9F4"
  hairline: "#DDD7CA"
  hairline-strong: "#C4BCAC"
  ink: "#1F1D1A"
  ink-muted: "#504B43"
  status-pending: "#9A4406"
  status-pass: "#146C34"
  status-blocked: "#A61B1B"
  status-running: "#035D8E"
  on-primary: "#FBF9F4"
  on-status-light: "#FBF9F4"
typography:
  wordmark:
    fontFamily: "LXGW WenKai, LxgwWenKai-Regular, Kaiti SC, Songti SC, serif"
    fontSize: 26px
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: -0.01em
  heading:
    fontFamily: "LXGW WenKai, LxgwWenKai-Regular, Kaiti SC, Songti SC, serif"
    fontSize: 22px
    fontWeight: 700
    lineHeight: 1.35
    letterSpacing: -0.01em
  film-title:
    fontFamily: "LXGW WenKai, LxgwWenKai-Regular, Kaiti SC, Songti SC, serif"
    fontSize: 22px
    fontWeight: 700
    lineHeight: 1.35
    letterSpacing: 0em
  body:
    fontFamily: "Noto Sans SC, PingFang SC, Hiragino Sans GB, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: 0em
    fontFeature: '"tnum" 1'
  compact:
    fontFamily: "Noto Sans SC, PingFang SC, Hiragino Sans GB, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: 15px
    fontWeight: 500
    lineHeight: 1.45
    letterSpacing: 0em
    fontFeature: '"tnum" 1'
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 22px
  pane-left: 296px
  pane-right: 384px
  splitter: 6px
  min-stage: 360px
  nav-height: 58px
rounded:
  none: 0px
  sm: 4px
  md: 6px
  lg: 8px
  full: 9999px
components:
  topbar:
    backgroundColor: "{colors.nav}"
    textColor: "{colors.ink}"
    typography: "{typography.compact}"
    height: "{spacing.nav-height}"
    padding: "{spacing.md}"
  stage:
    backgroundColor: "{colors.stage}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "{spacing.xl}"
  sidebar:
    backgroundColor: "{colors.left-bg}"
    textColor: "{colors.ink-muted}"
    width: "{spacing.pane-left}"
    padding: "{spacing.lg}"
  sidebar-item-hover:
    backgroundColor: "{colors.left-hover}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
  sidebar-item-active:
    backgroundColor: "{colors.left-active}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
  sidebar-divider:
    backgroundColor: "{colors.left-line}"
    height: 1px
  splitter-handle:
    backgroundColor: "{colors.hairline}"
    width: "{spacing.splitter}"
  inspector-panel:
    backgroundColor: "{colors.right-bg}"
    textColor: "{colors.ink}"
    width: "{spacing.pane-right}"
    padding: "{spacing.lg}"
  inspector-option-hover:
    backgroundColor: "{colors.right-hover}"
    textColor: "{colors.ink}"
    typography: "{typography.compact}"
  inspector-divider:
    backgroundColor: "{colors.right-line}"
    height: 1px
  segmented-control:
    backgroundColor: "{colors.stage-slot}"
    textColor: "{colors.ink-muted}"
    rounded: "{rounded.md}"
    typography: "{typography.compact}"
    padding: "{spacing.xs}"
  segmented-item-active:
    backgroundColor: "{colors.nav}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    typography: "{typography.compact}"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.md}"
    typography: "{typography.body}"
    padding: "{spacing.md}"
  button-secondary:
    backgroundColor: "{colors.stage-slot}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    typography: "{typography.compact}"
    padding: "{spacing.sm}"
  input:
    backgroundColor: "{colors.right-card}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    typography: "{typography.body}"
    padding: "{spacing.sm}"
  gate-pending:
    backgroundColor: "{colors.status-pending}"
    textColor: "{colors.on-status-light}"
    rounded: "{rounded.sm}"
    typography: "{typography.compact}"
  gate-pass:
    backgroundColor: "{colors.status-pass}"
    textColor: "{colors.on-status-light}"
    typography: "{typography.compact}"
  gate-blocked:
    backgroundColor: "{colors.status-blocked}"
    textColor: "{colors.on-status-light}"
    typography: "{typography.compact}"
  gate-running:
    backgroundColor: "{colors.status-running}"
    textColor: "{colors.on-status-light}"
    typography: "{typography.compact}"
  hairline-divider:
    backgroundColor: "{colors.hairline}"
    height: 1px
  hairline-strong-divider:
    backgroundColor: "{colors.hairline-strong}"
    height: 1px
  capsule-safe-zone:
    backgroundColor: "{colors.hairline}"
    rounded: "{rounded.full}"
    typography: "{typography.compact}"
  wordmark-brand:
    textColor: "{colors.ink}"
    typography: "{typography.wordmark}"
  film-heading:
    textColor: "{colors.ink}"
    typography: "{typography.film-title}"
  section-heading:
    textColor: "{colors.ink}"
    typography: "{typography.heading}"
  secondary-copy:
    textColor: "{colors.secondary}"
    typography: "{typography.compact}"
  primary-accent-text:
    textColor: "{colors.tertiary}"
    typography: "{typography.compact}"
  panel-lg-frame:
    backgroundColor: "{colors.right-card}"
    rounded: "{rounded.lg}"
    padding: "{spacing.lg}"
---

# Warm Paper Studio (制片台三栏护眼浅色审片室)

## Overview

「制片台」是面向古建人文、文物三维拆解与双画幅烹饪科普制作的本机双向制片与审片工作台。本版采用**三栏分区护眼浅色纸本体系（Warm Paper Studio）**：全部区域维持高明度（`L*` 约 `90–97`）、低眩光、无纯白 `#FFFFFF` 与无深色工作区背景，同时通过冷暖色相差异清晰划分左栏工序导航、中栏审片画布舞台与右栏拍板决策区。

界面打开即进入 `y = 0` 的单行顶栏与可拖拽三栏工作台。仅 `<video>` 与 `<img>` 媒体框内部保留标准审片中性暗灰衬底 `#181818` 以便准确辨识边缘像素与五分区黄金甜区标尺，其余工作区、工具栏、工序目录、文稿阅读纸与材料灯箱全部铺展在温润护眼的浅色纸面上。

## Colors

所有文字与语义状态色均已在豆沙浅青绿 `#EAF2E8`、宣纸暖亚麻 `#F4F1EA` 与杏仁暖米黄 `#F8EFE2` 三栏底色上完成 WCAG AA 对比度校准：主文字对比度达 `14.7:1` 以上，次级文字达 `7.5:1` 以上，四种状态色在三栏主底色上全部 `>= 5.7:1`。

- **顶栏 (`#FBF9F4`)**: 暖象牙米白顶部锚点，底边 `1px solid #DDD7CA`。
- **左栏 · 工序导航区（豆沙浅青绿 Celadon Sage）**: 主底 `#EAF2E8`、悬停 `#DCE8DA`、选中 `#CFE0CC`、分割线 `#C5D5C2`。柔和植物青绿适合长期浏览目录与步骤状态，与中栏暖宣纸形成自然冷暖分区。
- **中栏 · 审片画布舞台（温润宣纸暖亚麻 Warm Oat Linen）**: 主底 `#F4F1EA`、凹槽与次级控件底 `#E8E3D8`。中性偏暖纸感不干扰成片与古照色彩判断。
- **右栏 · 拍板决策与运行透视区（柔和杏仁暖米黄 Soft Apricot Cream）**: 主底 `#F8EFE2`、输入与选项卡片底 `#FCF8F2`、悬停 `#EFE2CE`、分割线 `#DFCDBA`。温润米黄突出人工拍板与审计重点。
- **主次文字**: 主墨色 `#1F1D1A`、暖褐灰次级色 `#504B43`。
- **矿物语义状态色**: 待拍板琥珀赭金 `#9A4406`、已通过松石翠绿 `#146C34`、阻断朱砂红 `#A61B1B`、运行霁蓝 `#035D8E`。

## Typography

全站严格限定 **2 套 100% 免费可商用开源字体族**（均采用 SIL Open Font License 1.1 协议，由本机字库直供，零版权风险、零外网依赖），不引入第 3 套等宽字体；时间码、帧号、步骤码、分辨率与台账数值统一通过 `font-variant-numeric: tabular-nums` 实现等宽对齐。

- **霞鹜文楷 (`LXGW WenKai`)**: 用于左上角 `制片台` 字标（`26px`）、当前影片片名（`22px`）以及各分区主标题（`22px`）。
- **思源黑体 (`Noto Sans SC`)**: 承载全部工序条目、按钮、表单、表格、字幕校对与状态信息。全站严格维持 3 档清晰字阶：
  - `22px`（`heading` / `film-title`）: 分区主标题与影片标题；
  - `16px`（`body`）: 工序名称、主次按钮、输入框、口播文稿与正文段落；
  - `15px`（`compact`）: 顶栏分段标签、步骤编号徽记、状态标签、元信息标签、表格内容与时间码（全站界面字号严禁 `< 15px`，仅缩放视频画框内部的像素坐标示意字按画幅比例渲染）。

## Layout

桌面端（`>= 1025px`）采用 **5 列可拖拽全高网格**，通过 Pointer Events 与本地存储记忆用户偏好的栏宽：

- **网格模板**: `var(--wb-left-w, 296px) 6px minmax(360px, 1fr) 6px var(--wb-right-w, 384px)`。
- **拖拽分隔条 (`6px` 热区，中央 `1px` 细线)**: 左栏允许范围 `220px` 至 `520px`（双击恢复 `296px`），右栏允许范围 `280px` 至 `660px`（双击恢复 `384px`），并动态保护中栏最小可用宽度 `>= 360px`。拖拽期间对 `document.body` 启用光标锁定与 `iframe` 指针穿透，避免扫过内嵌文稿或沙盒时丢失事件；支持聚焦分隔条后按左右方向键以 `16px` 步进微调。
- **左栏吸顶片头与滚动工序区**: 顶部固定区（`.wb-left-header`）紧凑集成影片片名（最多 2 行，悬停看全名）、元信息标签（技能简称、带真实颜色方块的底色值、不拆行会话短号）、`4px` 主轴总体进度条以及双画幅切换器（如适用）。下方工序列表独立滚动，主轴工序采用「编号徽记 + 精炼工序名 + 不换行状态标签」三段排版杜绝单字孤行；并行交付支线收入可折叠 `<details>` 分组（若存在待拍板支线则自动展开提醒）。
- **中栏 (`minmax(360px, 1fr)`)**: 宣纸暖亚麻检视舞台，随分隔条拖拽由 `ResizeObserver` 实时重算缩放适应框。
- **右栏 (`var(--wb-right-w, 384px)`)**: 杏仁暖米黄决策与透视区，上部为当前唯一主拍板决策单，下部为跨厂商异构盲审表、远端帧进度条、预算台账与专属 Orca 会话消息流。
- **专注画布与窄屏降级**: 专注画布模式（`.is-focus-canvas`）或视口 `<= 1024px` 时自动隐藏分隔条；`<= 1024px` 右栏下沉跨满双列，`<= 720px` 转为单列堆叠。

## Elevation & Depth

采用无阴影纸本层叠逻辑，仅靠 **三栏冷暖浅色纸面色差**（豆沙青绿 / 宣纸亚麻 / 杏仁米黄）与 **`1px` 柔和分割线** 建立清晰秩序，摒弃厚重投影与嵌套卡片框。

## Shapes

- **视频与图像画框 (`0px`)**: 保持锐利直角，绝不裁切视频四角像素与安全区标尺。
- **表单与交互控件 (`6px`)**: 按钮、下拉选择器、输入框与分段切换器统一采用 `6px` 微圆角。
- **步骤徽记、进度槽与细部控件 (`4px`)**: 步骤编号徽记、分段激活滑块与进度条轨道采用 `4px` 圆角。
- **宿主胶囊避让框 (`9999px`)**: 仅在 `390×844` 小工具沙盒内模拟小红书右上胶囊避让区时使用全圆角。

## Motion & Micro-interaction

- **克制瞬时响应**: 过渡时长锁定 `160ms` 至 `200ms`，曲线统一使用 `cubic-bezier(0.22, 1, 0.36, 1)`，严禁 `transition: all`。
- **显式过渡属性**: 仅对 `background-color`、`border-color`、`color`、`opacity`、`width` 声明过渡；拖拽分栏期间直接更新 CSS 自定义属性，不触发整棵 DOM 重绘。
- **无障碍支持**: 完整支持 `@media (prefers-reduced-motion: reduce)`，零假 `"LIVE"` 闪烁圆点。

## Components

- **可拖拽垂直分隔条 (Pane Splitter)**: 具备 `role="separator"`、`aria-orientation="vertical"`、`tabindex="0"`，悬停或拖拽时中央细线高亮为温润琥珀金 `#9A4406`。
- **分段切换器 (Segmented Control)**: 置于 `#E8E3D8` 凹槽内，激活项升起为 `#FBF9F4` 暖象牙面并带细描边，`15px` 思源黑体中等字重。
- **工序三段行 (Step Row)**: 左列等宽步骤码（如 `P0`、`S2`、`S3`、`G1`），中列精炼工序名，右列不换行状态标签，待拍板项左侧亮起 `3px` 琥珀金指示条。
- **并行交付支线折叠组 (Collapsible Branch Group)**: 使用原生 `<details>` 展示支线就绪统计，状态记忆于前端状态对象以防后台实时刷新重置展开态。
- **五分区黄金甜区像素标尺 (Sweet-Spot Ruler)**: 在视频暗底画框之上按真实 `designTokens` 像素比例叠加矢量安全区辅助线。
- **唯一拍板决策单 (Gate Action Form)**: 浓墨炭黑 `#1F1D1A` 主按钮配暖象牙白文字，输入与选项底色取自右栏卡片浅色 `#FCF8F2`。

## Do's and Don'ts

### Do

- 始终保持三栏明显可区分的护眼浅色色相（豆沙青绿、宣纸暖亚麻、杏仁暖米黄）与高对比度文字。
- 始终保持正文 `16px`、辅助信息与步骤编号不低于 `15px`、主标题 `22px` 的舒展字阶。
- 始终在后台实时刷新重绘时保留用户拖好的三栏宽度、支线折叠态与输入草稿。

### Don't

- 不要在左右中三栏工作区使用深色背景或刺眼纯白 `#FFFFFF`。
- 不要让步骤标题在默认栏宽下出现单字孤行折行，也不要把会话编号标签劈成两行。
- 不要引入未经授权的商业收费字体、第 3 套等宽代码字体、长破折号（U+2014）或 `transition: all`。
