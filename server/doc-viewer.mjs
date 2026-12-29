// 零依赖 Markdown 转安全 HTML 渲染器与 Warm Paper Studio 文稿阅读页模板
import path from "node:path";

export const DOC_ALLOWED_EXT_RE = /\.(md|markdown|txt|srt|tsv|csv|log|sha256|json)$/i;
export const MARKDOWN_EXT_RE = /\.(md|markdown)$/i;
export const OPEN_LOCAL_ALLOWED_EXT_RE = /\.(md|markdown|txt|srt|tsv|csv|sha256|json|pdf|png|jpe?g|webp|gif|svg|mp4|mov|webm|mp3|wav|m4a|zip)$/i;
export const DOC_MAX_BYTES = 5 * 1024 * 1024;

const MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|svg|mp4|mov|webm|mp3|wav|m4a|pdf)$/i;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/=\s]+$/i;
const HTTP_URL_RE = /^https?:\/\//i;
const DANGEROUS_PROTOCOL_RE = /^(?:javascript|vbscript|data|file):/i;

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function defaultForbiddenCheck(relPath) {
  const normalized = String(relPath || "").replace(/\\/g, "/");
  return normalized.split("/").some((s) => s === "..");
}

function splitUrlAndSuffix(rawTarget) {
  const trimmed = String(rawTarget || "").trim();
  const unwrapped = trimmed.startsWith("<") && trimmed.endsWith(">")
    ? trimmed.slice(1, -1).trim()
    : trimmed;
  // 去掉可选的 Markdown 链接标题，例如 path "title"
  const spaceIdx = unwrapped.search(/\s+/);
  const urlOnly = spaceIdx > 0 ? unwrapped.slice(0, spaceIdx) : unwrapped;
  const hashIdx = urlOnly.indexOf("#");
  const withoutHash = hashIdx >= 0 ? urlOnly.slice(0, hashIdx) : urlOnly;
  const hash = hashIdx >= 0 ? urlOnly.slice(hashIdx) : "";
  const queryIdx = withoutHash.indexOf("?");
  const filePart = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  return { raw: urlOnly, filePart, hash };
}

function resolveRelativeTarget(baseRelPath, rawFilePart, isPathForbidden) {
  let decoded = rawFilePart;
  try {
    decoded = decodeURIComponent(rawFilePart);
  } catch {
    decoded = rawFilePart;
  }
  const normalizedInput = decoded.replace(/\\/g, "/");
  if (!normalizedInput || normalizedInput.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(normalizedInput)) {
    return null;
  }
  const baseDir = path.posix.dirname(String(baseRelPath || "").replace(/\\/g, "/"));
  const joined = baseDir && baseDir !== "." ? `${baseDir}/${normalizedInput}` : normalizedInput;
  const resolved = path.posix.normalize(joined);
  if (!resolved || resolved === "." || resolved.startsWith("/") || resolved.startsWith("..") || resolved.split("/").includes("..")) {
    return null;
  }
  if (isPathForbidden(resolved)) return null;
  return resolved;
}

function buildSafeLinkHtml(labelHtml, rawTarget, ctx) {
  const { root, relPath, isPathForbidden } = ctx;
  const { raw, filePart, hash } = splitUrlAndSuffix(rawTarget);
  if (!raw) return labelHtml;

  // 严禁危险协议
  if (DANGEROUS_PROTOCOL_RE.test(raw)) {
    return labelHtml;
  }

  // 外链
  if (HTTP_URL_RE.test(raw)) {
    return `<a class="wb-doc-ext-link" href="${escapeHtml(raw)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`;
  }

  // 页内锚点
  if (raw.startsWith("#")) {
    return `<a class="wb-doc-link" href="${escapeHtml(raw)}">${labelHtml}</a>`;
  }

  // 项目内相对路径
  const resolved = resolveRelativeTarget(relPath, filePart, isPathForbidden);
  if (!resolved) return labelHtml;

  if (DOC_ALLOWED_EXT_RE.test(resolved)) {
    const href = `/api/doc?root=${encodeURIComponent(root)}&path=${encodeURIComponent(resolved)}${hash}`;
    return `<a class="wb-doc-link" href="${escapeHtml(href)}">${labelHtml}</a>`;
  }
  if (MEDIA_EXT_RE.test(resolved)) {
    const href = `/api/media?root=${encodeURIComponent(root)}&path=${encodeURIComponent(resolved)}${hash}`;
    return `<a class="wb-doc-link" href="${escapeHtml(href)}" target="_blank" rel="noopener">${labelHtml}</a>`;
  }
  return labelHtml;
}

