// 制片台前端主入口：状态同步、顶栏控制、SSE 实时更新与键盘逐帧步进
import {
  apiAuthStatus,
  apiAuthLogin,
  apiAuthLogout,
  apiLanInfo,
  apiRotateLanCode,
  apiBootstrap,
  apiAgents,
  apiProjects,
  apiProjectDetail,
  apiUsage,
  setAuthRequiredHandler,
  subscribeEvents,
  copyText,
  escapeHtml,
  showToast,
  skillLabel,
} from './views/api.mjs';
import { renderCockpit, renderRemoteBlock, bindProbeButton } from './views/cockpit.mjs';
import { renderUsage, bindUsage } from './views/usage.mjs';
import { renderLightbox } from './views/lightbox.mjs';
import { renderSlate } from './views/slate.mjs';
import { stepVideoByFrame, extractGateAttachments } from './views/inspector.mjs';

const PANE_WIDTHS_KEY = 'wb_pane_widths_v1';
const ACTIVE_SLUG_SESSION_KEY = 'wb_active_slug_v1';
const ACTIVE_SLUG_LOCAL_KEY = 'wb_last_slug_v1';

function loadSavedActiveSlug() {
  try {
    return window.sessionStorage?.getItem(ACTIVE_SLUG_SESSION_KEY)
      || window.localStorage?.getItem(ACTIVE_SLUG_LOCAL_KEY)
      || '';
  } catch {
    return '';
  }
}

function saveActiveSlug(slug) {
  if (!slug) return;
  try {
    window.sessionStorage?.setItem(ACTIVE_SLUG_SESSION_KEY, slug);
    window.localStorage?.setItem(ACTIVE_SLUG_LOCAL_KEY, slug);
  } catch {
    // 忽略无痕模式或存储不可用
  }
}
const DEFAULT_LEFT_W = 296;
const DEFAULT_RIGHT_W = 384;
const MIN_LEFT_W = 220;
const MAX_LEFT_W = 520;
const MIN_RIGHT_W = 280;
const MAX_RIGHT_W = 660;

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function loadPaneWidths() {
  try {
    const raw = window.localStorage?.getItem(PANE_WIDTHS_KEY);
    if (!raw) return { left: DEFAULT_LEFT_W, right: DEFAULT_RIGHT_W };
    const parsed = JSON.parse(raw);
    return {
      left: clampInt(parsed?.left, MIN_LEFT_W, MAX_LEFT_W, DEFAULT_LEFT_W),
      right: clampInt(parsed?.right, MIN_RIGHT_W, MAX_RIGHT_W, DEFAULT_RIGHT_W),
    };
  } catch {
    return { left: DEFAULT_LEFT_W, right: DEFAULT_RIGHT_W };
  }
}

function savePaneWidths(left, right) {
  try {
    window.localStorage?.setItem(PANE_WIDTHS_KEY, JSON.stringify({ left, right }));
  } catch {
    // 忽略无痕模式或存储不可用
  }
}

const initialPaneWidths = loadPaneWidths();

const state = {
  bootstrap: null,
  agentsInfo: null,
  projects: [],
  activeSlug: loadSavedActiveSlug(),
  activeDetail: null,
  mode: 'cockpit',
  isLoopback: false,
  externalVolumeMounted: true,
  activeStepId: '',
  activeLens: '',
  userPickedLens: false,
  showRuler: true,
  rulerUserToggled: false,
  focusCanvas: false,
  leftPaneWidth: initialPaneWidths.left,
  rightPaneWidth: initialPaneWidths.right,
  branchesOpen: true,
  agentsFilter: 'all',
  agentsHistoryOpen: false,
  canvasZoom: 1,
  canvasPanX: 0,
  canvasPanY: 0,
  canvasMediaKey: '',
  gateMediaIdx: 0,
  gateDocIdx: 0,
  showCapsuleGuard: true,
  feedWidth: 240,
  wipePct: 50,
  aspect: '9x16',
  stageMediaOverride: null,
  messagesOpen: false,
  msgSwitchOpen: false,
  messagesBySlug: {},
  launchMode: 'pm',
  launchHostId: '',
  launchModelId: '',
};

