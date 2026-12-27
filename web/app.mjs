// 制片台前端主入口：状态同步、顶栏控制、SSE 实时更新与键盘逐帧步进
import {
  apiBootstrap,
  apiAgents,
  apiProjects,
  apiProjectDetail,
  subscribeEvents,
  escapeHtml,
  showToast,
  skillLabel,
} from './views/api.mjs';
import { renderCockpit, renderRemoteBlock, bindProbeButton } from './views/cockpit.mjs';
import { renderLightbox } from './views/lightbox.mjs';
import { renderSlate } from './views/slate.mjs';
import { stepVideoByFrame } from './views/inspector.mjs';

const state = {
  bootstrap: null,
  agentsInfo: null,
  projects: [],
  activeSlug: '',
  activeDetail: null,
  mode: 'cockpit',
  externalVolumeMounted: true,
  activeStepId: '',
  activeLens: '',
  showRuler: true,
  showCapsuleGuard: true,
  feedWidth: 240,
  wipePct: 50,
  aspect: '9x16',
  stageMediaOverride: null,
  messagesOpen: false,
  messagesBySlug: {},
  launchMode: 'pm',
  launchHostId: '',
  launchModelId: '',
};

let refreshTimer = null;

function renderTopbar() {
  const select = document.getElementById('filmSelect');
  if (select) {
    const needsUser = state.projects.filter((p) => p.status === 'needs_user');
    const running = state.projects.filter((p) => p.status === 'running');
    const archived = state.projects.filter((p) => p.status !== 'needs_user' && p.status !== 'running');

    const groupHtml = (label, list) => {
      if (list.length === 0) return '';
      const opts = list.map((p) => `
        <option value="${escapeHtml(p.slug)}" ${p.slug === state.activeSlug ? 'selected' : ''}>
          ${escapeHtml(p.title || p.slug)} · ${escapeHtml(skillLabel(p.skill))}${p.pendingGatesCount ? ` (${p.pendingGatesCount} 待拍板)` : ''}
        </option>
      `).join('');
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
  const cockpitEl = document.getElementById('viewCockpit');
  const lightboxEl = document.getElementById('viewLightbox');
  const slateEl = document.getElementById('viewSlate');

  cockpitEl.classList.toggle('wb-hidden', state.mode !== 'cockpit');
  lightboxEl.classList.toggle('wb-hidden', state.mode !== 'lightbox');
  slateEl.classList.toggle('wb-hidden', state.mode !== 'slate');

  renderTopbar();

  const callbacks = {
    onModeChange: (m) => {
      state.mode = m;
      renderActiveView();
    },
    onStepSelect: (stepId, defaultLens) => {
      state.activeStepId = stepId;
      state.activeLens = defaultLens || 'single';
      state.stageMediaOverride = null;
      renderActiveView();
    },
    onLensChange: (lens) => {
      state.activeLens = lens;
      renderActiveView();
    },
    onRulerToggle: (checked) => {
      state.showRuler = checked;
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
      state.mode = 'cockpit';
      renderActiveView();
    },
    onOpenStageLens: (lens) => {
      state.stageMediaOverride = null;
      state.activeLens = lens;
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
    renderLightbox(lightboxEl, state.activeDetail, callbacks);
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
      if (state.activeDetail?.slug !== slug) {
        state.aspect = res.project?.tracksSummary?.find((t) => t.id === 'main')?.versions?.[0]?.aspect ||
          (res.project?.canvas?.width > res.project?.canvas?.height ? '16x9' : '9x16');
        state.activeLens = '';
        state.activeStepId = '';
        state.stageMediaOverride = null;
      }
      state.activeDetail = res.project || null;
      renderActiveView();
    }
  } catch (err) {
    showToast(`读取项目详情失败：${err.message}`, 'error');
  }
}

async function selectProject(slug) {
  state.activeSlug = slug;
  state.activeStepId = '';
  state.activeLens = '';
  state.stageMediaOverride = null;
  await loadDetail(slug);
}

async function refreshAll(refresh = false) {
  try {
    const [boot, projRes] = await Promise.all([apiBootstrap(), apiProjects(refresh)]);
    state.bootstrap = boot;
    state.externalVolumeMounted = projRes.externalVolumeMounted ?? boot.externalVolumeMounted ?? true;
    state.projects = Array.isArray(projRes.projects) ? projRes.projects : [];
    if (!state.activeSlug || !state.projects.some((p) => p.slug === state.activeSlug)) {
      state.activeSlug = state.projects[0]?.slug || '';
    }
    if (state.activeSlug) {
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
      refreshAll();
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

  // 键盘 ← / → 精确按当前项目 FPS 逐帧步进
  document.addEventListener('keydown', (e) => {
    const tag = e.target?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) {
      return;
    }
    if (state.mode !== 'cockpit') return;
    const fps = Number(state.activeDetail?.profiles?.[state.aspect]?.canvas?.fps || state.activeDetail?.canvas?.fps) || (state.activeDetail?.skill === 'cooking-process-video' ? 24 : 30);
    if (e.key === 'ArrowLeft') {
      if (stepVideoByFrame(-1, fps)) e.preventDefault();
    } else if (e.key === 'ArrowRight') {
      if (stepVideoByFrame(1, fps)) e.preventDefault();
    }
  });
}

async function init() {
  bindGlobalEvents();
  await refreshAll();
  // 后台异步探测可用 Agent 宿主与模型，不阻塞首屏
  loadAgents(false);
  let snapshotSeen = false;
  subscribeEvents({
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

init();
