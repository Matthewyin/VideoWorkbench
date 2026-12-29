// 附件上传、剪贴板粘贴、图片归一化与一键附带当前画布帧
import { apiUploadAttachments, escapeHtml, formatBytes, formatTimecode, showToast } from './api.mjs';
import { resolveSafeZones } from './inspector.mjs';

const ALLOWED_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic', '.heif',
  '.md', '.txt', '.pdf', '.json', '.csv', '.srt', '.vtt',
]);
const HEIC_EXTS = new Set(['.heic', '.heif']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic', '.heif']);
const MAX_CLIENT_EDGE = 2560;
const MAX_UPLOAD_BATCH = 6;
const MAX_ATTACHMENTS_PER_COMPOSER = 8;
const MAX_RAW_FILE_BYTES = 20 * 1024 * 1024;
const CIRCLED_NUMS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'];

// 按 `${slug}:${composerId}` 持久化待发附件，防止 SSE 刷新冲刷未发送的抓帧或传图
const attachmentStore = new Map();
const uploadingKeys = new Set();

function storeKey(slug, composerId) {
  return `${slug || ''}:${composerId || 'gate'}`;
}

export function getDraftAttachments(slug, composerId) {
  return attachmentStore.get(storeKey(slug, composerId)) || [];
}

export function addDraftAttachments(slug, composerId, newItems = []) {
  const k = storeKey(slug, composerId);
  const cur = attachmentStore.get(k) || [];
  const next = cur.concat(newItems).slice(0, MAX_ATTACHMENTS_PER_COMPOSER);
  attachmentStore.set(k, next);
  return next;
}

export function removeDraftAttachment(slug, composerId, relPath) {
  const k = storeKey(slug, composerId);
  const cur = attachmentStore.get(k) || [];
  const next = cur.filter((it) => it.relPath !== relPath);
  if (next.length > 0) attachmentStore.set(k, next);
  else attachmentStore.delete(k);
  return next;
}

export function clearDraftAttachments(slug, composerId) {
  attachmentStore.delete(storeKey(slug, composerId));
}

export function toAttachmentPayload(items = []) {
  return items.map((it) => ({
    relPath: it.relPath,
    originalName: it.originalName || it.fileName,
    kind: it.kind || 'upload',
    ...(it.frameMeta ? { frameMeta: it.frameMeta } : {}),
  }));
}

function getFileExt(name = '') {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot).toLowerCase() : '';
}

function replaceExt(name = '', newExt = '.jpg') {
  const base = String(name || 'image').split(/[\\/]/).pop() || 'image';
  const dot = base.lastIndexOf('.');
  return `${dot > 0 ? base.slice(0, dot) : base}${newExt}`;
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function inferImageExtFromMime(mime = '') {
  const m = String(mime || '').toLowerCase();
  if (m === 'image/jpeg' || m === 'image/jpg') return '.jpg';
  if (m === 'image/webp') return '.webp';
  if (m === 'image/gif') return '.gif';
  if (m === 'image/heic') return '.heic';
  if (m === 'image/heif') return '.heif';
  return '.png';
}

function decodeImageElement(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => {} });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('decode_failed'));
    };
    img.src = url;
  });
}

async function decodeImageForNormalize(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file);
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close?.() };
    } catch {
      // 回退 <img> 解码
    }
  }
  return decodeImageElement(file);
}

function normalizeFileName(file, idx) {
  if (file.name && getFileExt(file.name)) return file.name;
  const ext = inferImageExtFromMime(file.type);
  const stamp = new Date().toISOString().replace(/[:.T]/g, '-').slice(0, 19);
  return `paste-${stamp}-${idx + 1}${ext}`;
}

