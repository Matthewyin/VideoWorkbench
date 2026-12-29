// 中央变形暗房舞台与 4 大专业审片工具
import { landscapeSafe } from '../matrix.mjs';
import { collectionInfo, renderDelivery } from './lightbox.mjs';
import {
  escapeHtml,
  copyText,
  mediaUrlFor,
  docUrlFor,
  isDocPath,
  isMediaPath,
  formatTimecode,
  formatBytes,
  apiPullRemoteFrame,
  showToast,
  statusLabel,
  statusClass,
} from './api.mjs';

let activeResizeObserver = null;

// 将后端返回的 defaultLens 别名统一映射到审片器透镜 ID
export function normalizeLens(rawLens) {
  if (['youtube', 'wechatArticle', 'xhsTopic', 'xhsArchival', 'gateDoc'].includes(rawLens)) return rawLens;
  const s = String(rawLens || '').toLowerCase();
  if (s === 'frame' || s === 'ruler' || s === 'single') return 'single';
  if (s === 'compare' || s === 'seam') return 'seam';
  if (s === 'cover' || s === 'feed') return 'feed';
  if (s === 'wipe') return 'wipe';
  if (s === 'triple') return 'triple';
  if (s === 'tts' || s === 'audio') return 'tts';
  if (s === 'sandbox' || s === 'minitool') return 'sandbox';
  if (s === 'wechat' || s === 'sticker') return 'wechat';
  if (s === 'sheet' || s === 'doc') return 'sheet';
  return 'single';
}

// 从 profiles（兼容对象或数组）取出匹配画幅的独立 tokens
function findProfile(project, aspectOverride) {
  if (!aspectOverride || !project?.profiles) return null;
  if (Array.isArray(project.profiles)) {
    return project.profiles.find((p) => p?.id === aspectOverride || p?.profile === aspectOverride || p?.aspect === aspectOverride) || null;
  }
  return project.profiles[aspectOverride] || null;
}

// 将矩形裁剪在画布 [0, w] × [0, h] 内，杜绝 SVG 越界
function clampRect(rect, w, h) {
  const x = Math.max(0, Math.min(w, Number(rect.x) || 0));
  const y = Math.max(0, Math.min(h, Number(rect.y) || 0));
  const rw = Math.max(0, Math.min(w - x, Number(rect.w) || 0));
  const rh = Math.max(0, Math.min(h - y, Number(rect.h) || 0));
  return { x, y, w: rw, h: rh };
}