let refreshTimer = null;
let sseUnsubscribe = null;
let appDataStarted = false;
let currentLanBase = '';
let isAuthenticated = false;
let lastNotifiedGateKey = '';
let initialDetailLoaded = false;
let deferredRenderAfterResize = false;

function stopRealtime() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  if (sseUnsubscribe) {
    sseUnsubscribe();
    sseUnsubscribe = null;
  }
  appDataStarted = false;
  lastNotifiedGateKey = '';
  initialDetailLoaded = false;
}

function closeLanModal() {
  document.getElementById('wbLanModal')?.classList.add('wb-hidden');
}

function showAuthGate({ expiredQr = false } = {}) {
  isAuthenticated = false;
  stopRealtime();
  closeLanModal();
  document.getElementById('wbApp')?.classList.add('wb-hidden');
  document.getElementById('wbAuthGate')?.classList.remove('wb-hidden');
  const warnEl = document.getElementById('authQrWarning');
  if (warnEl) warnEl.classList.toggle('wb-hidden', !expiredQr);
  const fbEl = document.getElementById('authFeedback');
  if (fbEl) {
    fbEl.textContent = '';
    fbEl.classList.add('wb-hidden');
    fbEl.classList.remove('is-error');
  }
  document.getElementById('authCodeInput')?.focus();
}

function renderLanModalContent(info) {
  const body = document.getElementById('lanModalBody');
  if (!body) return;

  const endpoints = Array.isArray(info?.endpoints) ? info.endpoints : [];
  currentLanBase = info?.selectedBaseUrl || currentLanBase || '';

  const loopbackBanner = !info?.lanReachable
    ? `<p class="wb-lan-notice is-warn">当前服务仅监听本机回环 (127.0.0.1)，外部设备暂不可连；以 HOST=0.0.0.0 启动后即可局域网访问。</p>`
    : '';

  const endpointsHtml = endpoints.length === 0
    ? `<p class="wb-subtext">未检测到可用的局域网网卡地址，请检查 Wi-Fi 或有线网络连接。</p>`
    : `<ul class="wb-lan-endpoints">
        ${endpoints.map((ep) => `
          <li class="wb-lan-endpoint-row">
            <div class="wb-lan-endpoint-meta">
              <span class="wb-lan-endpoint-label">${escapeHtml(ep.label)}</span>
              <span class="wb-lan-endpoint-url">${escapeHtml(ep.url)}</span>
            </div>
            <button type="button" class="wb-btn-secondary" data-copy-url="${escapeHtml(ep.url)}">复制</button>
          </li>
        `).join('')}
      </ul>
      <p class="wb-subtext">提示：固定 .local 主机名地址在同一 Wi-Fi 下换路由器或网段变化后依然有效，建议外部设备收藏。</p>`;

  let privilegeHtml = '';
  if (info?.isLoopback) {
    const selectOpts = endpoints.map((ep) => `
      <option value="${escapeHtml(ep.url)}" ${ep.url === currentLanBase ? 'selected' : ''}>
        ${escapeHtml(ep.label)} · ${escapeHtml(ep.url)}
      </option>
    `).join('');
    const qrMarkup = typeof info.qrSvg === 'string' && info.qrSvg.startsWith('<svg')
      ? `<div class="wb-lan-qr-box">${info.qrSvg}</div>`
      : `<p class="wb-subtext">暂无可用的扫码地址。</p>`;
    const ttlMin = Math.max(1, Math.round((Number(info.qrExpiresInSec) || 300) / 60));

    privilegeHtml = `
      <section class="wb-lan-section">
        <h3 class="wb-h3">手机/平板扫码直连</h3>
        <div class="wb-field">
          <label for="lanQrBaseSelect">二维码目标地址</label>
          <select class="wb-select wb-select-full" id="lanQrBaseSelect">${selectOpts}</select>
        </div>
        ${qrMarkup}
        <p class="wb-subtext">单次扫码票据 ${ttlMin} 分钟内有效，用过即作废；扫码后该设备保持 30 天免登。</p>
        <div class="wb-btn-row">
          <button type="button" class="wb-btn-secondary" id="lanRefreshQrBtn">刷新二维码</button>
        </div>
      </section>

      <section class="wb-lan-section">
        <h3 class="wb-h3">外部设备访问口令</h3>
        <div class="wb-lan-code-row">
          <span class="wb-lan-code" id="lanAccessCodeText">${escapeHtml(info.accessCode || '')}</span>
          <button type="button" class="wb-btn-secondary" id="lanCopyCodeBtn">复制口令</button>
        </div>
        ${info.envLocked
          ? `<p class="wb-subtext">当前口令由环境变量 WORKBENCH_ACCESS_CODE 固定指定。</p>`
          : `<div class="wb-btn-row">
              <button type="button" class="wb-btn-danger" id="lanRotateCodeBtn">重置口令并吊销已登录设备</button>
            </div>`}
      </section>`;
  } else {
    privilegeHtml = `
      <section class="wb-lan-section">
        <p class="wb-lan-notice">当前设备已通过验证（30 天免登有效）。出于安全考虑，口令与二维码仅在本机屏幕显示。</p>
        <div class="wb-btn-row">
          <button type="button" class="wb-btn-danger" id="lanLogoutBtn">退出当前设备登录</button>
        </div>
      </section>`;
  }

  body.innerHTML = `
    ${loopbackBanner}
    <section class="wb-lan-section">
      <h3 class="wb-h3">局域网访问地址</h3>
      ${endpointsHtml}
    </section>
    ${privilegeHtml}
  `;

  body.querySelectorAll('[data-copy-url]').forEach((btn) => {
    btn.addEventListener('click', () => copyText(btn.dataset.copyUrl, '访问地址'));
  });
  body.querySelector('#lanQrBaseSelect')?.addEventListener('change', (e) => {
    currentLanBase = e.target.value;
    loadLanModalData(currentLanBase);
  });
  body.querySelector('#lanRefreshQrBtn')?.addEventListener('click', () => {
    loadLanModalData(currentLanBase);
  });
  body.querySelector('#lanCopyCodeBtn')?.addEventListener('click', () => {
    copyText(info?.accessCode || '', '访问口令');
  });
  body.querySelector('#lanRotateCodeBtn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const updated = await apiRotateLanCode(currentLanBase);
      renderLanModalContent(updated);
      showToast('已重置口令，旧设备需重新验证', 'ok');
    } catch (err) {
      btn.disabled = false;
      showToast(`重置口令失败：${err.message}`, 'error');
    }
  });
  body.querySelector('#lanLogoutBtn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await apiAuthLogout();
      showToast('已退出当前设备登录', 'ok');
      showAuthGate({ expiredQr: false });
    } catch (err) {
      btn.disabled = false;
      showToast(`退出登录失败：${err.message}`, 'error');
    }
  });
}

