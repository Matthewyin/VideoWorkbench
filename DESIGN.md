---
version: alpha
name: Warm Paper Studio
description: 制片台 · 视频制作工作台温润米白书卷审片室设计系统。采用护眼宣纸米白与暖亚麻浅色阶，搭配免费可商用的霞鹜文楷（LXGW WenKai）与思源黑体（Noto Sans SC），并以 22px / 16px / 15px 放大字阶提供舒展清晰的长时间审片与制片阅读体验。
colors:
  primary: "#1F1D1A"
  secondary: "#5E584F"
  tertiary: "#B45309"
  neutral: "#FAF8F3"
  stage: "#F5F2EB"
  surface: "#FAF8F3"
  elevated: "#ECE7DC"
  hairline: "#DDD7CA"
  hairline-strong: "#C4BCAC"
  ink: "#1F1D1A"
  ink-muted: "#5E584F"
  status-pending: "#B45309"
  status-pass: "#15803D"
  status-blocked: "#B91C1C"
  status-running: "#0369A1"
  on-primary: "#FAF8F3"
  on-status-light: "#FAF8F3"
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
  pane-left: 304px
  pane-right: 356px
  nav-height: 58px
rounded:
  none: 0px
  sm: 4px
  md: 6px
  lg: 8px
  full: 9999px
components:
  topbar:
    backgroundColor: "{colors.neutral}"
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
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink-muted}"
    width: "{spacing.pane-left}"
    padding: "{spacing.lg}"
  inspector-panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    width: "{spacing.pane-right}"
    padding: "{spacing.lg}"
  segmented-control:
    backgroundColor: "{colors.stage}"
    textColor: "{colors.ink-muted}"
    rounded: "{rounded.md}"
    typography: "{typography.compact}"
    padding: "{spacing.xs}"
  segmented-item-active:
    backgroundColor: "{colors.surface}"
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
    backgroundColor: "{colors.elevated}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    typography: "{typography.compact}"
    padding: "{spacing.sm}"
  input:
    backgroundColor: "{colors.surface}"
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
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.lg}"
    padding: "{spacing.lg}"
---

# Warm Paper Studio (制片台米白书卷审片室)

## Overview

「制片台」是面向古建人文、文物三维拆解与双画幅烹饪科普制作的本机双向制片与审片工作台。本版按用户明确偏好采用**温润米白宣纸浅色体系（Warm Paper Studio）**，汲取东方古籍图录与现代纸本编辑室（Anthropic / Kinfolk 纸感体系）的柔和护眼质感，同时保留 `1px` 暖石发丝分栏的极简工程秩序。

界面打开即进入 `y = 0` 的单行顶栏与三栏工作台，零营销横幅、零装饰性胶囊徽章、零嵌套卡片。视频播放框自身保留纯净中性暗底衬边以便准确观察画面像素与五分区黄金甜区标尺，而四周工作区、工序树、文稿阅读纸与材料灯箱全部铺展在温润不刺眼的米白纸面上，配合整体放大的免费商用字体，适合长时间阅读考据笔记、核对字幕与拍板门禁。

## Colors

界面表面采用三层明度递进的暖米白纸感色阶，杜绝纯白 `#FFFFFF` 的屏幕眩光；所有文字与状态色均经过浅底对比度校准，严格高于 WCAG AA `4.5:1` 标准。

- **Primary (`#1F1D1A`)**: 浓墨炭黑，用于主文字与唯一主拍板按钮实底背景，在 `#FAF8F3` 与 `#F5F2EB` 米白纸面上对比度达 `15.4:1`。
- **Secondary (`#5E584F`)**: 暖褐灰次级文字，用于表头、路径、时间码与辅助说明，在米白底面对比度达 `6.8:1`，清晰且不抢主文视线。
- **Tertiary (`#B45309`)**: 深琥珀赭金，专用于当前待主人拍板门禁的左缘指示条、状态词与焦点高亮（米白底对比度 `5.1:1`）。
- **Neutral / Surface (`#FAF8F3`)**: 浅象牙米白，用于顶栏、左右功能侧栏、材料灯箱单元格与输入框表面。
- **Stage (`#F5F2EB`)**: 宣纸米白，用于中央检视舞台底布、分段切换器凹槽与跨盘片库底面。
- **Elevated (`#ECE7DC`)**: 暖亚麻米灰，用于悬停行、当前选中工序节点与次级按钮表面。
- **Hairline (`#DDD7CA`) 与 Hairline Strong (`#C4BCAC`)**: 暖石 `1px` 发丝分割线与表单控件描边，替代阴影与多重卡片外框。
- **矿物语义状态色（浅底高对比校准）**: 通过松石翠绿 `#15803D`（对比度 `5.0:1`）、阻断朱砂红 `#B91C1C`（对比度 `6.3:1`）、运行霁蓝 `#0369A1`（对比度 `5.9:1`）。

## Typography

全站严格限定 **2 套 100% 免费可商用开源字体族**（均采用 SIL Open Font License 1.1 协议，由本机字库直供，零版权风险、零外网依赖），不引入第 3 套等宽字体；时间码、帧号、分辨率与台账数值统一通过 `font-variant-numeric: tabular-nums` 实现等宽对齐。