async function prepareFileForUpload(file, idx) {
  const rawName = normalizeFileName(file, idx);
  const ext = getFileExt(rawName);
  if (!ALLOWED_EXTS.has(ext)) {
    throw new Error(`不支持的文件类型：${ext || rawName}`);
  }

  const isHeic = HEIC_EXTS.has(ext);
  const isImage = IMAGE_EXTS.has(ext) || String(file.type || '').startsWith('image/');

  if (isImage) {
    // 对 HEIC 或超大图优先在浏览器端缩放并转为高质量 JPEG；桌面端无法解码 HEIC 时交服务端 sips 兜底
    try {
      const decoded = await decodeImageForNormalize(file);
      const maxEdge = Math.max(decoded.width, decoded.height);
      const needsResize = maxEdge > MAX_CLIENT_EDGE;
      if (isHeic || needsResize) {
        const scale = needsResize ? MAX_CLIENT_EDGE / maxEdge : 1;
        const w = Math.max(1, Math.round(decoded.width * scale));
        const h = Math.max(1, Math.round(decoded.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(decoded.source, 0, 0, w, h);
        decoded.close();
        const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
        return {
          name: replaceExt(rawName, '.jpg'),
          mimeType: 'image/jpeg',
          dataBase64: dataUrl.split(',')[1] || '',
          kind: 'upload',
        };
      }
      decoded.close();
    } catch {
      if (!isHeic && file.size > MAX_RAW_FILE_BYTES) {
        throw new Error(`图片 ${rawName} 超过 20 MB 且无法在本地缩放`);
      }
    }
  }

  if (file.size > MAX_RAW_FILE_BYTES) {
    throw new Error(`文件 ${rawName} 超过 20 MB 上限`);
  }
  const buf = await file.arrayBuffer();
  return {
    name: rawName,
    mimeType: file.type || 'application/octet-stream',
    dataBase64: arrayBufferToBase64(buf),
    kind: 'upload',
  };
}

function extractRelPathFromUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl, window.location.origin);
    if (u.pathname === '/api/media') {
      return u.searchParams.get('path') || '';
    }
    return u.pathname;
  } catch {
    return '';
  }
}