function buildSafeImageHtml(rawAlt, rawTarget, ctx) {
  const { root, relPath, isPathForbidden } = ctx;
  const { raw, filePart } = splitUrlAndSuffix(rawTarget);
  const alt = escapeHtml(rawAlt);
  if (!raw) return alt;

  if (SAFE_DATA_IMAGE_RE.test(raw)) {
    return `<img class="wb-doc-img" loading="lazy" src="${escapeHtml(raw)}" alt="${alt}">`;
  }
  if (DANGEROUS_PROTOCOL_RE.test(raw)) {
    return `<span class="wb-doc-blocked-media">[已拦截图片：${alt || "无效协议"}]</span>`;
  }
  if (HTTP_URL_RE.test(raw)) {
    return `<img class="wb-doc-img" loading="lazy" src="${escapeHtml(raw)}" alt="${alt}">`;
  }
  const resolved = resolveRelativeTarget(relPath, filePart, isPathForbidden);
  if (!resolved || !MEDIA_EXT_RE.test(resolved)) {
    return `<span class="wb-doc-blocked-media">[无法预览图片：${alt || escapeHtml(filePart)}]</span>`;
  }
  const src = `/api/media?root=${encodeURIComponent(root)}&path=${encodeURIComponent(resolved)}`;
  return `<img class="wb-doc-img" loading="lazy" src="${escapeHtml(src)}" alt="${alt}">`;
}