- **霞鹜文楷 (`LXGW WenKai`)**: 用于左上角 `制片台` 字标（`26px`）、当前影片片名（`22px`）以及各分区主标题（`22px`）。兼具仿宋骨力与手写楷书温润感，与米白底色及古建、文物、饮食题材高度契合。
- **思源黑体 (`Noto Sans SC`)**: 承载全部工序条目、按钮、表单、表格、字幕校对与状态信息。全站整体放大为舒适易读的 **3 档正文字阶**：
  - `22px`（`heading` / `film-title`）: 分区主标题与影片标题；
  - `16px`（`body`）: 工序列表、主次按钮、输入框、口播文稿与正文段落；
  - `15px`（`compact`）: 顶栏分段标签、状态词、表格内容、时间码与辅助说明（全站严禁 `< 15px` 的界面小字，仅缩放视频画框内部的像素坐标示意字按画幅比例渲染）。

## Layout

桌面端（`>= 1200px`）采用舒展的三栏全高工作台，为放大后的 `16px / 15px` 字阶留足呼吸宽度：

- **单行顶栏 (`58px` 最小高度，窄屏有序换行)**: 左组为 `26px` 霞鹜文楷 `制片台` 字标与影片下拉选择器；中组为三视图分段切换器；右组为外置盘与远端算力节点状态摘要。
- **左栏 (`304px`，中屏自适应收至 `268px`)**: 当前影片片名与主色信息，下方按「主轴制作工序」与「并行交付支线」列出 `16px` 可点击工序行，待拍板项左缘亮起 `3px` 深琥珀金竖条。
- **中栏 (`minmax(0, 1fr)`)**: 宣纸米白检视舞台。视频与图片画框内部保持 `#141414` 中性暗色衬底以确保画面边缘与五分区标尺清晰可辨；文稿选向与字幕核查表直接铺展在宽行距米白阅读纸上。
- **右栏 (`356px`，中屏自适应收至 `320px`)**: 上部为当前唯一主拍板决策单，下部为跨厂商异构盲审表、远端帧进度条、预算台账与专属 Orca 会话消息流。
- **平板与移动端降级**: `<= 1024px` 右栏下沉跨满双列；`<= 720px`（含 `390×844` 手机视口）转为单列堆叠，确保大字号下依然零横向溢出。

## Elevation & Depth

采用无阴影纸本层叠逻辑，仅靠 **3 档暖米白明度差**（`#F5F2EB` 宣纸舞台 / `#FAF8F3` 象牙面板 / `#ECE7DC` 亚麻选中态）与 **`1px` 暖石发丝线（`#DDD7CA`）** 建立秩序，彻底摒弃厚重投影与嵌套卡片框。分段切换器激活滑块采用 `#FAF8F3` 象牙面配 `1px solid #C4BCAC` 细边，触感清晰干脆。

## Shapes

- **视频与图像画框 (`0px`)**: 保持锐利直角，绝不裁切视频四角像素与安全区标尺。
- **表单与交互控件 (`6px`)**: 按钮、下拉选择器、输入框与分段切换器统一采用 `6px` 微圆角。
- **进度槽与细部控件 (`4px`)**: 分段激活滑块与进度条轨道采用 `4px` 圆角。
- **宿主胶囊避让框 (`9999px`)**: 仅在 `390×844` 小工具沙盒内模拟小红书右上胶囊避让区时使用全圆角。

## Motion & Micro-interaction

- **克制瞬时响应**: 过渡时长锁定 `160ms` 至 `200ms`，曲线统一使用 `cubic-bezier(0.22, 1, 0.36, 1)`，严禁 `transition: all`。
- **显式过渡属性**: 仅对 `background-color`、`border-color`、`color`、`opacity`、`width` 声明过渡。
- **无障碍支持**: 完整支持 `@media (prefers-reduced-motion: reduce)`，零假 `"LIVE"` 闪烁圆点。

## Components

- **分段切换器 (Segmented Control)**: 置于 `#F5F2EB` 宣纸凹槽内，激活项升起为 `#FAF8F3` 象牙白并带细描边，`15px` 思源黑体中等字重。
- **五分区黄金甜区像素标尺 (Sweet-Spot Ruler)**: 在视频暗底画框之上按真实 `designTokens` 像素比例叠加矢量安全区辅助线，标尺色彩针对视频画面保持高对比可读性。
- **唯一拍板决策单 (Gate Action Form)**: 浓墨炭黑 `#1F1D1A` 主按钮配象牙白文字，视觉重心明确，每次仅聚焦当前阻塞门禁。
- **跨厂商异构盲审表与配音合规表**: `15px` 思源黑体 `tabular-nums` 表格，以 `#DDD7CA` 单线分隔，违规行以浅朱砂底色柔和警示。
- **受控小工具沙盒 (Minitool Sandbox)**: `390×844` 比例容器承载离线 H5 包，外框与米白舞台自然衔接。

## Do's and Don'ts

### Do

- 始终使用免费可商用的 `LXGW WenKai`（霞鹜文楷）与 `Noto Sans SC`（思源黑体）双字体组合。
- 始终保持正文 `16px`、辅助信息不低于 `15px`、主标题 `22px` 的舒展大字阶。
- 始终维持米白纸面与深炭黑/暖褐灰文字的高对比度（`>= 4.5:1`），同时为视频画框本身保留深色内衬以便看清画面边界。

### Don't

- 不要使用刺眼的纯白 `#FFFFFF` 铺满大面积背景，也不要退回小字号（`< 15px`）密集排布。
- 不要引入未经授权的商业收费字体或第 3 套等宽代码字体。
- 不要添加卡片套卡片、标题上方小帽标签、非交互装饰徽章、破折号 `—` 或 `transition: all`。