function normalizeRelForMatch(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

export function computeFrameLocator(project, { sourceUrl = '', currentTimeSec = 0, aspect = '9x16', fps = 30 } = {}) {
  const sourceRelPath = extractRelPathFromUrl(sourceUrl);
  const normSource = normalizeRelForMatch(sourceRelPath);
  const safeFps = Number(fps) > 0 ? Number(fps) : 30;
  const localFrame = Math.max(0, Math.round(Math.max(0, Number(currentTimeSec) || 0) * safeFps));

  const chunks = Array.isArray(project?.chunkRanges) ? project.chunkRanges : [];
  let matchedChunk = null;
  if (normSource) {
    const matchChunk = (c) => {
      const candidates = [
        c.previewRelPath,
        c.outputRelPath,
        c.preview9x16RelPath,
        c.preview16x9RelPath,
      ].map(normalizeRelForMatch).filter(Boolean);
      return candidates.some((cand) => cand === normSource || normSource.endsWith(`/${cand}`));
    };
    matchedChunk = chunks.find((c) => c.aspect === aspect && matchChunk(c))
      || chunks.find(matchChunk)
      || null;
  }

  let chunkId = matchedChunk?.id || null;
  let globalFrame = null;
  if (matchedChunk && Number.isFinite(matchedChunk.frameStart)) {
    globalFrame = matchedChunk.frameStart + localFrame;
  } else if (normSource) {
    // 兜底：若当前播放路径命中 chunk ID（如 chunk_02.mp4），尽量回溯同名分段
    const idHit = normSource.match(/(?:^|[/._-])(c\d{1,3}|chunk[-_]\d{1,3})(?:[/._-]|$)/i);
    if (idHit) {
      const normId = idHit[1].replace(/chunk[-_]/i, 'C').toUpperCase();
      const byId = chunks.find((c) => String(c.id || '').toUpperCase() === normId && c.aspect === aspect)
        || chunks.find((c) => String(c.id || '').toUpperCase() === normId);
      if (byId) {
        chunkId = byId.id;
        if (Number.isFinite(byId.frameStart)) globalFrame = byId.frameStart + localFrame;
      }
    }
  }

  const probeFrame = globalFrame != null ? globalFrame : localFrame;
  const allShots = [
    ...(Array.isArray(matchedChunk?.shots) ? matchedChunk.shots : []),
    ...(Array.isArray(project?.shots) ? project.shots : []),
  ];
  const matchedShot = allShots.find((s) => (
    (!s.aspect || s.aspect === aspect)
    && (!chunkId || !s.chunkId || s.chunkId === chunkId)
    && Number.isFinite(s.frameStart)
    && Number.isFinite(s.frameEnd)
    && probeFrame >= s.frameStart
    && probeFrame < s.frameEnd
  )) || null;

  return {
    sourceRelPath,
    aspect,
    fps: safeFps,
    currentTimeSec: +Math.max(0, Number(currentTimeSec) || 0).toFixed(3),
    localFrame,
    globalFrame,
    chunkId,
    shotId: matchedShot?.shotId || null,
  };
}

function drawDashedRect(ctx, x, y, w, h, color, lineWidth = 2, dash = [10, 6], fill = '') {
  ctx.save();
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fillRect(x, y, w, h);
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.setLineDash(dash);
  ctx.strokeRect(x, y, w, h);
  ctx.restore();
}

function drawSweetRulerOnCanvas(ctx, cw, ch, project, isLandscape, aspect) {
  const z = resolveSafeZones(project, isLandscape, aspect);
  const sx = cw / z.width;
  const sy = ch / z.height;
  const fontSize = Math.max(14, Math.round((isLandscape ? 30 : z.width * 0.025) * sx));

  ctx.save();
  ctx.font = `600 ${fontSize}px "Noto Sans SC", "PingFang SC", sans-serif`;
  ctx.textBaseline = 'top';

  const drawBandLabel = (text, x, y, color) => {
    ctx.fillStyle = 'rgba(20, 20, 20, 0.52)';
    const w = ctx.measureText(text).width + 12;
    ctx.fillRect(x, y, w, fontSize + 6);
    ctx.fillStyle = color;
    ctx.fillText(text, x + 6, y + 3);
  };

  // 顶部避让
  drawDashedRect(ctx, z.topClear.x * sx, z.topClear.y * sy, z.topClear.w * sx, z.topClear.h * sy, '#ef4444', 2, [10, 6], 'rgba(239,68,68,0.14)');
  drawBandLabel('顶部避让', z.topClear.x * sx + 8, z.topClear.y * sy + 6, '#fecaca');

  // 顶栏与水印
  drawDashedRect(ctx, z.header.x * sx, z.header.y * sy, z.header.w * sx, z.header.h * sy, '#38bdf8', 2, [8, 5]);
  drawDashedRect(ctx, z.leftTag.x * sx, z.leftTag.y * sy, z.leftTag.w * sx, z.leftTag.h * sy, '#38bdf8', 2, [], 'rgba(56,189,248,0.10)');
  drawDashedRect(ctx, z.watermark.x * sx, z.watermark.y * sy, z.watermark.w * sx, z.watermark.h * sy, '#38bdf8', 2, [6, 4], 'rgba(56,189,248,0.12)');
  drawBandLabel('顶栏/水印', z.leftTag.x * sx + 6, z.leftTag.y * sy + 4, '#bae6fd');

  // 核心甜区
  drawDashedRect(ctx, z.subject.x * sx, z.subject.y * sy, z.subject.w * sx, z.subject.h * sy, '#22c55e', 3, []);
  drawBandLabel('核心甜区', z.subject.x * sx + 10, z.subject.y * sy + 10, '#bbf7d0');

  // 字幕区
  drawDashedRect(ctx, z.subtitle.x * sx, z.subtitle.y * sy, z.subtitle.w * sx, z.subtitle.h * sy, '#f59e0b', 3, [], 'rgba(245,158,11,0.14)');
  drawBandLabel('字幕区', z.subtitle.x * sx + 8, z.subtitle.y * sy + 4, '#fde68a');

  // 底部避让
  drawDashedRect(ctx, z.bottomClear.x * sx, z.bottomClear.y * sy, z.bottomClear.w * sx, z.bottomClear.h * sy, '#ef4444', 2, [10, 6], 'rgba(239,68,68,0.14)');
  drawBandLabel('底部避让', z.bottomClear.x * sx + 8, z.bottomClear.y * sy + 6, '#fecaca');

  ctx.restore();
}

function getElementNaturalSize(el) {
  if (!el) return null;
  if (el.tagName === 'VIDEO' && el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0) {
    return { w: el.videoWidth, h: el.videoHeight, src: el.currentSrc || el.src || '', isVideo: true };
  }
  if (el.tagName === 'IMG' && el.complete && el.naturalWidth > 0 && el.naturalHeight > 0) {
    return { w: el.naturalWidth, h: el.naturalHeight, src: el.currentSrc || el.src || '', isVideo: false };
  }
  return null;
}

function drawCornerTag(ctx, text, x, y) {
  ctx.save();
  ctx.font = '600 18px "Noto Sans SC", "PingFang SC", sans-serif';
  const w = ctx.measureText(text).width + 16;
  ctx.fillStyle = 'rgba(24, 24, 24, 0.78)';
  ctx.fillRect(x, y, w, 30);
  ctx.fillStyle = '#fbf9f4';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + 8, y + 15);
  ctx.restore();
}