async function loadLanModalData(base = '') {
  const body = document.getElementById('lanModalBody');
  if (body) body.innerHTML = `<p class="wb-subtext">正在读取本机局域网地址...</p>`;
  try {
    const info = await apiLanInfo(base);
    renderLanModalContent(info);
  } catch (err) {
    if (body) body.innerHTML = `<p class="wb-feedback is-error">加载局域网信息失败：${escapeHtml(err.message)}</p>`;
  }
}

function openLanModal() {
  document.getElementById('wbLanModal')?.classList.remove('wb-hidden');
  loadLanModalData(currentLanBase);
}

function renderTopbar() {
  const select = document.getElementById('filmSelect');
  if (select) {
    const needsUser = state.projects.filter((p) => p.status === 'needs_user' || p.sessionAlertState === 'stalled_error' || p.hasIdleStall);
    const running = state.projects.filter((p) => p.status === 'running' && p.sessionAlertState !== 'stalled_error' && !p.hasIdleStall);
    const archived = state.projects.filter((p) => p.status !== 'needs_user' && p.status !== 'running' && p.sessionAlertState !== 'stalled_error' && !p.hasIdleStall);

    const groupHtml = (label, list) => {
      if (list.length === 0) return '';
      const opts = list.map((p) => {
        const alertTag = p.sessionAlertState === 'stalled_error'
          ? ' (会话中断)'
          : p.sessionAlertState === 'retrying'
            ? ' (重试中)'
            : '';
        const gateTag = p.isBlockedPause
          ? ' (暂停待解封)'
          : (!p.pendingGatesCount && p.hasIdleStall)
            ? ' (停步待指示)'
            : (p.pendingGatesCount ? ` (${p.pendingGatesCount} 待拍板)` : '');
        return `
        <option value="${escapeHtml(p.slug)}" ${p.slug === state.activeSlug ? 'selected' : ''}>
          ${escapeHtml(p.title || p.slug)} · ${escapeHtml(skillLabel(p.skill))}${alertTag}${gateTag}
        </option>
      `;
      }).join('');
      return `<optgroup label="${escapeHtml(label)}">${opts}</optgroup>`;
    };

    if (state.projects.length === 0) {
      select.innerHTML = `<option value="">暂无影片</option>`;
    } else {
      select.innerHTML =
        groupHtml('待拍板', needsUser) +
        groupHtml('运行中', running) +
        groupHtml('已归档与历史旧片', archived);
    }
  }

  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.mode === state.mode));
  });

  const diskEl = document.getElementById('diskStatus');
  if (diskEl) {
    diskEl.textContent = state.externalVolumeMounted ? '外置盘已连接' : '离线缓存';
    diskEl.className = state.externalVolumeMounted ? 'wb-pass' : 'wb-warn';
  }

  const offlineBar = document.getElementById('offlineBanner');
  if (offlineBar) {
    offlineBar.classList.toggle('wb-hidden', state.externalVolumeMounted !== false);
  }

  const remoteEl = document.getElementById('remoteStatus');
  if (remoteEl) {
    const r = state.activeDetail?.remote || state.bootstrap?.remote || {};
    const host = String(r.host || '远端算力节点').replace(/^[^@]+@/, '');
    const stageText = r.activeStage || (r.lastStatus ? r.lastStatus : '按需待探');
    remoteEl.textContent = `${host} ${stageText}`;
    remoteEl.className = r.activeStage && r.activeStage !== '空闲' ? 'wb-run' : '';
  }
}