// 归一化五分区安全区坐标（完整支持后端 [y0,y1] / [x0,x1] / [x0,y0,x1,y1] 数组及对象格式，并防范横竖屏错配越界）
export function resolveSafeZones(project, isLandscape, aspectOverride) {
  const profileTokens = findProfile(project, aspectOverride);
  const tokens = profileTokens?.designTokens || project?.designTokens || {};
  const w = isLandscape
    ? (Number(profileTokens?.canvas?.width) > Number(profileTokens?.canvas?.height)
      ? Number(profileTokens.canvas.width)
      : (Number(project?.canvas?.width) > Number(project?.canvas?.height) ? Number(project.canvas.width) : 1920))
    : (Number(profileTokens?.canvas?.height) >= Number(profileTokens?.canvas?.width)
      ? (Number(profileTokens?.canvas?.width) || Number(project?.canvas?.width) || 1080)
      : 1080);
  const h = isLandscape
    ? (Number(profileTokens?.canvas?.width) > Number(profileTokens?.canvas?.height)
      ? Number(profileTokens.canvas.height)
      : (Number(project?.canvas?.width) > Number(project?.canvas?.height) ? Number(project.canvas.height) : 1080))
    : (Number(profileTokens?.canvas?.height) >= Number(profileTokens?.canvas?.width)
      ? (Number(profileTokens?.canvas?.height) || Number(project?.canvas?.height) || 1920)
      : 1920);

  const tokenW = Number(tokens?.canvas?.width || tokens?.canvas?.[0] || 0);
  const tokenH = Number(tokens?.canvas?.height || tokens?.canvas?.[1] || 0);
  const tokenOrientationMismatch = tokenW > 0 && tokenH > 0 && (tokenW > tokenH) !== isLandscape;
  const rawSafe = tokenOrientationMismatch ? {} : (tokens.safe || {});
  const subYMax = Array.isArray(rawSafe.subtitle) ? Math.max(...rawSafe.subtitle.map(Number)) : 0;
  const botYMax = Array.isArray(rawSafe.bottomClear) ? Math.max(...rawSafe.bottomClear.map(Number)) : 0;
  const subjYMax = Array.isArray(rawSafe.subject) && rawSafe.subject.length >= 4 ? Number(rawSafe.subject[3]) : 0;
  // 若任一安全区坐标越过当前画幅边界，则整套回退对应方向标准模板
  const safeOutOfBounds = (subYMax > h) || (botYMax > h) || (subjYMax > h);
  const safe = { ...(isLandscape ? landscapeSafe : {}), ...(safeOutOfBounds ? {} : rawSafe) };
  const subXBounds = !tokenOrientationMismatch && !safeOutOfBounds && Array.isArray(tokens?.subtitle?.xBounds)
    ? tokens.subtitle.xBounds
    : null;

  const normRect = (raw, fallback) => {
    if (Array.isArray(raw) && raw.length >= 4) {
      const [x0, y0, x1, y1] = raw.map(Number);
      if ([x0, y0, x1, y1].every(Number.isFinite)) return clampRect({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, w, h);
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const x = Number(raw.x ?? raw.left ?? raw.x0 ?? fallback.x);
      const y = Number(raw.y ?? raw.top ?? raw.y0 ?? fallback.y);
      const rw = Number(raw.width ?? raw.w ?? ((raw.x1 ?? raw.right) != null ? Number(raw.x1 ?? raw.right) - x : fallback.w));
      const rh = Number(raw.height ?? raw.h ?? ((raw.y1 ?? raw.bottom) != null ? Number(raw.y1 ?? raw.bottom) - y : fallback.h));
      if ([x, y, rw, rh].every(Number.isFinite)) return clampRect({ x, y, w: rw, h: rh }, w, h);
    }
    return clampRect(fallback, w, h);
  };

  const normYBand = (raw, fallback, x0 = 0, width = w) => {
    if (Array.isArray(raw) && raw.length === 2) {
      const [y0, y1] = raw.map(Number);
      if (Number.isFinite(y0) && Number.isFinite(y1)) return clampRect({ x: x0, y: y0, w: width, h: y1 - y0 }, w, h);
    }
    return normRect(raw, fallback);
  };

  const headerBand = normYBand(
    safe.header,
    isLandscape ? { x: 56, y: 40, w: w - 112, h: 56 } : { x: 42, y: 205, w: w - 84, h: 60 },
    isLandscape ? 56 : 42,
    isLandscape ? w - 112 : w - 84,
  );

  const leftTagFallback = isLandscape
    ? { x: 56, y: headerBand.y, w: 704, h: headerBand.h }
    : { x: 42, y: headerBand.y, w: 518, h: headerBand.h };
  const leftTag = Array.isArray(safe.leftTag) && safe.leftTag.length === 2
    ? clampRect({ x: Number(safe.leftTag[0]), y: headerBand.y, w: Number(safe.leftTag[1]) - Number(safe.leftTag[0]), h: headerBand.h }, w, h)
    : normRect(safe.leftTag, leftTagFallback);

  const margin = isLandscape ? (project.skill === 'cooking-process-video' ? 96 : 120) : 48;
  const subX0 = subXBounds ? Number(subXBounds[0]) : margin;
  const subX1 = subXBounds ? Number(subXBounds[1]) : w - margin;

  if (isLandscape) {
    return {
      width: w,
      height: h,
      topClear: normYBand(safe.topClear, { x: 0, y: 0, w, h: 36 }),
      header: headerBand,
      leftTag,
      watermark: normRect(safe.watermark, { x: 1420, y: 44, w: 444, h: 52 }),
      subject: normRect(safe.subject, { x: 64, y: 108, w: w - 128, h: 816 }),
      subtitle: normYBand(safe.subtitle, { x: subX0, y: 936, w: subX1 - subX0, h: 80 }, subX0, subX1 - subX0),
      bottomClear: normYBand(safe.bottomClear, { x: 0, y: 1024, w, h: 56 }),
      youtubeBadge: normRect(safe.youtubeBadge, {}),
    };
  }

  return {
    width: w,
    height: h,
    topClear: normYBand(safe.topClear, { x: 0, y: 0, w, h: 200 }),
    header: headerBand,
    leftTag,
    watermark: normRect(safe.watermark, { x: 645, y: 208, w: 395, h: 52 }),
    subject: normRect(safe.subject, { x: 36, y: 280, w: w - 72, h: 1130 }),
    subtitle: normYBand(safe.subtitle, { x: subX0, y: 1420, w: subX1 - subX0, h: 70 }, subX0, subX1 - subX0),
    bottomClear: normYBand(safe.bottomClear, { x: 0, y: 1500, w, h: h - 1500 }),
  };
}

function buildSweetRulerSvg(project, isLandscape, aspectOverride) {
  const z = resolveSafeZones(project, isLandscape, aspectOverride);
  const patId = `wb-hatch-${isLandscape ? 'land' : 'port'}`;
  const labelSize = isLandscape ? 38 : Math.round(z.width * 0.025);
  return `
    <svg class="wb-sweet-svg" viewBox="0 0 ${z.width} ${z.height}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <defs>
        <pattern id="${patId}" width="24" height="24" patternTransform="rotate(45 0 0)" patternUnits="userSpaceOnUse">
          <line x1="0" y1="0" x2="0" y2="24" stroke="#ef4444" stroke-opacity="0.45" stroke-width="6" />
        </pattern>
      </defs>
      <rect x="${z.topClear.x}" y="${z.topClear.y}" width="${z.topClear.w}" height="${z.topClear.h}" fill="url(#${patId})" />
      <line x1="0" y1="${z.topClear.y + z.topClear.h}" x2="${z.width}" y2="${z.topClear.y + z.topClear.h}" stroke="#ef4444" stroke-width="3" stroke-dasharray="14 8" />
      <text x="${z.topClear.x + 18}" y="${z.topClear.y + Math.min(z.topClear.h - 2, 52)}" fill="#fecaca" font-size="${labelSize}" font-weight="600">顶部避让 y:${z.topClear.y}..${z.topClear.y + z.topClear.h}</text>

      <rect x="${z.header.x}" y="${z.header.y}" width="${z.header.w}" height="${z.header.h}" fill="none" stroke="#38bdf8" stroke-width="2" stroke-dasharray="10 6" />
      <rect x="${z.leftTag.x}" y="${z.leftTag.y}" width="${z.leftTag.w}" height="${z.leftTag.h}" fill="rgba(56,189,248,0.10)" stroke="#38bdf8" stroke-width="2" />
      <rect x="${z.watermark.x}" y="${z.watermark.y}" width="${z.watermark.w}" height="${z.watermark.h}" fill="rgba(56,189,248,0.12)" stroke="#38bdf8" stroke-width="2" stroke-dasharray="6 4" />

      <rect x="${z.subject.x}" y="${z.subject.y}" width="${z.subject.w}" height="${z.subject.h}" fill="none" stroke="#22c55e" stroke-width="4" />
      <text x="${z.subject.x + z.subject.w - 14}" y="${z.subject.y + labelSize + 8}" text-anchor="end" fill="#bbf7d0" font-size="${labelSize}" font-weight="600">核心视觉区</text>

      <rect x="${z.subtitle.x}" y="${z.subtitle.y}" width="${z.subtitle.w}" height="${z.subtitle.h}" fill="rgba(245,158,11,0.12)" stroke="#f59e0b" stroke-width="3" />

      <rect x="${z.bottomClear.x}" y="${z.bottomClear.y}" width="${z.bottomClear.w}" height="${z.bottomClear.h}" fill="url(#${patId})" />
      <line x1="0" y1="${z.bottomClear.y}" x2="${z.width}" y2="${z.bottomClear.y}" stroke="#ef4444" stroke-width="3" stroke-dasharray="14 8" />
      <text x="${z.bottomClear.x + 18}" y="${z.bottomClear.y + labelSize + 6}" fill="#fecaca" font-size="${labelSize}" font-weight="600">底部避让 y:${z.bottomClear.y}..${z.bottomClear.y + z.bottomClear.h} · 上方黄框为字幕甜区 y:${z.subtitle.y}..${z.subtitle.y + z.subtitle.h}</text>
      ${z.youtubeBadge ? `<rect x="${z.youtubeBadge.x}" y="${z.youtubeBadge.y}" width="${z.youtubeBadge.w}" height="${z.youtubeBadge.h}" fill="url(#${patId})" stroke="#ef4444" stroke-width="4" />
        <text x="1830" y="1040" text-anchor="middle" fill="#fecaca" font-size="38">时长角标</text>` : ''}
    </svg>
  `;
}

function isVideoUrl(url) {
  return /\.(mp4|mov|webm|m4v)(\?|$)/i.test(url || '');
}

function isAudioUrl(url) {
  return /\.(wav|mp3|m4a|flac|ogg)(\?|$)/i.test(url || '');
}

function pickPrimaryMedia(project, activeStep, overrideMedia, aspect) {
  if (overrideMedia) {
    const url = mediaUrlFor(overrideMedia, project?.slug);
    return {
      url,
      label: overrideMedia.label || overrideMedia.name || overrideMedia.relPath || '当前检视素材',
      kind: isVideoUrl(url) ? 'video' : (isAudioUrl(url) ? 'audio' : 'image'),
      sha256: overrideMedia.sha256 || '',
      raw: overrideMedia,
    };
  }
  const pm = activeStep?.primaryMedia;
  if (pm) {
    const url = mediaUrlFor(pm, project?.slug);
    return {
      url,
      label: pm.label || pm.name || pm.relPath || activeStep.label,
      kind: pm.kind || (isVideoUrl(url) ? 'video' : (isAudioUrl(url) ? 'audio' : 'image')),
      sha256: pm.sha256 || '',
      raw: pm,
    };
  }
  const track = activeStep?.gateScope === 'archival-selection' ? 'archival' : 'main';
  const videos = (project?.cabinets?.videos || []).filter((v) =>
    (v.track || 'main') === track && (!v.aspect || v.aspect === aspect));
  if (videos.length > 0) {
    const v = videos.find((v) => v.role === 'master') || videos.find((v) => v.role === 'watermark') || videos[0];
    const url = mediaUrlFor(v, project?.slug);
    return { url, label: v.label || v.name || v.relPath || '视频预览', kind: 'video', sha256: v.sha256 || '', raw: v };
  }
  if (track === 'archival' || project?.cabinets?.videos?.length) return null;
  const covers = (project?.cabinets?.coversAndCopy?.covers || []).filter((item) => !item.aspect || item.aspect === aspect);
  if (covers.length > 0) {
    const c = covers[0];
    const url = mediaUrlFor(c, project?.slug);
    return { url, label: c.label || c.name || c.relPath || '封面图', kind: 'image', sha256: c.sha256 || '', raw: c };
  }
  return null;
}

function pickCompareList(project, activeStep) {
  const list = [];
  if (Array.isArray(activeStep?.compareMedia)) {
    for (const item of activeStep.compareMedia) {
      const url = mediaUrlFor(item, project?.slug);
      if (url) list.push({ url, label: item.label || item.name || item.relPath || '对照素材', raw: item });
    }
  }
  if (list.length === 0 && activeStep?.compareMedia && typeof activeStep.compareMedia === 'object' && !Array.isArray(activeStep.compareMedia)) {
    const cm = activeStep.compareMedia;
    for (const key of ['before', 'after', 'source', 'output', 'empty', 'prev', 'next']) {
      if (cm[key]) {
        const url = mediaUrlFor(cm[key], project?.slug);
        if (url) list.push({ url, label: cm[key].label || key, raw: cm[key] });
      }
    }
  }
  if (list.length < 2) {
    const archival = project?.cabinets?.archivalPhotos || [];
    for (const p of archival.slice(0, 3)) {
      const url = mediaUrlFor(p, project?.slug);
      if (url && !list.some((x) => x.url === url)) {
        list.push({ url, label: p.label || p.name || '馆藏图', raw: p });
      }
    }
  }
  return list;
}

function renderTtsComplianceView(project) {
  const tts = project?.ttsCompliance || { segments: [], violationCount: 0 };
  const segs = Array.isArray(tts.segments) ? tts.segments : [];
  const isCooking = project?.skill === 'cooking-process-video';

  if (segs.length === 0) {
    return `
      <div class="wb-sheet">
        <h2 class="wb-h2">配音与字幕合规核查</h2>
        <p class="wb-body-copy">当前项目尚未产出 tts/manifest.json 或字幕分段文件。完成配音锁轴后，这里会自动展示逐句音频播放器并高亮超 16 字、停留短于 0.9 秒或读速超 12.0 汉字/秒的条目。</p>
      </div>
    `;
  }

  const rows = segs.map((seg, idx) => {
    const charCount = Number(seg.charCount ?? String(seg.text || '').length);
    const dur = Number(seg.durationSec ?? 0);
    const hps = Number(seg.hanPerSec ?? (dur > 0 ? charCount / dur : 0));
    const violations = Array.isArray(seg.violations) ? [...seg.violations] : [];
    if (!isCooking && charCount > 16 && !violations.some((v) => v.includes('16'))) violations.push('>16字');
    if (dur > 0 && dur < 0.9 && !violations.some((v) => v.includes('0.9'))) violations.push('<0.9s');
    if (hps > 12.0 && !violations.some((v) => v.includes('12'))) violations.push('>12字/秒');
    const audioSrc = mediaUrlFor(seg.audioUrl || seg.audioPath, project?.slug);
    const bad = violations.length > 0;
    return `
      <tr class="${bad ? 'is-violation' : ''}">
        <td>${String(seg.index ?? idx + 1).padStart(2, '0')}</td>
        <td>
          <div>${escapeHtml(seg.text || '')}</div>
          ${audioSrc ? `<audio controls preload="none" src="${escapeHtml(audioSrc)}" style="width:100%;height:30px;margin-top:4px;"></audio>` : ''}
        </td>
        <td>${charCount}字</td>
        <td>${dur > 0 ? `${dur.toFixed(2)}s` : '未知'}</td>
        <td class="${hps > 12.0 ? 'wb-bad' : ''}">${hps > 0 ? `${hps.toFixed(1)}` : '无'}</td>
        <td class="${bad ? 'wb-bad' : 'wb-pass'}">${bad ? escapeHtml(violations.join(' / ')) : '合规'}</td>
      </tr>
    `;
  }).join('');

  return `
    <div class="wb-sheet">
      <h2 class="wb-h2">配音逐句试听与字幕读速核查</h2>
      <p class="wb-subtext" style="margin-bottom:10px;">
        共 ${segs.length} 条字幕 · 违规 ${Number(tts.violationCount || 0)} 条${isCooking ? ' · 双行食安连续轨核查要求跨镜 alpha=1.0 不断裂' : ''}
      </p>
      <table class="wb-table">
        <thead>
          <tr><th>句号</th><th>字幕与音频</th><th>字数</th><th>时长</th><th>字/秒</th><th>核验</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function renderCoverFeedView(project, uiState) {
  const cc = project?.cabinets?.coversAndCopy || {};
  const covers = Array.isArray(cc.covers) ? cc.covers : [];
  const rawCovers = Array.isArray(cc.rawCovers) ? cc.rawCovers : [];
  const titles = cc.titles || {};
  const youtube = uiState.feedMode === 'youtube';
  const duration = project.cabinets?.videos?.find((v) => v.track === 'main' && v.aspect === '16x9' && v.durationSec)?.durationSec;
  const badge = duration ? formatTimecode(duration).text.split('.')[0] : '0:00';
  const widthMode = uiState.feedWidth === 300 ? 300 : 240;

  if (covers.length === 0 && rawCovers.length === 0) {
    return `
      <div class="wb-sheet">
        <h2 class="wb-h2">多平台封面缩略模拟</h2>
        <p class="wb-body-copy">当前项目尚未生成封面图（cover / *-raw.png）。生成后将按 ${widthMode}px 真实手机双列宽度呈现可读性预览。</p>
      </div>
    `;
  }

  const allCards = [
    ...covers.map((item) => ({ item, tag: titles.cover || titles.xhs || titles.channels || item.label || item.name || '封面成图' })),
    ...rawCovers.map((item) => ({ item, tag: `无字底图 · ${item.label || item.name || ''}` })),
  ];

  const matching = allCards.filter(({ item }) => youtube ? item.aspect === '16x9' : item.aspect !== '16x9');
  const cardsHtml = (matching.length ? matching : allCards).map(({ item, tag }) => {
    const src = mediaUrlFor(item, project?.slug);
    return `
      <article class="wb-feed-card ${widthMode === 300 ? 'is-300' : ''}">
        <div class="wb-feed-image"><img src="${escapeHtml(src)}" alt="${escapeHtml(tag)}" loading="lazy">
          ${youtube ? `<span class="wb-youtube-time" title="时长遮挡模拟">${badge}</span>` : ''}</div>
        <div class="wb-feed-card-body">
          <div class="wb-feed-title">${escapeHtml(tag)}</div>
          <div class="wb-subtext">${widthMode}px 宽模拟 · ${escapeHtml(item.relPath || item.name || '')}</div>
        </div>
      </article>
    `;
  }).join('');

  return `
    <div class="wb-feed-controls">
      <div class="wb-seg" role="tablist" aria-label="封面展示平台">
        <button type="button" class="wb-seg-item" role="tab" aria-selected="${!youtube}" data-feed-mode="mobile">小红书 / 视频号 3:4</button>
        <button type="button" class="wb-seg-item" role="tab" aria-selected="${youtube}" data-feed-mode="youtube">YouTube 16:9</button>
      </div>
      ${!matching.length ? '<span class="wb-subtext">缺少对应画幅，按现有封面居中裁切模拟</span>' : ''}
      <div class="wb-seg" role="tablist" aria-label="手机双列模拟宽度">
        <button class="wb-seg-item" type="button" role="tab" aria-selected="${widthMode === 240}" data-feed-width="240">240px 信息流</button>
        <button class="wb-seg-item" type="button" role="tab" aria-selected="${widthMode === 300}" data-feed-width="300">300px 大卡流</button>
      </div>
      <span class="wb-subtext">三层标题核对：封面「${escapeHtml(titles.cover || '未定')}」· 视频号「${escapeHtml(titles.channels || '未定')}」· 小红书「${escapeHtml(titles.xhs || '未定')}」</span>
    </div>
    <div class="wb-feed-grid ${youtube ? 'wb-youtube' : ''}">${cardsHtml}</div>
  `;
}

function renderMinitoolSandboxView(project, uiState) {
  const mt = project?.cabinets?.minitool || {};
  const sandboxSrc = mt.sandboxUrl || '';
  const showCapsule = uiState.showCapsuleGuard !== false;

  const leftHtml = sandboxSrc
    ? `
      <div class="wb-phone-viewport">
        <iframe src="${escapeHtml(sandboxSrc)}" sandbox="allow-scripts" title="小红书小工具 390×844 受控沙盒"></iframe>
        ${showCapsule ? '<div class="wb-xhs-capsule-guard">宿主胶囊</div>' : ''}
      </div>
    `
    : `
      <div class="wb-phone-viewport">
        <div class="wb-media-placeholder">
          <div class="wb-h3">未检测到小工具离线产物</div>
          <p class="wb-subtext">目标路径：${escapeHtml(project?.paths?.minitool || `xhs-minitools/${project?.slug || ''}`)}</p>
        </div>
      </div>
    `;

  const qrHtml = mt.qrUrl
    ? `<img class="wb-qr-img" src="${escapeHtml(mt.qrUrl)}" alt="redapp-cli 真机预览二维码">`
    : `<p class="wb-subtext">尚未生成 redapp-cli 预览二维码。上传预览包后这里会显示扫码图。</p>`;

  return `
    <div class="wb-sandbox-layout">
      ${leftHtml}
      <div class="wb-sandbox-meta">
        <h2 class="wb-h2">390×844 竖屏受控沙盒</h2>
        ${collectionInfo(mt)}
        <table class="wb-table">
          <tbody>
            <tr><th>当前状态</th><td class="${statusClass(mt.status)}">${escapeHtml(statusLabel(mt.status || 'disabled'))}</td></tr>
            <tr><th>ZIP 体积</th><td>${mt.zipSizeBytes ? formatBytes(mt.zipSizeBytes) : '未打包'}</td></tr>
            <tr><th>静态审计</th><td class="${mt.auditPassed === true ? 'wb-pass' : (mt.auditPassed === false ? 'wb-bad' : '')}">${mt.auditPassed === true ? '0 错误通过' : (mt.auditPassed === false ? '存在阻断项' : '待审计')}</td></tr>
            <tr><th>App ID</th><td>${escapeHtml(mt.appId || '未绑定')}</td></tr>
          </tbody>
        </table>
        <div style="margin-top:12px;">
          <label class="wb-switch-label">
            <input type="checkbox" id="capsuleGuardToggle" ${showCapsule ? 'checked' : ''}>
            <span>叠加小红书右上宿主胶囊避让框</span>
          </label>
        </div>
        <div style="margin-top:14px;">
          <h3 class="wb-h3">真机扫码预览</h3>
          ${qrHtml}
        </div>
      </div>
    </div>
  `;
}

function renderWechatStickerView(project) {
  const ws = project?.cabinets?.wechatSticker || { lines: [], pureCopyText: '', images: [], draftStatus: '' };
  const images = Array.isArray(ws.images) ? ws.images : [];
  const copyStr = ws.pureCopyText || (Array.isArray(ws.lines) ? ws.lines.join('\n') : '');

  const thumbs = images.length > 0
    ? `<div class="wb-dual-frames" style="justify-content:flex-start;">
        ${images.map((img, i) => `
          <div class="wb-frame-col" style="width:140px;">
            <div class="wb-media-frame is-9x16" style="width:140px;">
              <img src="${escapeHtml(mediaUrlFor(img, project?.slug))}" alt="贴图 ${i + 1}" loading="lazy">
            </div>
            <div class="wb-frame-caption">${String(i + 1).padStart(2, '0')} · ${escapeHtml(img.label || img.name || '')}</div>
          </div>
        `).join('')}
      </div>`
    : `<p class="wb-subtext">尚未登记公众号贴图净图。</p>`;

  return `
    <div class="wb-sheet">
      <h2 class="wb-h2">公众号老照片贴图与纯享文案</h2>
      <p class="wb-subtext" style="margin-bottom:10px;">9:16 装裱 · newspic · ${escapeHtml(statusLabel(ws.enabled === false ? 'disabled' : ws.draftStatus))} · 共 ${images.length} 张图</p>
      ${thumbs}
      <div style="margin-top:14px;">
        <h3 class="wb-h3">纯享文案（序号｜画面内容｜拍摄时间）</h3>
        <pre class="wb-copy-block">${escapeHtml(copyStr || '暂无文案内容')}</pre>
        <div class="wb-btn-row">
          <button class="wb-btn-secondary" type="button" id="copyWechatStageBtn">一键复制贴图纯享文案</button>
        </div>
      </div>
    </div>
  `;
}

function renderSheetStepView(project, activeStep) {
  const details = activeStep?.details || '';
  const evidence = activeStep?.reviewEvidence || '';
  const gate = (project?.pendingGates || []).find((g) => g.scope === activeStep?.gateScope);

  let routesHtml = '';
  if (gate?.routeOptions?.length) {
    routesHtml = `
      <div style="margin-top:12px;">
        <h3 class="wb-h3">候选创作路线与首屏比较</h3>
        ${gate.routeOptions.map((opt, idx) => `
          <div class="wb-radio-option" style="cursor:default;">
            <strong>${escapeHtml(opt.title || opt.label || `路线 ${idx + 1}`)}</strong>
            <div class="wb-subtext">${escapeHtml(opt.description || opt.summary || '')}</div>
          </div>
        `).join('')}
      </div>
    `;
  }

  return `
    <div class="wb-sheet">
      <h2 class="wb-h2">${escapeHtml(activeStep?.label || '工序详情')}</h2>
      <p class="wb-body-copy">${escapeHtml(typeof details === 'string' ? details : (details?.summary || JSON.stringify(details)))}</p>
      ${evidence ? `<p class="wb-subtext">审查凭证：${escapeHtml(typeof evidence === 'string' ? evidence : JSON.stringify(evidence))}</p>` : ''}
      ${routesHtml}
      ${project?.decisions?.length ? `
        <div style="margin-top:16px;">
          <h3 class="wb-h3">已落盘决定记录（DECISIONS.md）</h3>
          <table class="wb-table">
            <thead><tr><th>日期</th><th>Scope</th><th>决定摘要</th><th>凭证</th></tr></thead>
            <tbody>
              ${project.decisions.slice(-6).reverse().map((d) => `
                <tr>
                  <td>${escapeHtml(d.date || '')}</td>
                  <td>${escapeHtml(d.scope || '')}</td>
                  <td>${escapeHtml(d.decision || d.text || '')}</td>
                  <td>${escapeHtml(d.evidence || d.ref || '')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      ` : ''}
    </div>
  `;
}

function inferArtifactAspect(relPath = '') {
  const p = String(relPath || '').trim();
  if (!p) return null;
  if (/(?:^|[/_-])(16x9|16-9|1920x1080|h|h-check|land|landscape)\.[a-z0-9]+$/i.test(p)) return '16x9';
  if (/(?:^|[/_-])(9x16|9-16|1080x1920|v|v-check|port|portrait)\.[a-z0-9]+$/i.test(p)) return '9x16';
  if (/(?:^|[/_-])(3x4|3-4)\.[a-z0-9]+$/i.test(p)) return '3x4';
  return null;
}

export function extractGateAttachments(project, activeGate) {
  const rawList = Array.isArray(activeGate?.artifacts) ? activeGate.artifacts : [];
  const gateMediaItems = [];
  const gateDocItems = [];
  for (const a of rawList) {
    const obj = typeof a === 'string'
      ? { root: project?.slug, relPath: a.replace(/\\/g, '/').trim(), label: a.trim(), url: '' }
      : (a && typeof a === 'object'
        ? {
            root: a.root || project?.slug,
            relPath: String(a.relPath || a.path || '').replace(/\\/g, '/').trim(),
            label: String(a.label || a.relPath || a.path || '').trim(),
            url: a.url || '',
            aspect: a.aspect || null,
          }
        : null);
    if (!obj || !obj.relPath || obj.relPath.startsWith('/') || obj.relPath.split('/').includes('..')) continue;
    const baseName = obj.relPath.split('/').pop() || obj.label || obj.relPath;
    if (isDocPath(obj.relPath)) {
      gateDocItems.push({ ...obj, shortLabel: baseName, docUrl: docUrlFor(obj.root, obj.relPath) });
    } else if (isMediaPath(obj.relPath)) {
      const url = obj.url || mediaUrlFor({ root: obj.root, relPath: obj.relPath }, project?.slug);
      if (!url) continue;
      const aspect = obj.aspect || inferArtifactAspect(obj.relPath);
      gateMediaItems.push({
        ...obj,
        aspect,
        raw: { ...obj, aspect },
        shortLabel: baseName,
        url,
        kind: isVideoUrl(url) ? 'video' : (isAudioUrl(url) ? 'audio' : 'image'),
        isReferenceAsset: true,
      });
    }
  }
  return { gateMediaItems, gateDocItems };
}

function clampZoom(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 1;
  return Math.max(0.5, Math.min(4.0, Math.round(n * 100) / 100));
}

function renderGateStripHtml({ gateMediaItems, gateDocItems, lens, activeMediaUrl, activeDocIdx }) {
  if (gateMediaItems.length === 0 && gateDocItems.length === 0) return '';
  const activeDoc = lens === 'gateDoc' ? gateDocItems[activeDocIdx] || null : null;
  const mediaBtns = gateMediaItems.map((it, idx) => {
    const active = lens === 'single' && activeMediaUrl === it.url;
    return `<button type="button" class="wb-strip-btn ${active ? 'is-active' : ''}" data-gate-media-idx="${idx}" title="${escapeHtml(it.relPath)}">${escapeHtml(it.shortLabel)}</button>`;
  }).join('');
  const docBtns = gateDocItems.map((it, idx) => {
    const active = lens === 'gateDoc' && activeDocIdx === idx;
    return `<button type="button" class="wb-strip-btn ${active ? 'is-active' : ''}" data-gate-doc-idx="${idx}" title="${escapeHtml(it.relPath)}">${escapeHtml(it.shortLabel)}</button>`;
  }).join('');
  const openLink = activeDoc
    ? `<a class="wb-inline-action wb-strip-open" href="${escapeHtml(activeDoc.docUrl)}" target="_blank" rel="noopener">新标签页打开</a>`
    : '';
  return `
    <div class="wb-gate-strip" aria-label="当前门禁附件快切">
      <span class="wb-strip-label">门禁附件</span>
      <div class="wb-strip-items">${mediaBtns}${docBtns}</div>
      ${openLink}
    </div>
  `;
}

export function renderInspector(container, project, activeStep, uiState, callbacks, activeGate = null) {
  if (activeResizeObserver) {
    activeResizeObserver.disconnect();
    activeResizeObserver = null;
  }

  if (!project) {
    container.innerHTML = `<div class="wb-stage-body"><p class="wb-subtext">请先在顶栏或片库中选择一部影片。</p></div>`;
    return;
  }

  const fps = Number(findProfile(project, uiState.aspect)?.canvas?.fps || project?.canvas?.fps) || (project?.skill === 'cooking-process-video' ? 24 : 30);
  const isLandscape = uiState.aspect === '16x9';
  const { gateMediaItems, gateDocItems } = extractGateAttachments(project, activeGate);
  const baseMedia = pickPrimaryMedia(project, activeStep, uiState.stageMediaOverride, uiState.aspect);
  const compareList = pickCompareList(project, activeStep);

  let media = baseMedia;
  let lens = normalizeLens(uiState.activeLens || activeStep?.defaultLens || 'single');
  const isGatedActiveStep = Boolean(activeGate && activeStep?.gateScope === activeGate.scope);

  // 当前工序有待拍板门禁附件（或尚无成片视频）且用户未手动切透镜时，优先聚焦本门禁待审附件
  if (!uiState.userPickedLens && !uiState.stageMediaOverride && (isGatedActiveStep || !baseMedia)) {
    if (gateMediaItems.length > 0) {
      const idx = Math.max(0, Math.min(gateMediaItems.length - 1, Number(uiState.gateMediaIdx) || 0));
      media = gateMediaItems[idx];
      lens = 'single';
    } else if (!baseMedia && gateDocItems.length > 0) {
      lens = 'gateDoc';
    } else if (!baseMedia && project?.ttsCompliance?.segments?.length > 0) {
      lens = 'tts';
    } else if (!baseMedia && project?.cabinets?.archivalPhotos?.length > 0) {
      const p = project.cabinets.archivalPhotos[0];
      const url = mediaUrlFor(p, project?.slug);
      if (url) {
        media = {
          url,
          label: p.label || p.name || p.relPath || '馆藏老照片',
          kind: isVideoUrl(url) ? 'video' : (isAudioUrl(url) ? 'audio' : 'image'),
          sha256: p.sha256 || '',
          raw: p,
          isReferenceAsset: true,
        };
        lens = 'single';
      }
    }
  }

  const mediaAspect = media?.raw?.aspect || media?.aspect || uiState.aspect;
  const mediaIsLandscape = mediaAspect === '16x9' ? true : (mediaAspect === '9x16' ? false : isLandscape);

  const activeDocIdx = Math.max(0, Math.min(Math.max(0, gateDocItems.length - 1), Number(uiState.gateDocIdx) || 0));

  // 用户未手动拨动标尺开关时，仅视频媒体默认开启五分区红线标尺
  const seamHasVideo = lens === 'seam' && compareList.some((x) => isVideoUrl(x.url));
  const isVideoMedia = media?.kind === 'video' || seamHasVideo;
  const showRuler = uiState.rulerUserToggled ? uiState.showRuler !== false : isVideoMedia;

  const lensItems = [
    { id: 'single', label: isLandscape ? '16:9 单画幅' : '9:16 单画幅' },
    { id: 'seam', label: '接缝双帧对比' },
    { id: 'wipe', label: '卷帘前后对比' },
    ...(project.skill === 'cooking-process-video' ? [{ id: 'triple', label: '三图整廓' }] : []),
    { id: 'feed', label: '封面缩略模拟' },
    { id: 'tts', label: '配音字幕核查' },
    { id: 'sandbox', label: '小工具沙盒' },
    ...(gateDocItems.length > 0 ? [{ id: 'gateDoc', label: '门禁文稿' }] : []),
    ...(project.skill === 'scenic-history-video' ? [{ id: 'wechat', label: '公众号贴图' }] : []),
    ...(activeStep?.defaultLens === 'sheet' ? [{ id: 'sheet', label: '阶段文稿' }] : []),
  ];

  const isCanvasMode = lens === 'single' && (media?.kind === 'video' || media?.kind === 'image');
  const isDocStageMode = lens === 'gateDoc';
  const showRulerToggle = (lens === 'single' && media?.raw?.aspect !== '3x4') || lens === 'seam';
  const showScrubber = lens === 'single' && media?.kind === 'video';
  const showGateStrip = (lens === 'single' || lens === 'gateDoc') && (gateMediaItems.length > 0 || gateDocItems.length > 0);
  const mediaKey = isCanvasMode ? `${project.slug}|${activeStep?.id || ''}|${media.url}` : '';

  // 仅当媒体身份变化时复位画布变换；SSE 刷新同一画面时完整保留缩放与平移
  if (isCanvasMode && uiState.canvasMediaKey !== mediaKey) {
    uiState.canvasZoom = 1;
    uiState.canvasPanX = 0;
    uiState.canvasPanY = 0;
    uiState.canvasMediaKey = mediaKey;
  }
  const currentZoom = clampZoom(uiState.canvasZoom ?? 1);
  const currentPanX = currentZoom <= 1 ? 0 : (Number(uiState.canvasPanX) || 0);
  const currentPanY = currentZoom <= 1 ? 0 : (Number(uiState.canvasPanY) || 0);

  let bodyHtml = '';
  if (lens === 'gateDoc') {
    const doc = gateDocItems[activeDocIdx] || null;
    const embedDocUrl = doc ? `${doc.docUrl}${doc.docUrl.includes('?') ? '&' : '?'}embed=1` : '';
    bodyHtml = doc
      ? `<iframe class="wb-stage-doc-frame" src="${escapeHtml(embedDocUrl)}" title="门禁文稿 · ${escapeHtml(doc.shortLabel)}"></iframe>`
      : `<div class="wb-media-placeholder"><div class="wb-h3">当前门禁暂无可内嵌文稿</div><p class="wb-subtext">可切换其他审片透镜或打开五轨材料灯箱。</p></div>`;
  } else if (['youtube', 'wechatArticle', 'xhsTopic', 'xhsArchival'].includes(lens)) {
    bodyHtml = `<div class="wb-sheet">${renderDelivery(project.cabinets, lens)}</div>`;
  } else if (lens === 'tts') {
    bodyHtml = renderTtsComplianceView(project);
  } else if (lens === 'feed') {
    bodyHtml = renderCoverFeedView(project, uiState);
  } else if (lens === 'sandbox') {
    bodyHtml = renderMinitoolSandboxView(project, uiState);
  } else if (lens === 'wechat') {
    bodyHtml = renderWechatStickerView(project);
  } else if (lens === 'sheet') {
    bodyHtml = renderSheetStepView(project, activeStep);
  } else if (lens === 'seam') {
    const left = compareList[0] || (media ? { url: media.url, label: `F-1 · ${media.label}` } : null);
    const right = compareList[1] || (media ? { url: media.url, label: `F · ${media.label}` } : null);
    const renderHalf = (item, cap) => `
      <div class="wb-frame-col">
        <div class="wb-media-frame is-compare-half ${isLandscape ? 'is-land' : ''}">
          ${item ? (isVideoUrl(item.url)
            ? `<video src="${escapeHtml(item.url)}" controls preload="metadata" muted></video>`
            : `<img src="${escapeHtml(item.url)}" alt="${escapeHtml(cap)}">`)
            : `<div class="wb-media-placeholder"><span class="wb-subtext">暂无对比帧</span></div>`}
          ${showRuler ? buildSweetRulerSvg(project, isLandscape, uiState.aspect) : ''}
        </div>
        <div class="wb-frame-caption">${escapeHtml(cap)}</div>
      </div>
    `;
    bodyHtml = `
      <div class="wb-dual-frames">
        ${renderHalf(left, left?.label || '前段末帧 F-1')}
        ${renderHalf(right, right?.label || '后段首帧 F')}
      </div>
    `;
  } else if (lens === 'wipe') {
    const imgA = compareList.find((x) => !isVideoUrl(x.url)) || (media?.kind === 'image' ? { url: media.url, label: media.label } : null);
    const imgB = compareList.filter((x) => !isVideoUrl(x.url))[1] || imgA;
    if (imgA && imgB) {
      const pct = Number(uiState.wipePct ?? 50);
      bodyHtml = `
        <div class="wb-frame-col">
          <div class="wb-wipe-wrap ${isLandscape ? 'is-land' : ''}" id="wipeBox">
            <img src="${escapeHtml(imgB.url)}" alt="对比右图 ${escapeHtml(imgB.label)}">
            <div class="wb-wipe-top" id="wipeTop" style="clip-path:inset(0 ${100 - pct}% 0 0);">
              <img src="${escapeHtml(imgA.url)}" alt="对比左图 ${escapeHtml(imgA.label)}">
            </div>
            <div class="wb-wipe-handle" id="wipeHandle" style="left:${pct}%;"></div>
          </div>
          <input type="range" min="0" max="100" value="${pct}" class="wb-wipe-slider" id="wipeSlider" aria-label="拖动卷帘对比原图与样张" style="margin-top:10px;">
          <div class="wb-frame-caption">左：${escapeHtml(imgA.label)} / 右：${escapeHtml(imgB.label)}</div>
        </div>
      `;
    } else {
      bodyHtml = `<div class="wb-media-placeholder"><div class="wb-h3">暂无可卷帘对比的两张静态图</div><p class="wb-subtext">在材料灯箱点击考据图或样张后可对比检视。</p></div>`;
    }
  } else if (lens === 'triple') {
    const labels = ['源帧', '成品', '同机位空景'];
    bodyHtml = `
      <div class="wb-triple-frames">
        ${labels.map((lb, idx) => {
          const item = compareList[idx] || null;
          return `
            <div class="wb-frame-col">
              <div class="wb-media-frame is-compare-half ${isLandscape ? 'is-land' : ''}" style="width:100%;">
                ${item ? `<img src="${escapeHtml(item.url)}" alt="${lb}" loading="lazy">` : `<div class="wb-media-placeholder"><span class="wb-subtext">缺少${lb}</span></div>`}
              </div>
              <div class="wb-frame-caption">${lb}${item ? ` · ${escapeHtml(item.label)}` : ''}</div>
            </div>
          `;
        }).join('')}
      </div>
    `;
  } else if (isCanvasMode) {
    // 自适应撑满视口 + 缩放平移画布（SVG 标尺按当前媒体真实画幅 1:1 严格同步变换）
    const frameClass = mediaAspect === '3x4'
      ? 'is-3x4'
      : (media.isReferenceAsset && media.kind === 'image' && !showRuler)
        ? 'is-natural'
        : (mediaIsLandscape ? 'is-16x9' : 'is-9x16');
    const inner = media.kind === 'video'
      ? `<video id="stageVideo" src="${escapeHtml(media.url)}" ${showRuler ? '' : 'controls'} preload="metadata" playsinline></video>`
      : `<img id="stageImage" src="${escapeHtml(media.url)}" alt="${escapeHtml(media.label)}" draggable="false">`;
    bodyHtml = `
      <div class="wb-canvas-viewport ${currentZoom > 1 ? 'is-zoomed' : ''}" id="canvasViewport">
        <div class="wb-canvas-mover" id="canvasMover" style="transform:translate3d(${currentPanX}px, ${currentPanY}px, 0) scale(${currentZoom});">
          <div class="wb-media-frame ${frameClass}" id="canvasMediaFrame">
            ${inner}
            ${showRuler && frameClass !== 'is-3x4' ? buildSweetRulerSvg(project, mediaIsLandscape, mediaAspect) : ''}
          </div>
        </div>
      </div>
      <div class="wb-canvas-toolbar">
        <div class="wb-zoom-group" role="group" aria-label="画布缩放控制">
          <button type="button" class="wb-btn-secondary wb-zoom-btn" id="zoomOutBtn" title="缩小 25%">−</button>
          <button type="button" class="wb-btn-secondary wb-zoom-btn" id="zoomFitBtn" title="适应视口并复位">适应</button>
          <button type="button" class="wb-btn-secondary wb-zoom-btn" data-zoom-preset="1.5">150%</button>
          <button type="button" class="wb-btn-secondary wb-zoom-btn" data-zoom-preset="2">200%</button>
          <button type="button" class="wb-btn-secondary wb-zoom-btn" data-zoom-preset="3">300%</button>
          <button type="button" class="wb-btn-secondary wb-zoom-btn" id="zoomInBtn" title="放大 25%">+</button>
          <span class="wb-zoom-readout" id="zoomPctLabel">${Math.round(currentZoom * 100)}%</span>
        </div>
        <div class="wb-canvas-meta">
          <span class="wb-subtext wb-canvas-label" title="${escapeHtml(media.label)}">${escapeHtml(media.label)}</span>
          ${uiState.stageMediaOverride ? '<button type="button" class="wb-inline-action" id="clearMediaOverrideBtn">恢复阶段默认</button>' : ''}
        </div>
      </div>
    `;
  } else {
    // 音频或无媒体占位
    if (media?.kind === 'audio') {
      bodyHtml = `
        <div class="wb-frame-col">
          <div class="wb-media-frame ${isLandscape ? 'is-16x9' : 'is-9x16'}">
            <div class="wb-media-placeholder">
              <div class="wb-h3">${escapeHtml(media.label)}</div>
              <audio controls src="${escapeHtml(media.url)}" style="width:90%;margin-top:8px;"></audio>
            </div>
          </div>
          <div class="wb-frame-caption">
            ${escapeHtml(media.label)}
            ${uiState.stageMediaOverride ? ' · <button type="button" class="wb-inline-action" id="clearMediaOverrideBtn">恢复阶段默认</button>' : ''}
          </div>
        </div>
      `;
    } else {
      bodyHtml = `
        <div class="wb-media-placeholder">
          <div class="wb-h3">当前阶段暂无本机媒体</div>
          <p class="wb-subtext">可从五轨材料灯箱挑选文件送入舞台，或按需从远端算力节点单抽指定帧。</p>
        </div>
      `;
    }
  }

  const gateStripHtml = showGateStrip
    ? renderGateStripHtml({ gateMediaItems, gateDocItems, lens, activeMediaUrl: media?.url || '', activeDocIdx })
    : '';

  const stageBodyClass = isCanvasMode
    ? 'wb-stage-body is-canvas-stage'
    : (isDocStageMode ? 'wb-stage-body is-doc-stage' : 'wb-stage-body');

  const remotePullHtml = `
    <div class="wb-pull-row">
      <input type="text" class="wb-input" id="pullFramePathInput" placeholder="远端单帧路径（如 render/frame_0512.png）">
      <button type="button" class="wb-btn-secondary" id="pullFrameBtn">按需单抽帧</button>
    </div>
  `;

  container.innerHTML = `
    <div class="wb-stage-top">
      <div class="wb-seg" role="tablist" aria-label="专业审片检视器切换">
        ${lensItems.map((it) => `
          <button type="button" class="wb-seg-item" role="tab" aria-selected="${lens === it.id}" data-lens="${it.id}">${escapeHtml(it.label)}</button>
        `).join('')}
      </div>
      <div class="wb-stage-tools">
        ${showRulerToggle ? `
          <label class="wb-switch-label">
            <input type="checkbox" id="rulerToggle" ${showRuler ? 'checked' : ''}>
            <span>五分区黄金甜区标尺</span>
          </label>
        ` : ''}
        <button type="button" class="wb-btn-secondary" id="focusCanvasBtn">${uiState.focusCanvas ? '展开侧栏 (F)' : '专注画布 (F)'}</button>
      </div>
    </div>

    ${gateStripHtml}

    <div class="${stageBodyClass}">
      ${bodyHtml}
    </div>

    <div class="wb-scrubber">
      ${showScrubber ? `
        ${showRuler ? '<button type="button" class="wb-btn-secondary" id="stagePlay">播放</button>' : ''}
        <button type="button" class="wb-btn-secondary" id="stepPrevBtn" title="快捷键 ←">上一帧</button>
        <button type="button" class="wb-btn-secondary" id="stepNextBtn" title="快捷键 →">下一帧</button>
        <input type="range" class="wb-range" id="videoScrubber" min="0" max="1000" value="0" aria-label="逐帧时间轴">
        <span class="wb-subtext" id="frameCounter">F0 · 00:00.00 (${fps} fps)</span>
      ` : `<span class="wb-subtext">${isDocStageMode ? '门禁文稿内嵌阅读' : `当前画布 ${mediaAspect === '3x4' ? '3:4' : mediaIsLandscape ? '1920×1080' : '1080×1920'} · ${fps} fps`}</span>`}
      ${remotePullHtml}
    </div>
  `;

  // 绑定透镜切换
  container.querySelectorAll('[data-lens]').forEach((btn) => {
    btn.addEventListener('click', () => callbacks.onLensChange(btn.dataset.lens));
  });

  // 绑定专注画布宽屏开关
  container.querySelector('#focusCanvasBtn')?.addEventListener('click', () => {
    callbacks.onToggleFocusCanvas?.();
  });

  // 绑定门禁附件快切条
  container.querySelectorAll('[data-gate-media-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.gateMediaIdx);
      const item = gateMediaItems[idx];
      if (!item) return;
      if (baseMedia && !isGatedActiveStep) {
        callbacks.onPreviewMedia({ ...item, isReferenceAsset: true });
      } else {
        callbacks.onSelectGateMedia?.(idx);
      }
    });
  });
  container.querySelectorAll('[data-gate-doc-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      callbacks.onSelectGateDoc?.(Number(btn.dataset.gateDocIdx));
    });
  });

  // 绑定单画幅自适应撑满视口、无级缩放（50%–400%）与抓手拖拽平移
  if (isCanvasMode) {
    const viewport = container.querySelector('#canvasViewport');
    const mover = container.querySelector('#canvasMover');
    const frame = container.querySelector('#canvasMediaFrame');
    const zoomLabel = container.querySelector('#zoomPctLabel');
    const stageImg = container.querySelector('#stageImage');

    if (viewport && mover && frame) {
      let zoom = currentZoom;
      let panX = currentPanX;
      let panY = currentPanY;

      const fitCanvasFrame = () => {
        const vw = viewport.clientWidth;
        const vh = viewport.clientHeight;
        if (vw < 40 || vh < 40) return;
        const availW = Math.max(120, vw - 24);
        const availH = Math.max(120, vh - 24);
        let ratio = mediaIsLandscape ? (16 / 9) : (9 / 16);
        if (mediaAspect === '3x4') {
          ratio = 3 / 4;
        } else if (media.isReferenceAsset && media.kind === 'image' && !showRuler && stageImg?.naturalWidth > 0 && stageImg?.naturalHeight > 0) {
          ratio = stageImg.naturalWidth / stageImg.naturalHeight;
        }
        let fitW = availW;
        let fitH = fitW / ratio;
        if (fitH > availH) {
          fitH = availH;
          fitW = fitH * ratio;
        }
        frame.style.width = `${Math.round(fitW)}px`;
        frame.style.height = `${Math.round(fitH)}px`;
        frame.style.aspectRatio = String(ratio);
      };

      const applyTransform = (nextZoom, nextPanX, nextPanY) => {
        zoom = clampZoom(nextZoom);
        if (zoom <= 1) {
          panX = 0;
          panY = 0;
        } else {
          panX = Math.round(nextPanX * 10) / 10;
          panY = Math.round(nextPanY * 10) / 10;
        }
        mover.style.transform = `translate3d(${panX}px, ${panY}px, 0) scale(${zoom})`;
        if (zoomLabel) zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
        viewport.classList.toggle('is-zoomed', zoom > 1);
        callbacks.onCanvasTransformChange?.({ zoom, panX, panY, mediaKey });
      };

      const isVideoControlsHit = (e) => {
        if (e.target?.tagName !== 'VIDEO' || !e.target.hasAttribute('controls')) return false;
        const rect = e.target.getBoundingClientRect();
        return e.clientY >= rect.bottom - 48;
      };

      fitCanvasFrame();
      applyTransform(zoom, panX, panY);

      if (stageImg && media.isReferenceAsset && !showRuler) {
        if (!stageImg.complete) {
          stageImg.addEventListener('load', fitCanvasFrame, { once: true });
        }
      }

      if (typeof ResizeObserver === 'function') {
        activeResizeObserver = new ResizeObserver(fitCanvasFrame);
        activeResizeObserver.observe(viewport);
      }

      container.querySelector('#zoomOutBtn')?.addEventListener('click', () => applyTransform(zoom - 0.25, panX, panY));
      container.querySelector('#zoomInBtn')?.addEventListener('click', () => applyTransform(zoom + 0.25, panX, panY));
      container.querySelector('#zoomFitBtn')?.addEventListener('click', () => applyTransform(1, 0, 0));
      container.querySelectorAll('[data-zoom-preset]').forEach((btn) => {
        btn.addEventListener('click', () => applyTransform(Number(btn.dataset.zoomPreset), panX, panY));
      });

      viewport.addEventListener('wheel', (e) => {
        e.preventDefault();
        const prevZoom = zoom;
        const sensitivity = e.ctrlKey ? 0.01 : 0.0025;
        const clampedDelta = Math.max(-240, Math.min(240, e.deltaY));
        const nextZoom = clampZoom(prevZoom * Math.exp(-clampedDelta * sensitivity));
        if (nextZoom === prevZoom) return;
        if (nextZoom <= 1) {
          applyTransform(nextZoom, 0, 0);
          return;
        }
        const rect = viewport.getBoundingClientRect();
        const cx = e.clientX - (rect.left + rect.width / 2);
        const cy = e.clientY - (rect.top + rect.height / 2);
        const scaleRatio = nextZoom / prevZoom;
        applyTransform(nextZoom, cx - (cx - panX) * scaleRatio, cy - (cy - panY) * scaleRatio);
      }, { passive: false });

      let dragging = false;
      let startX = 0;
      let startY = 0;
      let startPanX = 0;
      let startPanY = 0;

      viewport.addEventListener('pointerdown', (e) => {
        if (zoom <= 1 || e.button !== 0 || isVideoControlsHit(e)) return;
        dragging = true;
        startX = e.clientX;
        startY = e.clientY;
        startPanX = panX;
        startPanY = panY;
        viewport.classList.add('is-dragging');
        try { viewport.setPointerCapture(e.pointerId); } catch { /* 忽略合成事件异常 */ }
      });

      viewport.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        applyTransform(zoom, startPanX + (e.clientX - startX), startPanY + (e.clientY - startY));
      });

      const stopDrag = (e) => {
        if (!dragging) return;
        dragging = false;
        viewport.classList.remove('is-dragging');
        try { viewport.releasePointerCapture(e.pointerId); } catch { /* 忽略释放异常 */ }
      };
      viewport.addEventListener('pointerup', stopDrag);
      viewport.addEventListener('pointercancel', stopDrag);

      viewport.addEventListener('dblclick', (e) => {
        if (isVideoControlsHit(e)) return;
        applyTransform(1, 0, 0);
      });
    }
  }

  // 绑定甜区标尺开关
  const rulerToggle = container.querySelector('#rulerToggle');
  if (rulerToggle) {
    rulerToggle.addEventListener('change', (e) => callbacks.onRulerToggle(e.target.checked));
  }

  // 绑定胶囊避让框开关
  const capsuleToggle = container.querySelector('#capsuleGuardToggle');
  if (capsuleToggle) {
    capsuleToggle.addEventListener('change', (e) => callbacks.onCapsuleToggle(e.target.checked));
  }

  container.querySelectorAll('[data-feed-mode]').forEach((btn) => {
    btn.addEventListener('click', () => callbacks.onFeedModeChange(btn.dataset.feedMode));
  });
  container.querySelectorAll('[data-preview-cab]').forEach((btn) => {
    btn.addEventListener('click', () => callbacks.onPreviewMedia(project.cabinets[btn.dataset.previewCab].images[btn.dataset.previewIdx]));
  });

  // 绑定封面模拟宽度切换
  container.querySelectorAll('[data-feed-width]').forEach((btn) => {
    btn.addEventListener('click', () => callbacks.onFeedWidthChange(Number(btn.dataset.feedWidth)));
  });

  // 绑定卷帘滑块
  const wipeSlider = container.querySelector('#wipeSlider');
  if (wipeSlider) {
    wipeSlider.addEventListener('input', (e) => {
      const val = Number(e.target.value);
      const top = container.querySelector('#wipeTop');
      const handle = container.querySelector('#wipeHandle');
      if (top) top.style.clipPath = `inset(0 ${100 - val}% 0 0)`;
      if (handle) handle.style.left = `${val}%`;
      callbacks.onWipeChange(val);
    });
  }

  // 绑定复制公众号文案按钮
  const copyWechatBtn = container.querySelector('#copyWechatStageBtn');
  if (copyWechatBtn) {
    copyWechatBtn.addEventListener('click', () => {
      const ws = project?.cabinets?.wechatSticker || {};
      const txt = ws.pureCopyText || (ws.lines || []).join('\n');
      copyText(txt, '公众号贴图纯享文案');
    });
  }

  // 清除材料灯箱临时覆盖
  const clearBtn = container.querySelector('#clearMediaOverrideBtn');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => callbacks.onClearMediaOverride());
  }

  // 绑定逐帧步进与时间轴同步
  const video = container.querySelector('#stageVideo');
  const scrubber = container.querySelector('#videoScrubber');
  const counter = container.querySelector('#frameCounter');
  if (video && scrubber && counter) {
    const play = container.querySelector('#stagePlay');
    if (play) {
      play.addEventListener('click', () => video.paused ? video.play().catch(() => showToast('无法播放当前视频', 'error')) : video.pause());
      video.addEventListener('play', () => { play.textContent = '暂停'; });
      video.addEventListener('pause', () => { play.textContent = '播放'; });
    }
    const syncCounter = () => {
      const tc = formatTimecode(video.currentTime, fps);
      const totalTc = Number.isFinite(video.duration) ? formatTimecode(video.duration, fps) : null;
      counter.textContent = `F${tc.frame}${totalTc ? ` / ${totalTc.frame}` : ''} · ${tc.text} (${fps} fps)`;
      if (Number.isFinite(video.duration) && video.duration > 0) {
        scrubber.value = String(Math.round((video.currentTime / video.duration) * 1000));
      }
    };
    video.addEventListener('timeupdate', syncCounter);
    video.addEventListener('loadedmetadata', () => {
      syncCounter();
      if (media.raw?.track === 'archival' && video.duration > 60) {
        showToast('老照片短片超过 60 秒', 'error');
      }
    });
    video.addEventListener('seeked', syncCounter);
    scrubber.addEventListener('input', () => {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = (Number(scrubber.value) / 1000) * video.duration;
      }
    });
    container.querySelector('#stepPrevBtn')?.addEventListener('click', () => stepVideoByFrame(-1, fps));
    container.querySelector('#stepNextBtn')?.addEventListener('click', () => stepVideoByFrame(1, fps));
  }

  // 绑定按需单抽远端指定帧
  const pullBtn = container.querySelector('#pullFrameBtn');
  if (pullBtn) {
    pullBtn.addEventListener('click', async () => {
      const input = container.querySelector('#pullFramePathInput');
      const rel = input?.value?.trim();
      if (!rel) {
        showToast('请先输入远端单帧相对路径（.png / .jpg / preview.mp4）', 'error');
        return;
      }
      pullBtn.disabled = true;
      pullBtn.textContent = '抽帧中...';
      try {
        const res = await apiPullRemoteFrame(project.slug, rel);
        showToast('已从远端拉取单帧并载入舞台', 'ok');
        callbacks.onRemoteFramePulled(res.mediaUrl, rel);
      } catch (err) {
        showToast(`抽帧失败：${err.message}`, 'error');
      } finally {
        pullBtn.disabled = false;
        pullBtn.textContent = '按需单抽帧';
      }
    });
  }
}

export function stepVideoByFrame(deltaFrames, fps = 30) {
  const video = document.getElementById('stageVideo');
  if (!video) return false;
  video.pause();
  const next = Math.max(0, (video.currentTime || 0) + deltaFrames / (fps || 30));
  if (Number.isFinite(video.duration)) {
    video.currentTime = Math.min(video.duration, next);
  } else {
    video.currentTime = next;
  }
  return true;
}