function scaleToMaxEdge(w, h, maxEdge = MAX_CLIENT_EDGE) {
  const m = Math.max(w, h);
  if (m <= maxEdge) return { w, h };
  const s = maxEdge / m;
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

function isStageRulerActive(mount) {
  const toggle = mount?.querySelector('#rulerToggle');
  if (toggle) return Boolean(toggle.checked);
  return Boolean(mount?.querySelector('.wb-sweet-svg'));
}

export async function captureCurrentCanvasFrame(project, uiState) {
  const mount = document.getElementById('inspectorMount');
  if (!mount) return { ok: false, reason: 'no_media' };

  const aspect = uiState?.aspect === '16x9' ? '16x9' : '9x16';
  const fps = Number(project?.profiles?.[aspect]?.canvas?.fps || project?.canvas?.fps)
    || (project?.skill === 'cooking-process-video' ? 24 : 30);
  const withRuler = isStageRulerActive(mount);

  // 1. 单画幅视频（优先原生分辨率并可叠加五分区甜区标尺）
  const stageVideo = mount.querySelector('#stageVideo');
  if (stageVideo) {
    const size = getElementNaturalSize(stageVideo);
    if (!size) return { ok: false, reason: 'video_not_ready' };
    if (!stageVideo.paused) stageVideo.pause();
    const isLandscape = size.w > size.h;
    const realAspect = isLandscape ? '16x9' : '9x16';
    const canvas = document.createElement('canvas');
    canvas.width = size.w;
    canvas.height = size.h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(stageVideo, 0, 0, size.w, size.h);
    if (withRuler) {
      drawSweetRulerOnCanvas(ctx, size.w, size.h, project, isLandscape, realAspect);
    }
    const loc = computeFrameLocator(project, {
      sourceUrl: size.src,
      currentTimeSec: stageVideo.currentTime || 0,
      aspect: realAspect,
      fps,
    });
    const dataUrl = canvas.toDataURL('image/png');
    const frameMeta = {
      ...loc,
      mode: 'video',
      ...(withRuler ? { withRuler: true } : {}),
    };
    const fileTag = loc.chunkId ? `${loc.chunkId}-F${loc.globalFrame ?? loc.localFrame}` : `F${loc.localFrame}`;
    const res = await apiUploadAttachments(project.slug, [{
      name: `canvas-${fileTag}.png`,
      mimeType: 'image/png',
      dataBase64: dataUrl.split(',')[1] || '',
      kind: 'canvas_frame',
      frameMeta,
    }]);
    return { ok: true, items: res.attachments || [] };
  }

  // 2. 双帧接缝对比 / 三图整廓 / 卷帘前后对比
  const compareRoot = mount.querySelector('.wb-dual-frames, .wb-triple-frames, #wipeBox');
  if (compareRoot) {
    const mediaEls = [...compareRoot.querySelectorAll('video, img')];
    const ready = [];
    for (const el of mediaEls) {
      const sz = getElementNaturalSize(el);
      if (sz) {
        if (el.tagName === 'VIDEO' && !el.paused) el.pause();
        ready.push({ el, sz });
      }
    }
    if (ready.length === 0) return { ok: false, reason: 'no_media' };
    const isWipe = compareRoot.id === 'wipeBox';
    const labels = isWipe ? ['前', '后'] : (ready.length === 3 ? ['源帧', '成品', '空景'] : ['左', '右']);
    const gap = 12;
    const targetH = Math.min(1280, Math.max(...ready.map((r) => r.sz.h)));
    const scaled = ready.map((r) => {
      const ratio = targetH / r.sz.h;
      return { el: r.el, w: Math.max(1, Math.round(r.sz.w * ratio)), h: targetH, src: r.sz.src };
    });
    const totalW = scaled.reduce((sum, s) => sum + s.w, 0) + gap * (scaled.length - 1);
    const finalSize = scaleToMaxEdge(totalW, targetH, MAX_CLIENT_EDGE);
    const scale = finalSize.w / totalW;

    const canvas = document.createElement('canvas');
    canvas.width = finalSize.w;
    canvas.height = finalSize.h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#181818';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    let dx = 0;
    scaled.forEach((s, idx) => {
      const dw = Math.round(s.w * scale);
      const dh = Math.round(s.h * scale);
      ctx.drawImage(s.el, dx, 0, dw, dh);
      drawCornerTag(ctx, labels[idx] || `#${idx + 1}`, dx + 10, 10);
      dx += dw + Math.round(gap * scale);
    });

    const dataUrl = canvas.toDataURL('image/png');
    const sourceRelPath = extractRelPathFromUrl(ready[0].sz.src);
    const frameMeta = {
      sourceRelPath: sourceRelPath || (isWipe ? '卷帘对比' : '对比画布'),
      mode: isWipe ? 'wipe' : 'compare',
      aspect,
      ...(withRuler ? { withRuler: true } : {}),
    };
    const res = await apiUploadAttachments(project.slug, [{
      name: `canvas-${frameMeta.mode}.png`,
      mimeType: 'image/png',
      dataBase64: dataUrl.split(',')[1] || '',
      kind: 'canvas_frame',
      frameMeta,
    }]);
    return { ok: true, items: res.attachments || [] };
  }

  // 3. 单张静态图片（样张、老照片、封面模拟）
  const stageImg = mount.querySelector('#stageImage') || mount.querySelector('.wb-feed-card img');
  if (stageImg) {
    const size = getElementNaturalSize(stageImg);
    if (!size) return { ok: false, reason: 'no_media' };
    const isLandscape = size.w > size.h;
    const scaled = scaleToMaxEdge(size.w, size.h, MAX_CLIENT_EDGE);
    const canvas = document.createElement('canvas');
    canvas.width = scaled.w;
    canvas.height = scaled.h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(stageImg, 0, 0, scaled.w, scaled.h);
    const ratio = size.w / size.h;
    const imgAspect = Math.abs(ratio - 3 / 4) < 0.08 ? '3x4' : (isLandscape ? '16x9' : '9x16');
    if (withRuler && imgAspect !== '3x4') {
      drawSweetRulerOnCanvas(ctx, scaled.w, scaled.h, project, isLandscape, imgAspect);
    }
    const sourceRelPath = extractRelPathFromUrl(size.src);
    const frameMeta = {
      sourceRelPath: sourceRelPath || '当前图片',
      mode: 'image',
      aspect: imgAspect,
      ...(withRuler && imgAspect !== '3x4' ? { withRuler: true } : {}),
    };
    const dataUrl = canvas.toDataURL('image/png');
    const res = await apiUploadAttachments(project.slug, [{
      name: 'canvas-image.png',
      mimeType: 'image/png',
      dataBase64: dataUrl.split(',')[1] || '',
      kind: 'canvas_frame',
      frameMeta,
    }]);
    return { ok: true, items: res.attachments || [] };
  }

  return { ok: false, reason: 'no_media' };
}

function formatFrameBadgeLabel(item, frameOrdinal) {
  const num = CIRCLED_NUMS[frameOrdinal] || `#${frameOrdinal + 1}`;
  const fm = item.frameMeta || {};
  if (fm.mode === 'compare' || fm.mode === 'wipe') {
    return `帧${num} ${fm.mode === 'wipe' ? '卷帘对比' : '双帧对比'} · ${fm.aspect || ''}`.trim().replace(/ ·$/, '');
  }
  const parts = [`帧${num}`];
  if (fm.chunkId) parts.push(fm.chunkId);
  if (fm.aspect) parts.push(fm.aspect.replace('x', ':'));
  if (fm.currentTimeSec != null) parts.push(formatTimecode(fm.currentTimeSec, fm.fps || 30).text);
  if (fm.globalFrame != null) parts.push(`全局 F${fm.globalFrame}`);
  else if (fm.localFrame != null && fm.mode === 'video') parts.push(`F${fm.localFrame}`);
  if (fm.withRuler) parts.push('含标尺');
  return parts.join(' · ');
}

export function renderAttachmentToolbarHtml({ slug, composerId, items = [], showCapture = true }) {
  const busy = uploadingKeys.has(storeKey(slug, composerId));
  let frameCount = 0;
  const chipsHtml = items.map((it) => {
    const isFrame = it.kind === 'canvas_frame';
    const label = isFrame
      ? formatFrameBadgeLabel(it, frameCount++)
      : `${it.originalName || it.fileName}${it.sizeBytes ? ` (${formatBytes(it.sizeBytes)})` : ''}`;
    const extLabel = getFileExt(it.fileName || it.originalName).replace('.', '').toUpperCase() || 'FILE';
    const thumbHtml = it.isImage && it.previewUrl
      ? `<img class="wb-att-thumb" src="${escapeHtml(it.previewUrl)}" alt="${escapeHtml(label)}">`
      : `<span class="wb-att-ext">${escapeHtml(extLabel)}</span>`;
    return `
      <li class="wb-att-chip" data-att-rel="${escapeHtml(it.relPath)}">
        ${thumbHtml}
        <span class="wb-att-label" title="${escapeHtml(label)}">${escapeHtml(label)}</span>
        <button type="button" class="wb-att-remove" data-att-remove="${escapeHtml(it.relPath)}" aria-label="移除 ${escapeHtml(label)}" title="移除">×</button>
      </li>
    `;
  }).join('');

  return `
    <div class="wb-att-bar" data-att-composer="${escapeHtml(composerId)}">
      <div class="wb-att-actions">
        ${showCapture ? `<button type="button" class="wb-btn-secondary wb-att-btn" data-att-action="capture" ${busy ? 'disabled' : ''}>${busy ? '处理中...' : '+ 附带当前帧'}</button>` : ''}
        <button type="button" class="wb-btn-secondary wb-att-btn" data-att-action="pick" ${busy ? 'disabled' : ''}>+ 传图/文件</button>
        <input type="file" class="wb-att-file-input" data-att-input="${escapeHtml(composerId)}" accept="image/*,.heic,.heif,.pdf,.md,.txt,.json,.csv,.srt,.vtt" multiple hidden>
      </div>
      ${items.length > 0 ? `<ul class="wb-att-list" aria-label="待发送附件">${chipsHtml}</ul>` : ''}
    </div>
  `;
}

export async function uploadFilesToComposer({ slug, composerId, fileList, onChange }) {
  const files = [...(fileList || [])].filter(Boolean);
  if (files.length === 0) return;
  const k = storeKey(slug, composerId);
  if (uploadingKeys.has(k)) return;

  const existing = getDraftAttachments(slug, composerId);
  const remain = MAX_ATTACHMENTS_PER_COMPOSER - existing.length;
  if (remain <= 0) {
    showToast(`每条消息最多挂载 ${MAX_ATTACHMENTS_PER_COMPOSER} 个附件`, 'error');
    return;
  }
  const batch = files.slice(0, Math.min(remain, MAX_UPLOAD_BATCH));
  uploadingKeys.add(k);
  onChange?.();

  try {
    const prepared = [];
    for (let i = 0; i < batch.length; i += 1) {
      prepared.push(await prepareFileForUpload(batch[i], i));
    }
    const res = await apiUploadAttachments(slug, prepared);
    const saved = res.attachments || [];
    addDraftAttachments(slug, composerId, saved);
    showToast(`已附带 ${saved.length} 个文件`, 'ok');
  } catch (err) {
    showToast(`上传失败：${err.message}`, 'error');
  } finally {
    uploadingKeys.delete(k);
    onChange?.();
  }
}

export function bindAttachmentComposer({ rootEl, composerId, project, uiState, textareaEl, dropZoneEl, onChange }) {
  const slug = project?.slug;
  if (!slug || !rootEl) return;
  const bar = rootEl.querySelector(`[data-att-composer="${composerId}"]`);
  if (!bar) return;

  const fileInput = bar.querySelector(`[data-att-input="${composerId}"]`);
  const pickBtn = bar.querySelector('[data-att-action="pick"]');
  const captureBtn = bar.querySelector('[data-att-action="capture"]');

  pickBtn?.addEventListener('click', () => {
    if (fileInput) {
      fileInput.value = '';
      fileInput.click();
    }
  });

  fileInput?.addEventListener('change', () => {
    if (fileInput.files?.length) {
      uploadFilesToComposer({ slug, composerId, fileList: fileInput.files, onChange });
    }
  });

  captureBtn?.addEventListener('click', async () => {
    const k = storeKey(slug, composerId);
    if (uploadingKeys.has(k)) return;
    if (getDraftAttachments(slug, composerId).length >= MAX_ATTACHMENTS_PER_COMPOSER) {
      showToast(`每条消息最多挂载 ${MAX_ATTACHMENTS_PER_COMPOSER} 个附件`, 'error');
      return;
    }
    uploadingKeys.add(k);
    onChange?.();
    try {
      const res = await captureCurrentCanvasFrame(project, uiState);
      if (!res.ok) {
        const msg = res.reason === 'video_not_ready'
          ? '视频帧尚未加载完成，请稍候再试'
          : '当前画布无视频或图片可抓帧，可直接粘贴或上传文件';
        showToast(msg, 'info');
      } else if (res.items?.length) {
        addDraftAttachments(slug, composerId, res.items);
        showToast('已附带当前画布帧', 'ok');
      }
    } catch (err) {
      showToast(`抓帧失败：${err.message}`, 'error');
    } finally {
      uploadingKeys.delete(k);
      onChange?.();
    }
  });

  bar.querySelectorAll('[data-att-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      removeDraftAttachment(slug, composerId, btn.dataset.attRemove);
      onChange?.();
    });
  });

  if (textareaEl) {
    textareaEl.addEventListener('paste', (e) => {
      const cd = e.clipboardData;
      if (!cd) return;
      const files = [];
      if (cd.items?.length) {
        for (const item of cd.items) {
          if (item.kind === 'file') {
            const f = item.getAsFile();
            if (f) files.push(f);
          }
        }
      }
      if (files.length === 0 && cd.files?.length) {
        files.push(...cd.files);
      }
      if (files.length > 0) {
        e.preventDefault();
        uploadFilesToComposer({ slug, composerId, fileList: files, onChange });
      }
    });
  }

  if (dropZoneEl) {
    let dragDepth = 0;
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    dropZoneEl.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth += 1;
      dropZoneEl.classList.add('is-drop-active');
    });
    dropZoneEl.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    dropZoneEl.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dropZoneEl.classList.remove('is-drop-active');
    });
    dropZoneEl.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      dropZoneEl.classList.remove('is-drop-active');
      if (e.dataTransfer?.files?.length) {
        uploadFilesToComposer({ slug, composerId, fileList: e.dataTransfer.files, onChange });
      }
    });
  }
}