function renderActiveView() {
  // 拖拽分隔条期间暂缓重建 DOM，避免销毁正在捕获指针的节点并残留锁定状态
  if (document.body.classList.contains('is-resizing-panes')) {
    deferredRenderAfterResize = true;
    return;
  }

  const appEl = document.getElementById('wbApp');
  const cockpitEl = document.getElementById('viewCockpit');
  const lightboxEl = document.getElementById('viewLightbox');
  const slateEl = document.getElementById('viewSlate');

  // 仅在审片驾驶舱模式下锁死桌面端一屏高度，其余视图保持整页自由滚动
  appEl?.classList.toggle('is-cockpit-mode', state.mode === 'cockpit');
  cockpitEl.classList.toggle('is-focus-canvas', state.mode === 'cockpit' && Boolean(state.focusCanvas));

  cockpitEl.classList.toggle('wb-hidden', state.mode !== 'cockpit');
  lightboxEl.classList.toggle('wb-hidden', state.mode !== 'lightbox');
  slateEl.classList.toggle('wb-hidden', state.mode !== 'slate');

  renderTopbar();

  const callbacks = {
    onModeChange: (m) => {
      state.mode = m;
      renderActiveView();
    },
    onToggleFocusCanvas: () => {
      state.focusCanvas = !state.focusCanvas;
      renderActiveView();
    },
    onPaneWidthsLive: ({ left, right }) => {
      state.leftPaneWidth = clampInt(left, MIN_LEFT_W, MAX_LEFT_W, DEFAULT_LEFT_W);
      state.rightPaneWidth = clampInt(right, MIN_RIGHT_W, MAX_RIGHT_W, DEFAULT_RIGHT_W);
    },
    onPaneWidthsChange: ({ left, right }) => {
      state.leftPaneWidth = clampInt(left, MIN_LEFT_W, MAX_LEFT_W, DEFAULT_LEFT_W);
      state.rightPaneWidth = clampInt(right, MIN_RIGHT_W, MAX_RIGHT_W, DEFAULT_RIGHT_W);
      savePaneWidths(state.leftPaneWidth, state.rightPaneWidth);
    },
    onPaneResizeEnd: ({ left, right }) => {
      state.leftPaneWidth = clampInt(left, MIN_LEFT_W, MAX_LEFT_W, DEFAULT_LEFT_W);
      state.rightPaneWidth = clampInt(right, MIN_RIGHT_W, MAX_RIGHT_W, DEFAULT_RIGHT_W);
      savePaneWidths(state.leftPaneWidth, state.rightPaneWidth);
      if (deferredRenderAfterResize) {
        deferredRenderAfterResize = false;
        renderActiveView();
      }
    },
    onBranchesToggle: (isOpen) => {
      state.branchesOpen = Boolean(isOpen);
    },
    onAgentsFilterChange: (mode) => {
      state.agentsFilter = mode === 'step' ? 'step' : 'all';
      renderActiveView();
    },
    onAgentsHistoryToggle: (isOpen) => {
      state.agentsHistoryOpen = Boolean(isOpen);
    },
    onCanvasTransformChange: ({ zoom, panX, panY, mediaKey }) => {
      state.canvasZoom = zoom;
      state.canvasPanX = panX;
      state.canvasPanY = panY;
      if (mediaKey !== undefined) state.canvasMediaKey = mediaKey;
    },
    onStepSelect: (stepId, defaultLens) => {
      state.activeStepId = stepId;
      state.activeLens = defaultLens || '';
      state.userPickedLens = false;
      state.gateMediaIdx = 0;
      state.gateDocIdx = 0;
      state.stageMediaOverride = null;
      renderActiveView();
    },
    onLensChange: (lens) => {
      state.activeLens = lens;
      state.userPickedLens = true;
      renderActiveView();
    },
    onSelectGateMedia: (idx) => {
      state.gateMediaIdx = idx;
      state.stageMediaOverride = null;
      state.activeLens = 'single';
      state.userPickedLens = false;
      renderActiveView();
    },
    onSelectGateDoc: (idx) => {
      state.gateDocIdx = idx;
      state.stageMediaOverride = null;
      state.activeLens = 'gateDoc';
      state.userPickedLens = true;
      renderActiveView();
    },
    onRulerToggle: (checked) => {
      state.showRuler = checked;
      state.rulerUserToggled = true;
      renderActiveView();
    },
    onCapsuleToggle: (checked) => {
      state.showCapsuleGuard = checked;
      renderActiveView();
    },
    onFeedModeChange: (mode) => {
      state.feedMode = mode;
      renderActiveView();
    },
    onFeedWidthChange: (w) => {
      state.feedWidth = w;
      renderActiveView();
    },
    onWipeChange: (pct) => {
      state.wipePct = pct;
    },
    onAspectChange: (aspect) => {
      const current = state.stageMediaOverride;
      state.stageMediaOverride = current?.track ? state.activeDetail.cabinets.videos.find((v) =>
        v.aspect === aspect && v.role === current.role && v.track === current.track) || null : null;
      const activeGate = Array.isArray(state.activeDetail?.pendingGates) ? state.activeDetail.pendingGates[0] : null;
      if (activeGate && !state.stageMediaOverride) {
        const { gateMediaItems } = extractGateAttachments(state.activeDetail, activeGate);
        const curItem = gateMediaItems[state.gateMediaIdx];
        if (curItem && (curItem.aspect === '9x16' || curItem.aspect === '16x9')) {
          const matchIdx = gateMediaItems.findIndex((it) => it.kind === curItem.kind && it.aspect === aspect);
          if (matchIdx >= 0) state.gateMediaIdx = matchIdx;
        }
      }
      state.aspect = aspect;
      renderActiveView();
    },
    onClearMediaOverride: () => {
      state.stageMediaOverride = null;
      renderActiveView();
    },
    onRemoteFramePulled: (mediaUrl, label) => {
      state.stageMediaOverride = { url: mediaUrl, label: `远端单帧 · ${label}`, kind: 'image' };
      state.activeLens = 'single';
      renderActiveView();
    },
    onMessagesToggle: (isOpen) => {
      state.messagesOpen = isOpen;
    },
    onMsgSwitchToggle: (isOpen) => {
      state.msgSwitchOpen = isOpen;
    },
    onMessagesLoaded: (slug, msgs) => {
      state.messagesBySlug[slug] = msgs;
      renderActiveView();
    },
    onPreviewMedia: (item) => {
      state.stageMediaOverride = item;
      if (['9x16', '16x9'].includes(item.aspect)) state.aspect = item.aspect;
      if (item.track === 'archival') state.activeStepId = 'step55_archival';
      else if (item.track === 'main' && state.activeStepId === 'step55_archival') state.activeStepId = 'step5_master';
      state.activeLens = 'single';
      state.userPickedLens = true;
      state.mode = 'cockpit';
      renderActiveView();
    },
    onOpenStageLens: (lens) => {
      state.stageMediaOverride = null;
      state.activeLens = lens;
      state.userPickedLens = true;
      state.mode = 'cockpit';
      renderActiveView();
    },
    onRefresh: () => refreshAll(true),
    onRefreshAll: () => refreshAll(),
    onRefreshAgents: () => loadAgents(true),
    onLaunchModeChange: (m) => {
      state.launchMode = m;
      renderActiveView();
    },
    onLaunchHostChange: (hostId) => {
      state.launchHostId = hostId;
      state.launchModelId = '';
      renderActiveView();
    },
    onLaunchModelChange: (modelId) => {
      state.launchModelId = modelId;
      renderActiveView();
    },
    onSelectProject: async (slug, targetMode = 'cockpit') => {
      state.mode = targetMode;
      await selectProject(slug);
    },
    onProjectLaunched: async (slug) => {
      await refreshAll();
      if (slug) {
        state.mode = 'cockpit';
        await selectProject(slug);
      }
    },
  };

  if (state.mode === 'cockpit') {
    renderCockpit(cockpitEl, state.activeDetail, state, callbacks);
  } else if (state.mode === 'lightbox') {
    renderLightbox(lightboxEl, state.activeDetail, state, callbacks);
  } else {
    renderSlate(slateEl, state, callbacks);
  }
}

