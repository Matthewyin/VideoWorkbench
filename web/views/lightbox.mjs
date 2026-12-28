// 五轨材料灯箱视图（1px 发丝网格平铺五大材料柜真实文件）
import {
  escapeHtml,
  copyText,
  shortSha,
  formatBytes,
  statusLabel,
  statusClass,
  apiOpenLocal,
  showToast,
} from './api.mjs';

export function collectionInfo(mt) {
  const c = mt.collection;
  if (!c) return '';
  const zip = mt.zipSizeBytes == null ? '待打包' :
    `${formatBytes(mt.zipSizeBytes)} / ${formatBytes(mt.zipLimitBytes)} · ${mt.zipUsagePct}%`;
  return `<p class="wb-subtext">《${escapeHtml(c.title)}》 · ${c.isPinned ? '首屏置顶' : '未置顶'}</p>
    <p class="wb-subtext ${mt.zipSizeBytes > mt.zipLimitBytes ? 'wb-bad' : ''}">合集 ZIP · ${zip}</p>`;
}

export function renderDelivery(cab, key) {
  if (key === 'youtube') {
    return `<h3 class="wb-h3">YouTube Studio · 水印版草稿</h3>
      <ul class="wb-asset-list">${(cab.youtubeDrafts || []).map((row) => `
        <li class="wb-asset-row">
          <div class="wb-asset-title">${escapeHtml(row.label)} · <span class="${statusClass(row.status)}">${escapeHtml(statusLabel(row.status))}</span></div>
          <div class="wb-subtext">中文${row.zh ? '就绪' : '待核'} · 英文${row.en ? '就绪' : '待核'}</div>
        </li>`).join('')}</ul>`;
  }
  const post = cab[key];
  const title = { wechatArticle: '公众号口播长文 · news', xhsTopic: '小红书主题图文 · 3:4', xhsArchival: '小红书老照片图文 · 3:4' }[key];
  const status = post.enabled ? post.draftStatus : 'disabled';
  const preview = key === 'wechatArticle'
    ? (post.html ? `<iframe class="wb-article" sandbox="" referrerpolicy="no-referrer" src="${escapeHtml(post.html.url)}" title="口播长文 HTML 预览"></iframe>` : '')
    : `<div class="wb-post-grid">${post.images.map((item, idx) => `<button type="button" data-preview-cab="${key}" data-preview-idx="${idx}" title="${escapeHtml(item.caption || item.name)}"><img loading="lazy" src="${escapeHtml(item.url)}" alt="${escapeHtml(item.caption || item.name)}"></button>`).join('')}</div>`;
  return `<h3 class="wb-h3">${title}</h3>${post.title ? `<p class="wb-asset-title">${escapeHtml(post.title)}</p>` : ''}<p class="wb-subtext">草稿 · <span class="${statusClass(status)}">${escapeHtml(statusLabel(status))}</span>
    ${key === 'wechatArticle' ? post.html ? ' · HTML 已生成' : '' : ` · ${post.images.length} 张图卡`}</p>${preview}`;
}

function renderAssetList(items, cabinetKey) {
  if (!Array.isArray(items) || items.length === 0) {
    return `<p class="wb-subtext">暂无文件</p>`;
  }
  return `
    <ul class="wb-asset-list ${cabinetKey === 'videos' ? 'wb-video-list' : ''}">
      ${items.map((item, idx) => {
        const role = { master: '无水印', watermark: '水印版', preview: '预演', chunk_preview: '分段预览' }[item.role];
        const version = role ? `${item.track === 'archival' ? '老照片' : '正片'} ${item.aspect?.replace('x', ':') || ''} · ${role}` : '';
        const name = item.label || item.name || item.relPath || `素材 ${idx + 1}`;
        const sha = shortSha(item.sha256);
        const path = item.relPath || item.path || '';
        const st = item.state || item.stageStatus || item.status || '';
        return `
          <li class="wb-asset-row">
            <div class="wb-asset-title">
              ${version ? `${escapeHtml(version)}${item.durationSec ? ` · ${item.durationSec} 秒` : ''}${item.overLimit ? ' <span class="wb-bad">超过 60 秒</span>' : ''}<br>` : ''}
              ${escapeHtml(name)}
              ${st ? ` · <span class="${statusClass(st)}">${escapeHtml(statusLabel(st))}</span>` : ''}
            </div>
            ${sha || item.sizeBytes ? `<div class="wb-subtext">${sha ? `SHA ${escapeHtml(sha)}` : ''}${sha && item.sizeBytes ? ' · ' : ''}${item.sizeBytes ? formatBytes(item.sizeBytes) : ''}</div>` : ''}
            <div class="wb-btn-row" style="margin-top:0;">
              <button type="button" class="wb-btn-secondary" data-preview-cab="${cabinetKey}" data-preview-idx="${idx}">送入审片舞台</button>
              ${sha ? `<button type="button" class="wb-btn-secondary" data-copy="${escapeHtml(item.sha256)}" data-copy-label="SHA-256">复制哈希</button>` : ''}
              ${path ? `<button type="button" class="wb-btn-secondary" data-copy="${escapeHtml(path)}" data-copy-label="文件路径">复制路径</button>` : ''}
            </div>
          </li>
        `;
      }).join('')}
    </ul>
  `;
}