// 查找成对的括号，避免图片或链接 URL 中包含括号时截断
function readLinkDestination(str, openParenIdx) {
  let depth = 0;
  for (let i = openParenIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\\" && i + 1 < str.length) {
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return { target: str.slice(openParenIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

function readBracketContent(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\\" && i + 1 < str.length) {
      i++;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return { text: str.slice(openIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

// 先按令牌切分原文再逐段转义，避免双重转义或原始 HTML 注入
function renderInline(rawText, ctx) {
  const src = String(rawText || "");
  let out = "";
  let i = 0;

  while (i < src.length) {
    // 1. 行内代码（支持单个或多个反引号）
    if (src[i] === "`") {
      let ticks = 0;
      while (src[i + ticks] === "`") ticks++;
      const fence = "`".repeat(ticks);
      const closeIdx = src.indexOf(fence, i + ticks);
      if (closeIdx > i + ticks) {
        const codeText = src.slice(i + ticks, closeIdx);
        out += `<code class="wb-doc-inline-code">${escapeHtml(codeText)}</code>`;
        i = closeIdx + ticks;
        continue;
      }
      out += escapeHtml(fence);
      i += ticks;
      continue;
    }

    // 2. 反斜杠转义字符
    if (src[i] === "\\" && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(src[i + 1])) {
      out += escapeHtml(src[i + 1]);
      i += 2;
      continue;
    }

    // 3. 图片 ![alt](src)
    if (src[i] === "!" && src[i + 1] === "[") {
      const bracket = readBracketContent(src, i + 1);
      if (bracket && src[bracket.endIdx + 1] === "(") {
        const dest = readLinkDestination(src, bracket.endIdx + 1);
        if (dest) {
          out += buildSafeImageHtml(bracket.text, dest.target, ctx);
          i = dest.endIdx + 1;
          continue;
        }
      }
    }

    // 4. 链接 [label](href)
    if (src[i] === "[") {
      const bracket = readBracketContent(src, i);
      if (bracket && src[bracket.endIdx + 1] === "(") {
        const dest = readLinkDestination(src, bracket.endIdx + 1);
        if (dest) {
          const labelHtml = renderInline(bracket.text, ctx);
          out += buildSafeLinkHtml(labelHtml, dest.target, ctx);
          i = dest.endIdx + 1;
          continue;
        }
      }
    }

    // 5. 加粗 **text** / __text__
    if (src.startsWith("**", i) || src.startsWith("__", i)) {
      const marker = src.slice(i, i + 2);
      const closeIdx = src.indexOf(marker, i + 2);
      if (closeIdx > i + 2) {
        out += `<strong>${renderInline(src.slice(i + 2, closeIdx), ctx)}</strong>`;
        i = closeIdx + 2;
        continue;
      }
    }

    // 6. 删除线 ~~text~~
    if (src.startsWith("~~", i)) {
      const closeIdx = src.indexOf("~~", i + 2);
      if (closeIdx > i + 2) {
        out += `<del>${renderInline(src.slice(i + 2, closeIdx), ctx)}</del>`;
        i = closeIdx + 2;
        continue;
      }
    }

    // 7. 斜体 *text*（不对单个下划线做斜体解析，避免误伤文件名和标识符）
    if (src[i] === "*" && src[i + 1] !== "*" && src[i + 1] !== " ") {
      let closeIdx = -1;
      for (let j = i + 1; j < src.length; j++) {
        if (src[j] === "`") {
          const next = src.indexOf("`", j + 1);
          if (next > j) j = next;
          continue;
        }
        if (src[j] === "*" && src[j - 1] !== " " && src[j - 1] !== "\\") {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 1) {
        out += `<em>${renderInline(src.slice(i + 1, closeIdx), ctx)}</em>`;
        i = closeIdx + 1;
        continue;
      }
    }

    // 8. 普通字符（一律实体转义）
    out += escapeHtml(src[i]);
    i++;
  }

  return out;
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let buf = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      buf += "|";
      i++;
      continue;
    }
    if (trimmed[i] === "`") {
      const closeIdx = trimmed.indexOf("`", i + 1);
      if (closeIdx > i) {
        buf += trimmed.slice(i, closeIdx + 1);
        i = closeIdx;
        continue;
      }
    }
    if (trimmed[i] === "|") {
      cells.push(buf.trim());
      buf = "";
      continue;
    }
    buf += trimmed[i];
  }
  cells.push(buf.trim());
  return cells;
}

function parseTableAlignments(separatorLine) {
  if (!separatorLine || !separatorLine.includes("-")) return null;
  if (!separatorLine.includes("|") && !/^:?-{1,}:?$/.test(separatorLine.trim())) return null;
  const cells = splitTableRow(separatorLine);
  if (cells.length === 0) return null;
  const aligns = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) aligns.push("center");
    else if (right) aligns.push("right");
    else if (left) aligns.push("left");
    else aligns.push("");
  }
  return aligns;
}

function isHorizontalRule(line) {
  return /^(?: {0,3})(?:(\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/.test(line.trim());
}

function parseFenceOpen(line) {
  const m = line.match(/^(?: {0,3})(`{3,}|~{3,})([^\n]*)$/);
  if (!m) return null;
  const langRaw = m[2].trim().split(/\s+/)[0] || "";
  const lang = /^[a-z0-9_+-]+$/i.test(langRaw) ? langRaw : "";
  return { marker: m[1][0], length: m[1].length, lang };
}

function isListItemLine(line) {
  return /^(?:\s*)(?:[-*+]|\d+\.)\s+/.test(line);
}

function isBlockStart(lines, idx) {
  const line = lines[idx];
  if (!line.trim()) return true;
  if (parseFenceOpen(line)) return true;
  if (/^(?: {0,3})#{1,6}\s+/.test(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (/^(?: {0,3})>/.test(line)) return true;
  if (isListItemLine(line)) return true;
  if (line.includes("|") && idx + 1 < lines.length && parseTableAlignments(lines[idx + 1])) return true;
  return false;
}

function renderListBlock(lines, startIdx, ctx) {
  const firstMatch = lines[startIdx].match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
  const baseIndent = firstMatch[1].length;
  const ordered = /^\d+\.$/.test(firstMatch[2]);
  const tag = ordered ? "ol" : "ul";
  const items = [];
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // 允许列表内空行后继续同级列表项，否则结束
      if (i + 1 < lines.length) {
        const nextMatch = lines[i + 1].match(/^(\s*)([-*+]|\d+\.)\s+/);
        if (nextMatch && nextMatch[1].length === baseIndent && /^\d+\.$/.test(nextMatch[2]) === ordered) {
          i++;
          continue;
        }
      }
      break;
    }
    const m = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
    if (!m || m[1].length < baseIndent) break;
    if (m[1].length > baseIndent) {
      // 递归渲染缩进子列表
      const nested = renderListBlock(lines, i, ctx);
      if (items.length > 0) {
        items[items.length - 1].nested += nested.html;
      } else {
        items.push({ content: "", task: null, nested: nested.html });
      }
      i = nested.nextIdx;
      continue;
    }
    if (/^\d+\.$/.test(m[2]) !== ordered) break;

    let itemText = m[3];
    let task = null;
    const taskMatch = itemText.match(/^\[([ xX])\]\s+(.*)$/);
    if (!ordered && taskMatch) {
      task = taskMatch[1].toLowerCase() === "x";
      itemText = taskMatch[2];
    }
    items.push({ content: itemText, task, nested: "" });
    i++;

    // 收集缩进续行
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      items[items.length - 1].content += `\n${lines[i].trim()}`;
      i++;
    }
  }

  const body = items.map((it) => {
    const textHtml = it.content
      .split("\n")
      .map((part) => renderInline(part, ctx))
      .join("<br>");
    if (it.task !== null) {
      const checkedAttr = it.task ? " checked" : "";
      return `<li class="wb-doc-task"><input type="checkbox" disabled${checkedAttr}><span>${textHtml}</span>${it.nested}</li>`;
    }
    return `<li>${textHtml}${it.nested}</li>`;
  }).join("");

  return { html: `<${tag} class="wb-doc-list">${body}</${tag}>`, nextIdx: i };
}

function renderBlocks(markdown, ctx) {
  const lines = String(markdown || "").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 跳过空行
    if (!line.trim()) {
      i++;
      continue;
    }

    // 围栏代码块（内部不做 HTML 注释剥离，原样实体转义）
    const fence = parseFenceOpen(line);
    if (fence) {
      const codeLines = [];
      i++;
      const closeRe = new RegExp(`^(?: {0,3})${fence.marker}{${fence.length},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const langClass = fence.lang ? ` class="language-${escapeHtml(fence.lang)}"` : "";
      blocks.push(`<pre class="wb-doc-code"><code${langClass}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // 标题
    const headingMatch = line.match(/^(?: {0,3})(#{1,6})\s+(.*?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      blocks.push(`<h${level} class="wb-doc-h${level}">${renderInline(text, ctx)}</h${level}>`);
      i++;
      continue;
    }

    // 水平分割线
    if (isHorizontalRule(line)) {
      blocks.push(`<hr class="wb-doc-hr">`);
      i++;
      continue;
    }

    // GFM 管道表格
    if (line.includes("|") && i + 1 < lines.length) {
      const aligns = parseTableAlignments(lines[i + 1]);
      if (aligns) {
        const headers = splitTableRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        const colCount = Math.max(headers.length, aligns.length);
        const alignAttr = (idx) => (aligns[idx] ? ` style="text-align:${aligns[idx]}"` : "");
        const theadCells = [];
        for (let c = 0; c < colCount; c++) {
          theadCells.push(`<th${alignAttr(c)}>${renderInline(headers[c] || "", ctx)}</th>`);
        }
        const tbodyRows = rows.map((row) => {
          const tds = [];
          for (let c = 0; c < colCount; c++) {
            tds.push(`<td${alignAttr(c)}>${renderInline(row[c] || "", ctx)}</td>`);
          }
          return `<tr>${tds.join("")}</tr>`;
        }).join("");
        blocks.push(
          `<div class="wb-doc-table-wrap"><table class="wb-doc-table"><thead><tr>${theadCells.join("")}</tr></thead><tbody>${tbodyRows}</tbody></table></div>`,
        );
        continue;
      }
    }

    // 引用块
    if (/^(?: {0,3})>/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^(?: {0,3})>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^(?: {0,3})>\s?/, ""));
        i++;
      }
      blocks.push(`<blockquote class="wb-doc-blockquote">${renderBlocks(quoteLines.join("\n"), ctx)}</blockquote>`);
      continue;
    }

    // 列表与任务清单
    if (isListItemLine(line)) {
      const list = renderListBlock(lines, i, ctx);
      blocks.push(list.html);
      i = list.nextIdx;
      continue;
    }

    // 普通段落
    const paraLines = [];
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i]);
      i++;
    }
    const paraHtml = paraLines.map((l) => renderInline(l, ctx)).join("<br>");
    blocks.push(`<p class="wb-doc-p">${paraHtml}</p>`);
  }

  return blocks.join("\n");
}

// 剥离围栏代码块外部的 HTML 注释，保留代码块内示例注释
function stripHtmlCommentsOutsideCode(markdown) {
  const normalized = String(markdown || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const segments = [];
  const lines = normalized.split("\n");
  let activeFence = null;
  let buffer = [];

  const flushPlain = () => {
    if (buffer.length === 0) return;
    segments.push(buffer.join("\n").replace(/<!--[\s\S]*?-->/g, ""));
    buffer = [];
  };

  const flushCode = () => {
    if (buffer.length === 0) return;
    segments.push(buffer.join("\n"));
    buffer = [];
  };

  for (const line of lines) {
    if (!activeFence) {
      const open = parseFenceOpen(line);
      if (open) {
        flushPlain();
        activeFence = open;
        buffer.push(line);
        continue;
      }
      buffer.push(line);
    } else {
      buffer.push(line);
      const closeRe = new RegExp(`^(?: {0,3})${activeFence.marker}{${activeFence.length},}\\s*$`);
      if (closeRe.test(line)) {
        flushCode();
        activeFence = null;
      }
    }
  }
  if (activeFence) flushCode();
  else flushPlain();

  return segments.join("\n");
}

export function renderMarkdownToSafeHtml(markdown, { root = "", relPath = "", isPathForbidden = defaultForbiddenCheck } = {}) {
  const cleaned = stripHtmlCommentsOutsideCode(markdown);
  return renderBlocks(cleaned, { root, relPath, isPathForbidden });
}

export function renderDocPageHtml({
  root = "",
  relPath = "",
  filmTitle = "",
  content = "",
  isLoopback = false,
  isMarkdown = false,
  isJson = false,
  embed = false,
  isPathForbidden = defaultForbiddenCheck,
} = {}) {
  const displayTitle = filmTitle || root;
  const fileName = path.posix.basename(String(relPath || "").replace(/\\/g, "/")) || relPath;
  const renderedHtml = isMarkdown
    ? renderMarkdownToSafeHtml(content, { root, relPath, isPathForbidden })
    : "";
  let jsonDisplayContent = content;
  if (isJson) {
    try {
      jsonDisplayContent = JSON.stringify(JSON.parse(content), null, 2);
    } catch {
      // 非严格 JSON 时回退为原样转义展示
      jsonDisplayContent = content;
    }
  }

  const viewToggleHtml = isMarkdown
    ? `
      <div class="wb-seg" role="tablist" aria-label="切换文稿视图">
        <button type="button" class="wb-seg-item" id="docModeRendered" role="tab" aria-selected="true">排版视图</button>
        <button type="button" class="wb-seg-item" id="docModeRaw" role="tab" aria-selected="false">原始源码</button>
      </div>
    `
    : "";

  const openLocalBtnHtml = isLoopback
    ? `<button type="button" class="wb-btn-primary wb-doc-open-btn" id="docOpenLocalBtn">用本机应用打开</button>`
    : "";

  const paperBodyHtml = isMarkdown
    ? `
      <article id="docRenderedView" class="wb-doc-article">${renderedHtml}</article>
      <pre id="docRawSource" class="wb-doc-raw wb-hidden">${escapeHtml(content)}</pre>
    `
    : isJson
      ? `<pre id="docRawSource" class="wb-doc-code"><code class="language-json">${escapeHtml(jsonDisplayContent)}</code></pre>`
      : `<pre id="docRawSource" class="wb-doc-raw">${escapeHtml(content)}</pre>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(fileName)} · ${escapeHtml(displayTitle)} · 制片台</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body class="wb-doc-body${embed ? " is-embed" : ""}" data-root="${escapeHtml(root)}" data-path="${escapeHtml(relPath)}" data-loopback="${isLoopback ? "1" : "0"}" data-is-md="${isMarkdown ? "1" : "0"}">
  <header class="wb-doc-toolbar">
    <div class="wb-doc-toolbar-title">
      <span class="wb-doc-brand">制片台</span>
      <span class="wb-doc-crumb">《${escapeHtml(displayTitle)}》 · ${escapeHtml(relPath)}</span>
    </div>
    <div class="wb-doc-toolbar-actions">
      ${viewToggleHtml}
      <button type="button" class="wb-btn-secondary" id="docCopyBtn">复制全文</button>
      ${openLocalBtnHtml}
    </div>
  </header>

  <main class="wb-doc-paper">
    ${paperBodyHtml}
  </main>

  <div class="wb-toast wb-hidden" id="docToast" role="status" aria-live="polite"></div>
  <script type="module" src="/views/doc-page.mjs"></script>
</body>
</html>`;
}