async function loadAgents(force = false) {
  try {
    state.agentsInfo = await apiAgents(force);
    if (force) showToast('已刷新在线宿主与模型', 'ok');
    if (state.mode === 'slate') renderActiveView();
  } catch (err) {
    showToast(`探测在线模型失败：${err.message}`, 'error');
  }
}

async function loadDetail(slug, refresh = false) {
  if (!slug) {
    state.activeDetail = null;
    renderActiveView();
    return;
  }
  try {
    const res = await apiProjectDetail(slug, refresh);
    if (state.activeSlug === slug) {
      const nextProject = res.project || null;
      const isSwitch = state.activeDetail?.slug !== slug;
      if (isSwitch) {
        state.agentsHistoryOpen = false;
        state.agentsFilter = 'all';
        state.aspect = nextProject?.tracksSummary?.find((t) => t.id === 'main')?.versions?.[0]?.aspect ||
          (nextProject?.canvas?.width > nextProject?.canvas?.height ? '16x9' : '9x16');
        state.activeLens = '';
        state.userPickedLens = false;
        state.activeStepId = '';
        state.stageMediaOverride = null;
        state.gateMediaIdx = 0;
        state.gateDocIdx = 0;
        state.canvasZoom = 1;
        state.canvasPanX = 0;
        state.canvasPanY = 0;
        state.canvasMediaKey = '';
        state.rulerUserToggled = false;
      }

      const nextGate = Array.isArray(nextProject?.pendingGates) ? nextProject.pendingGates[0] : null;
      const nextGateKey = nextGate ? `${slug}:${nextGate.gateId}` : '';
      const hasNewGate = !isSwitch && initialDetailLoaded && Boolean(nextGateKey) && nextGateKey !== lastNotifiedGateKey;

      const activeEl = document.activeElement;
      const isEditingField = activeEl && ['input', 'textarea', 'select'].includes(activeEl.tagName?.toLowerCase());

      if (hasNewGate) {
        const matchedStep = Array.isArray(nextProject?.steps)
          ? nextProject.steps.find((s) => s.gateScope === nextGate.scope)
          : null;
        if (matchedStep) {
          state.activeStepId = matchedStep.id;
        }
        if (!isEditingField) {
          state.activeLens = '';
          state.userPickedLens = false;
          state.stageMediaOverride = null;
          state.gateMediaIdx = 0;
          state.gateDocIdx = 0;
        }
      }

      state.activeDetail = nextProject;
      lastNotifiedGateKey = nextGateKey;
      initialDetailLoaded = true;

      renderActiveView();

      if (hasNewGate) {
        showToast(`新阶段待拍板：${nextGate.title || nextGate.scope}`, 'info');
        if (!isEditingField) {
          const rightPane = document.querySelector('.wb-pane-right');
          if (rightPane) rightPane.scrollTop = 0;
        }
      }
    }
  } catch (err) {
    showToast(`读取项目详情失败：${err.message}`, 'error');
  }
}