function renderProcessDocsList(docs, isLoopback) {
  if (!Array.isArray(docs) || docs.length === 0) {
    return `<p class="wb-subtext">暂无过程文稿与审核报告</p>`;
  }
  return `
    <ul class="wb-asset-list wb-video-list">
      ${docs.map((doc) => `
        <li class="wb-asset-row">
          <div class="wb-asset-title">
            <a class="wb-doc-link" href="${escapeHtml(doc.docUrl)}" target="_blank" rel="noopener">${escapeHtml(doc.name)}</a>
          </div>
          <div class="wb-subtext">${escapeHtml(doc.relPath)} · ${formatBytes(doc.sizeBytes)}</div>
          <div class="wb-btn-row" style="margin-top:0;">
            <a class="wb-btn-secondary wb-btn-link" href="${escapeHtml(doc.docUrl)}" target="_blank" rel="noopener">新标签页阅读</a>
            ${isLoopback ? `<button type="button" class="wb-btn-secondary" data-open-local-root="${escapeHtml(doc.root)}" data-open-local-path="${escapeHtml(doc.relPath)}">本地应用打开</button>` : ''}
            <button type="button" class="wb-btn-secondary" data-copy="${escapeHtml(doc.relPath)}" data-copy-label="文件路径">复制路径</button>
          </div>
        </li>
      `).join('')}
    </ul>
  `;
}