async function selectProject(slug) {
  state.activeSlug = slug;
  saveActiveSlug(slug);
  state.activeStepId = '';
  state.activeLens = '';
  state.userPickedLens = false;
  state.stageMediaOverride = null;
  state.gateMediaIdx = 0;
  state.gateDocIdx = 0;
  state.canvasZoom = 1;
  state.canvasPanX = 0;
  state.canvasPanY = 0;
  state.canvasMediaKey = '';
  state.rulerUserToggled = false;
  state.agentsHistoryOpen = false;
  state.agentsFilter = 'all';
  await loadDetail(slug);
}

async function refreshAll(refresh = false) {
  try {
    const [boot, projRes] = await Promise.all([apiBootstrap(), apiProjects(refresh)]);
    state.bootstrap = boot;
    if (typeof boot.isLoopback === 'boolean') state.isLoopback = boot.isLoopback;
    state.externalVolumeMounted = projRes.externalVolumeMounted ?? boot.externalVolumeMounted ?? true;
    state.projects = Array.isArray(projRes.projects) ? projRes.projects : [];
    if (!state.activeSlug || !state.projects.some((p) => p.slug === state.activeSlug)) {
      const saved = loadSavedActiveSlug();
      state.activeSlug = (saved && state.projects.some((p) => p.slug === saved))
        ? saved
        : (state.projects[0]?.slug || '');
    }
    if (state.activeSlug) {
      saveActiveSlug(state.activeSlug);
      await loadDetail(state.activeSlug, refresh);
    } else {
      state.activeDetail = null;
      renderActiveView();
    }
  } catch (err) {
    showToast(`加载工作台数据失败：${err.message}`, 'error');
  }
}

function scheduleRefresh(slug) {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    if (!slug || slug === state.activeSlug) {
      refreshAll(true);
    }
  }, 250);
}

function bindGlobalEvents() {
  document.getElementById('filmSelect')?.addEventListener('change', (e) => {
    if (e.target.value) selectProject(e.target.value);
  });

  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.mode = btn.dataset.mode;
      renderActiveView();
    });
  });

  document.getElementById('lanAccessBtn')?.addEventListener('click', openLanModal);
  document.getElementById('lanModalCloseBtn')?.addEventListener('click', closeLanModal);
  document.getElementById('wbLanModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'wbLanModal') closeLanModal();
  });

  document.getElementById('authToggleVisBtn')?.addEventListener('click', (e) => {
    const input = document.getElementById('authCodeInput');
    if (!input) return;
    const isPassword = input.type === 'password';
    input.type = isPassword ? 'text' : 'password';
    e.currentTarget.textContent = isPassword ? '隐藏' : '显示';
    e.currentTarget.setAttribute('aria-pressed', String(isPassword));
  });

  document.getElementById('authLoginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('authCodeInput');
    const submitBtn = document.getElementById('authSubmitBtn');
    const fbEl = document.getElementById('authFeedback');
    const code = (input?.value || '').trim();
    if (!code) return;
    if (submitBtn) submitBtn.disabled = true;
    if (fbEl) {
      fbEl.textContent = '';
      fbEl.classList.add('wb-hidden');
      fbEl.classList.remove('is-error');
    }
    try {
      await apiAuthLogin(code);
      if (input) input.value = '';
      await enterAuthenticatedApp();
    } catch (err) {
      if (fbEl) {
        fbEl.textContent = err.message || '验证失败，请重试';
        fbEl.classList.remove('wb-hidden');
        fbEl.classList.add('is-error');
      }
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  // 后台切回前台时补刷一次，防止休眠期间遗漏门禁变更事件
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isAuthenticated) {
      scheduleRefresh();
    }
  });

  // 键盘 Escape 关闭弹窗或退出专注画布，F 切换专注画布，← / → 精确按当前项目 FPS 逐帧步进
  document.addEventListener('keydown', (e) => {
    const lanModal = document.getElementById('wbLanModal');
    const modalOpen = Boolean(lanModal && !lanModal.classList.contains('wb-hidden'));
    if (e.key === 'Escape') {
      if (modalOpen) {
        closeLanModal();
        return;
      }
      if (isAuthenticated && state.mode === 'cockpit' && state.focusCanvas) {
        state.focusCanvas = false;
        renderActiveView();
      }
      return;
    }
    const tag = e.target?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) {
      return;
    }
    if (!isAuthenticated || state.mode !== 'cockpit') return;
    if ((e.key === 'f' || e.key === 'F') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      state.focusCanvas = !state.focusCanvas;
      renderActiveView();
      e.preventDefault();
      return;
    }
    const fps = Number(state.activeDetail?.profiles?.[state.aspect]?.canvas?.fps || state.activeDetail?.canvas?.fps) || (state.activeDetail?.skill === 'cooking-process-video' ? 24 : 30);
    if (e.key === 'ArrowLeft') {
      if (stepVideoByFrame(-1, fps)) e.preventDefault();
    } else if (e.key === 'ArrowRight') {
      if (stepVideoByFrame(1, fps)) e.preventDefault();
    }
  });
}