export function renderLightbox(container, project, uiState, callbacks) {
  if (!project) {
    container.innerHTML = `<p class="wb-subtext">请先选择一部影片查看五轨材料灯箱。</p>`;
    return;
  }

  const isLoopback = Boolean(uiState?.isLoopback);
  const cab = project.cabinets || {};
  const videos = Array.isArray(cab.videos) ? cab.videos : [];
  const archival = Array.isArray(cab.archivalPhotos) ? cab.archivalPhotos : [];
  const processDocs = Array.isArray(cab.processDocs) ? cab.processDocs : [];
  const wechat = cab.wechatSticker || { lines: [], pureCopyText: '', draftStatus: '', images: [] };
  const mt = cab.minitool || { exists: false, status: 'disabled' };
  const cc = cab.coversAndCopy || { titles: {}, covers: [], rawCovers: [], publishMarkdown: '', drafts: {} };
  const wechatCopy = wechat.pureCopyText || (wechat.lines || []).join('\n');
  const isScenic = project.skill === 'scenic-history-video';

  const cells = [
    `
      <article class="wb-cell">
        <h3 class="wb-h3">正片与短片</h3>
        <p class="wb-subtext">${(project.tracksSummary || []).filter((t) => t.versions).map((t) => t.versions.map((v) =>
          `${t.id === 'main' ? '正片' : '老照片'} ${escapeHtml(v.aspect.replace('x', ':'))} · ${[v.master && '无水印', v.watermark && '水印版'].filter(Boolean).join(' / ') || '待生成'}`).join('<br>')).join('<br>')}</p>
        ${renderAssetList(videos, 'videos')}
      </article>
    `,
    ...['youtube', 'wechatArticle', 'xhsTopic', ...(isScenic ? ['xhsArchival'] : [])]
      .filter((key) => key === 'youtube' ? cab.youtubeDrafts : cab[key])
      .map((key) => `<article class="wb-cell">${renderDelivery(cab, key)}
        ${key === 'wechatArticle' && cab[key].html ? '<div><button type="button" class="wb-btn-secondary" data-open-lens="wechatArticle">放大阅读</button></div>' : ''}</article>`),
    `
      <article class="wb-cell">
        <h3 class="wb-h3">老照片与考据图柜</h3>
        <p class="wb-subtext">馆藏原照净边副本、古今去缝地图与三维实物对照图。</p>
        ${renderAssetList(archival, 'archivalPhotos')}
      </article>
    `,
    ...(isScenic ? [`
      <article class="wb-cell">
        <h3 class="wb-h3">公众号装裱贴图 · 9:16</h3>
        <p class="wb-subtext">newspic · ${escapeHtml(statusLabel(wechat.enabled === false ? "disabled" : wechat.draftStatus))} · 共 ${wechat.images?.length || 0} 图</p>
        <div class="wb-post-grid is-sticker">${wechat.images.map((img) => `<img loading="lazy" src="${escapeHtml(img.url)}" alt="${escapeHtml(img.name)}">`).join('')}</div>
        ${wechatCopy ? `<pre class="wb-copy-block">${escapeHtml(wechatCopy)}</pre>` : '<p class="wb-subtext">暂无贴图文案</p>'}
        <div class="wb-btn-row" style="margin-top:0;">
          <button type="button" class="wb-btn-secondary" data-copy="${escapeHtml(wechatCopy)}" data-copy-label="公众号贴图纯享文案" ${wechatCopy ? '' : 'disabled'}>复制纯享文案</button>
          <button type="button" class="wb-btn-secondary" data-open-lens="wechat">在舞台检视</button>
        </div>
      </article>
    `] : []),
    `
      <article class="wb-cell">
        <h3 class="wb-h3">小红书互动小工具柜</h3>
        ${collectionInfo(mt)}
        <p class="wb-subtext">状态：<span class="${statusClass(mt.status)}">${escapeHtml(statusLabel(mt.status || 'disabled'))}</span>${mt.zipSizeBytes ? ` · ${formatBytes(mt.zipSizeBytes)}` : ''}</p>
        <p class="wb-subtext">${mt.auditPassed === true ? '静态审计 0 错误通过' : (mt.auditPassed === false ? '静态审计存在阻断项' : '尚未执行静态审计')}</p>
        <div class="wb-btn-row" style="margin-top:0;">
          <button type="button" class="wb-btn-secondary" data-open-lens="sandbox">打开 390×844 沙盒</button>
        </div>
      </article>
    `,
    `
      <article class="wb-cell">
        <h3 class="wb-h3">封面、发布文案与平台草稿</h3>
        <p class="wb-subtext">视频号：${escapeHtml(cc.titles?.channels || '未定')} / 小红书：${escapeHtml(cc.titles?.xhs || '未定')}</p>
        <p class="wb-subtext">草稿回读：视频号 ${escapeHtml(statusLabel(cc.drafts?.channels))} · 小红书 ${escapeHtml(statusLabel(cc.drafts?.xhs))}</p>
        ${renderAssetList([...(cc.covers || []), ...(cc.rawCovers || [])], 'covers')}
        <div class="wb-btn-row" style="margin-top:0;">
          <button type="button" class="wb-btn-secondary" data-copy="${escapeHtml(cc.publishMarkdown || '')}" data-copy-label="发布稿全文" ${cc.publishMarkdown ? '' : 'disabled'}>复制发布稿</button>
          <button type="button" class="wb-btn-secondary" data-open-lens="feed">模拟平台缩略图</button>
        </div>
      </article>
    `,
    `
      <article class="wb-cell">
        <h3 class="wb-h3">过程文稿与审核报告柜</h3>
        <p class="wb-subtext">口播正文、分镜规划、考据笔记与独立盲审报告，共 ${processDocs.length} 份。</p>
        ${renderProcessDocsList(processDocs, isLoopback)}
      </article>
    `,
  ];

  container.innerHTML = `
    <div class="wb-lightbox-header">
      <div>
        <h2 class="wb-h2" style="margin-bottom:4px;">《${escapeHtml(project.title || project.slug)}》成品与材料柜</h2>
        <p class="wb-subtext">自动聚合主工程目录${project.paths?.archival ? '、老照片短片目录' : ''}${project.paths?.minitool ? '与小工具目录' : ''} · 点击素材直接送入中央暗房舞台</p>
      </div>
      <span class="wb-subtext">草稿状态来自本机回执和制作决策记录</span>
    </div>
    <div class="wb-grid-5">${cells.join('')}</div>
  `;

  container.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', () => copyText(btn.dataset.copy, btn.dataset.copyLabel || '内容'));
  });

  container.querySelectorAll('[data-open-local-root][data-open-local-path]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetRoot = btn.dataset.openLocalRoot;
      const targetPath = btn.dataset.openLocalPath;
      btn.disabled = true;
      try {
        await apiOpenLocal(targetRoot, targetPath);
        showToast(`已在本地默认应用中打开 ${targetPath}`, 'ok');
      } catch (err) {
        showToast(`打开失败：${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll('[data-open-lens]').forEach((btn) => {
    btn.addEventListener('click', () => callbacks.onOpenStageLens(btn.dataset.openLens));
  });

  const combinedCovers = [...(cc.covers || []), ...(cc.rawCovers || [])];
  container.querySelectorAll('[data-preview-cab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.previewCab;
      const idx = Number(btn.dataset.previewIdx);
      let item = null;
      if (key === 'videos') item = videos[idx];
      else if (key === 'archivalPhotos') item = archival[idx];
      else if (key === 'covers') item = combinedCovers[idx];
      else if (key === 'xhsTopic' || key === 'xhsArchival') item = cab[key].images[idx];
      if (item) callbacks.onPreviewMedia(item);
    });
  });
}