async function enterAuthenticatedApp() {
  isAuthenticated = true;
  document.getElementById('wbAuthGate')?.classList.add('wb-hidden');
  document.getElementById('wbApp')?.classList.remove('wb-hidden');
  if (appDataStarted) return;
  appDataStarted = true;

  await refreshAll();
  if (!isAuthenticated) return;
  // 后台异步探测可用 Agent 宿主与模型，不阻塞首屏
  loadAgents(false);

  if (sseUnsubscribe) {
    sseUnsubscribe();
    sseUnsubscribe = null;
  }
  let snapshotSeen = false;
  sseUnsubscribe = subscribeEvents({
    onSnapshot: (data) => {
      if (data?.externalVolumeMounted != null) {
        state.externalVolumeMounted = data.externalVolumeMounted;
        renderTopbar();
      }
      // 断线重连收到新 snapshot 时补刷一次，防止重连期间遗漏广播
      if (snapshotSeen) {
        scheduleRefresh();
      } else {
        snapshotSeen = true;
      }
    },
    onProjectUpdated: (data) => {
      scheduleRefresh(data?.slug);
    },
    onRuntimeTick: (data) => {
      const usagePanel = document.getElementById('wbUsage');
      const project = state.activeDetail;
      if (usagePanel && project?.usage && !document.hidden) {
        apiUsage(project.slug).then(({ usage }) => {
          if (!usagePanel.isConnected || state.activeDetail !== project || JSON.stringify(project.usage) === JSON.stringify(usage)) return;
          project.usage = usage;
          usagePanel.outerHTML = renderUsage(usage, usagePanel);
          bindUsage(document.getElementById('wbUsage'), project.slug, () => loadDetail(project.slug, true));
        }).catch(() => {});
      }
      const probeInfo = data?.probes?.[state.activeSlug]
        || (data?.slug === state.activeSlug ? data?.remote : null)
        || null;
      if (probeInfo && state.activeDetail) {
        state.activeDetail.remote = { ...state.activeDetail.remote, ...probeInfo };
        renderTopbar();
        const remoteEl = document.getElementById('wbRemoteSection');
        if (remoteEl && state.mode === 'cockpit') {
          remoteEl.outerHTML = renderRemoteBlock(state.activeDetail);
          bindProbeButton(document.getElementById('wbRemoteSection'), state.activeSlug, () => loadDetail(state.activeSlug));
        }
      }
    },
  });
}

async function init() {
  setAuthRequiredHandler(() => {
    if (isAuthenticated) {
      showAuthGate({ expiredQr: false });
      showToast('访问口令已失效，请重新验证', 'error');
    }
  });
  bindGlobalEvents();

  const params = new URLSearchParams(window.location.search);
  const expiredQr = params.get('qr_error') === 'expired';
  if (expiredQr) {
    params.delete('qr_error');
    const qs = params.toString();
    const cleanUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
    window.history.replaceState({}, '', cleanUrl);
  }

  try {
    const auth = await apiAuthStatus();
    state.isLoopback = Boolean(auth.isLoopback);
    if (!auth.authenticated) {
      showAuthGate({ expiredQr });
      return;
    }
  } catch (err) {
    showAuthGate({ expiredQr });
    showToast(`读取认证状态失败：${err.message}`, 'error');
    return;
  }

  await enterAuthenticatedApp();
}

init();
