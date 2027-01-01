// 审片驾驶舱视图（左栏工序树 + 中栏暗房舞台 + 右栏唯一拍板与异构透视）
import {
  escapeHtml,
  statusLabel,
  statusClass,
  skillLabel,
  apiDecideGate,
  apiProbeRemote,
  apiSendMessage,
  apiSendSessionMessage,
  apiRetrySession,
  apiSwitchSessionModel,
  apiUpdateRecoverySettings,
  apiProjectMessages,
  apiLaunchProject,
  apiOpenLocal,
  docUrlFor,
  mediaUrlFor,
  isDocPath,
  isMediaPath,
  isOpenLocalPath,
  showToast,
} from './api.mjs';
import { renderUsage, bindUsage } from './usage.mjs';
import { renderInspector, normalizeLens } from './inspector.mjs';
import {
  bindAttachmentComposer,
  clearDraftAttachments,
  getDraftAttachments,
  renderAttachmentToolbarHtml,
  toAttachmentPayload,
} from './attachments.mjs';

// 暂存各门禁、会话直发、异常唤醒与换模型表单草稿，防止 SSE 重绘冲刷用户输入
const gateDrafts = new Map();
const directMsgDrafts = new Map();
const directComposerDrafts = new Map();
const directDrawerOpen = new Map();
const retryPromptDrafts = new Map();
const idleStallDrafts = new Map();
const switchDrafts = new Map();
const DEFAULT_IDLE_STALL_PROMPT = '请继续推进下一步；如需我确认方案、预算或核销旧单，请直接在 .workbench/state.json 挂出明确的 pendingGate。';

const FALLBACK_HOSTS = [
  { id: 'codex', name: 'Codex', models: [{ id: 'default', label: '默认模型', providerFamily: 'openai', defaultEffort: 'high', efforts: ['low', 'medium', 'high'] }] },
  { id: 'antigravity', name: 'Antigravity', models: [{ id: 'default', label: '默认模型', providerFamily: 'google', defaultEffort: 'high', efforts: ['low', 'medium', 'high'] }] },
  { id: 'cursor', name: 'Cursor', models: [{ id: 'default', label: '默认模型', providerFamily: 'other', defaultEffort: 'high', efforts: ['low', 'medium', 'high'] }] },
];

function getAvailableHosts(uiState) {
  const online = Array.isArray(uiState?.agentsInfo?.hosts) ? uiState.agentsInfo.hosts : [];
  if (online.length === 0) return FALLBACK_HOSTS;
  const seen = new Set(online.map((h) => h.id));
  const merged = [...online];
  // 补齐常见宿主备选（在线列表未返回时仍保留可选占位）
  for (const fb of FALLBACK_HOSTS) {
    if (!seen.has(fb.id)) merged.push(fb);
  }
  return merged;
}

function getSwitchState(project, uiState) {
  const hosts = getAvailableHosts(uiState);
  const currentHostId = String(project?.sessionAlert?.agent || project?.orca?.hostId || '').toLowerCase();
  const saved = switchDrafts.get(project.slug);
  const preferredHost = hosts.find((h) => h.id.toLowerCase() !== currentHostId && Array.isArray(h.models) && h.models.length > 0 && h.models[0].id !== 'default')
    || hosts.find((h) => h.id.toLowerCase() !== currentHostId)
    || hosts[0];
  const hostId = saved?.hostId && hosts.some((h) => h.id === saved.hostId)
    ? saved.hostId
    : (preferredHost?.id || 'antigravity');
  const hostObj = hosts.find((h) => h.id === hostId) || hosts[0];
  const models = Array.isArray(hostObj?.models) && hostObj.models.length > 0
    ? hostObj.models
    : [{ id: 'default', label: '默认模型', providerFamily: 'other', defaultEffort: 'high', efforts: ['low', 'medium', 'high'] }];
  const modelId = saved?.modelId && models.some((m) => m.id === saved.modelId)
    ? saved.modelId
    : models[0].id;
  const modelObj = models.find((m) => m.id === modelId) || models[0];
  const efforts = Array.isArray(modelObj?.efforts) && modelObj.efforts.length > 0
    ? modelObj.efforts
    : ['low', 'medium', 'high'];
  const effort = saved?.effort && efforts.includes(saved.effort)
    ? saved.effort
    : (efforts.includes(modelObj?.defaultEffort) ? modelObj.defaultEffort : (efforts.includes('high') ? 'high' : efforts[0]));
  return {
    hosts,
    hostId,
    models,
    modelId,
    efforts,
    effort,
    note: saved?.note || '',
  };
}

function renderSwitchModelForm(prefix, project, uiState, submitLabel = '用新模型接力续跑本片') {
  if (project.usage?.switchBlocked || project.pendingGates?.some(g=>g.kind !== 'blocked_resolution')) {
    return '<p class="wb-subtext">当前等待审批，已暂停换模续跑。请先处理门禁。</p>';
  }
  const st = getSwitchState(project, uiState);
  const hostOpts = st.hosts.map((h) => (
    `<option value="${escapeHtml(h.id)}" ${h.id === st.hostId ? 'selected' : ''}>${escapeHtml(h.name || h.id)}</option>`
  )).join('');
  const modelOpts = st.models.map((m) => {
    const fam = m.providerFamily ? ` [${m.providerFamily}]` : '';
    return `<option value="${escapeHtml(m.id)}" ${m.id === st.modelId ? 'selected' : ''}>${escapeHtml((m.label || m.id) + fam)}</option>`;
  }).join('');
  const effortOpts = st.efforts.map((ef) => (
    `<option value="${escapeHtml(ef)}" ${ef === st.effort ? 'selected' : ''}>${escapeHtml(ef)}</option>`
  )).join('');

  return `
    <div class="wb-switch-form" data-switch-prefix="${escapeHtml(prefix)}">
      <div class="wb-switch-grid">
        <label class="wb-switch-field">
          <span>宿主</span>
          <select class="wb-select wb-select-full" id="${prefix}SwitchHost" data-switch-role="host">${hostOpts}</select>
        </label>
        <label class="wb-switch-field">
          <span>推理强度</span>
          <select class="wb-select wb-select-full" id="${prefix}SwitchEffort" data-switch-role="effort">${effortOpts}</select>
        </label>
      </div>
      <label class="wb-switch-field">
        <span>模型</span>
        <select class="wb-select wb-select-full" id="${prefix}SwitchModel" data-switch-role="model">${modelOpts}</select>
      </label>
      <input type="text" class="wb-input wb-switch-note" id="${prefix}SwitchNote" data-switch-role="note" value="${escapeHtml(st.note)}" placeholder="可选交接备注（如：优先完成剩余样张）">
      <button type="button" class="wb-btn-secondary wb-btn-full" id="${prefix}SwitchSubmit" data-switch-role="submit">${escapeHtml(submitLabel)}</button>
    </div>
  `;
}

function bindSwitchModelForm(rootEl, prefix, project, uiState, callbacks, onFeedback = null) {
  const wrap = rootEl?.querySelector(`[data-switch-prefix="${prefix}"]`);
  if (!wrap) return;
  const hostSel = wrap.querySelector('[data-switch-role="host"]');
  const modelSel = wrap.querySelector('[data-switch-role="model"]');
  const effortSel = wrap.querySelector('[data-switch-role="effort"]');
  const noteInp = wrap.querySelector('[data-switch-role="note"]');
  const submitBtn = wrap.querySelector('[data-switch-role="submit"]');

  const syncDraft = (next) => {
    const cur = switchDrafts.get(project.slug) || {};
    switchDrafts.set(project.slug, { ...cur, ...next });
  };

  const refreshModelAndEffort = (nextHostId, keepModelId = '') => {
    const hosts = getAvailableHosts(uiState);
    const hostObj = hosts.find((h) => h.id === nextHostId) || hosts[0];
    const models = Array.isArray(hostObj?.models) && hostObj.models.length > 0
      ? hostObj.models
      : [{ id: 'default', label: '默认模型', providerFamily: 'other', defaultEffort: 'high', efforts: ['low', 'medium', 'high'] }];
    const pickedModel = models.find((m) => m.id === keepModelId) || models[0];
    const efforts = Array.isArray(pickedModel?.efforts) && pickedModel.efforts.length > 0
      ? pickedModel.efforts
      : ['low', 'medium', 'high'];
    const pickedEffort = efforts.includes(pickedModel?.defaultEffort)
      ? pickedModel.defaultEffort
      : (efforts.includes('high') ? 'high' : efforts[0]);

    if (modelSel) {
      modelSel.innerHTML = models.map((m) => {
        const fam = m.providerFamily ? ` [${m.providerFamily}]` : '';
        return `<option value="${escapeHtml(m.id)}" ${m.id === pickedModel.id ? 'selected' : ''}>${escapeHtml((m.label || m.id) + fam)}</option>`;
      }).join('');
    }
    if (effortSel) {
      effortSel.innerHTML = efforts.map((ef) => (
        `<option value="${escapeHtml(ef)}" ${ef === pickedEffort ? 'selected' : ''}>${escapeHtml(ef)}</option>`
      )).join('');
    }
    syncDraft({ hostId: nextHostId, modelId: pickedModel.id, effort: pickedEffort });
  };

  hostSel?.addEventListener('change', () => refreshModelAndEffort(hostSel.value, ''));
  modelSel?.addEventListener('change', () => refreshModelAndEffort(hostSel?.value || '', modelSel.value));
  effortSel?.addEventListener('change', () => syncDraft({ effort: effortSel.value }));
  noteInp?.addEventListener('input', () => syncDraft({ note: noteInp.value }));

  submitBtn?.addEventListener('click', async () => {
    const hostId = hostSel?.value || '';
    const modelId = modelSel?.value || '';
    const effort = effortSel?.value || '';
    const note = noteInp?.value?.trim() || '';
    if (!hostId) {
      showToast('请先选择接力宿主', 'error');
      return;
    }
    if (project.readOnlyLegacy) {
      showToast('历史旧片为只读档案，不支持切换主控会话', 'error');
      return;
    }
    submitBtn.disabled = true;
    const origText = submitBtn.textContent;
    submitBtn.textContent = '正在启动新会话...';
    try {
      await apiSwitchSessionModel(project.slug, {
        hostId,
        modelId: modelId || null,
        effort: effort || null,
        note,
      });
      switchDrafts.delete(project.slug);
      onFeedback?.(`已切换至 ${hostId}${modelId ? ` / ${modelId}` : ''} 原地接力续跑`, 'ok');
      showToast(`已切换至 ${hostId} 接力续跑`, 'ok');
      callbacks.onRefresh();
    } catch (err) {
      onFeedback?.(`切换接力失败：${err.message}`, 'error');
      showToast(`切换接力失败：${err.message}`, 'error');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = origText;
    }
  });
}

function renderSessionAlertPanel(project, uiState) {
  const alert = project?.sessionAlert;
  if (!alert) return '';
  const isRetrying = alert.state === 'retrying';
  const attempt = Number(alert.attempt || alert.consecutiveFailures || 1);
  const maxAttempts = Number(alert.maxAttempts || 2);
  const titleText = isRetrying
    ? `主控繁忙，正在自动退避重试 (${attempt}/${maxAttempts})`
    : '主控会话异常中断';
  const autoRetryEnabled = uiState?.bootstrap?.recoverySettings?.autoRetryBusy !== false;
  const retryPrompt = retryPromptDrafts.has(project.slug) ? retryPromptDrafts.get(project.slug) : '继续';
  const statusNote = project.usage?.disabledReason || (isRetrying
    ? '系统将在短暂停顿后自动发送「继续」；若连续两轮无进展将立即停止并等待你决定。'
    : (alert.isTransient
      ? '已触发两轮自动重试止损，未再盲发。可再次手动唤醒，或立即跨模型接力续跑。'
      : '当前报错不属于临时繁忙，已跳过自动重试。请排查登录/额度或直接换模型接力。'));

  return `
    <section class="wb-alert-card ${isRetrying ? 'is-retrying' : ''}" id="wbSessionAlertCard" aria-live="polite">
      <div class="wb-alert-head">
        <h2 class="wb-alert-title">${escapeHtml(titleText)}</h2>
        ${alert.agent ? `<span class="wb-alert-agent">${escapeHtml(alert.agent)}</span>` : ''}
      </div>
      <div class="wb-alert-error-box">${escapeHtml(alert.errorText || '会话异常中断')}</div>
      <p class="wb-subtext" style="margin-top:6px;">${escapeHtml(statusNote)}</p>
      <div class="wb-alert-toggle">
        <label class="wb-switch-label">
          <input type="checkbox" id="autoRetryBusyToggle" ${project.usage?.disabledReason ? 'disabled' : ''} ${autoRetryEnabled ? 'checked' : ''}>
          <span>遇到服务繁忙自动退避重试（最多 2 次）</span>
        </label>
      </div>
      <div class="wb-alert-group">
        <div class="wb-alert-group-title">动作一 · 原会话一键唤醒</div>
        <div class="wb-btn-row wb-retry-row">
          <input type="text" class="wb-input wb-retry-input" id="sessionRetryPrompt" value="${escapeHtml(retryPrompt)}" placeholder="输入唤醒指令，默认继续">
          <button type="button" class="wb-btn-primary wb-retry-btn" id="sessionRetryBtn">一键发送唤醒原会话</button>
        </div>
      </div>
      <div class="wb-alert-group">
        <div class="wb-alert-group-title">动作二 · 切换宿主/模型原地接力续跑</div>
        ${renderSwitchModelForm('alert', project, uiState, '用新模型接力续跑本片')}
      </div>
      <div class="wb-feedback wb-hidden" id="sessionAlertFeedback"></div>
    </section>
  `;
}

function buildSteps(project) {
  if (Array.isArray(project?.steps) && project.steps.length > 0) {
    return project.steps;
  }
  const tracks = project?.tracksSummary || [];
  const base = [];
  if (project?.skill === 'cooking-process-video') {
    base.push(
      { id: 'c_gate1', group: 'spine', label: '门禁一 方案与四账预算', status: 'pending', defaultLens: 'sheet' },
      { id: 'c_gate2', group: 'spine', label: '门禁二 24fps 粗剪看图', status: 'pending', defaultLens: 'single' },
      { id: 'c_gate3', group: 'spine', label: '门禁三 单镜四态试拍', status: 'pending', defaultLens: 'triple' },
      { id: 'c_gate4', group: 'spine', label: '门禁四 三层终审', status: 'pending', defaultLens: 'single' },
    );
  } else if (project?.skill === 'artifact-teardown-video') {
    base.push(
      { id: 'a_s1', group: 'spine', label: '1. 尺寸分件考据', status: 'pending', defaultLens: 'sheet' },
      { id: 'a_s2', group: 'spine', label: '2. 双轨 3D 报价门禁', status: 'pending', defaultLens: 'sheet' },
      { id: 'a_s3', group: 'spine', label: '3. 连续预演与双盲审', status: 'pending', defaultLens: 'single' },
      { id: 'a_s4', group: 'spine', label: '4. 远端批渲与终检', status: 'pending', defaultLens: 'seam' },
    );
  } else {
    base.push(
      { id: 's15', group: 'spine', label: '1.5 考证与三路线选向', status: 'pending', defaultLens: 'sheet' },
      { id: 's2', group: 'spine', label: '2. 口播与配音锁轴', status: 'pending', defaultLens: 'tts' },
      { id: 's3', group: 'spine', label: '3. 地图与工笔样张', status: 'pending', defaultLens: 'wipe' },
      { id: 's4', group: 'spine', label: '4. 分段渲染审看', status: 'pending', defaultLens: 'single' },
    );
  }
  for (const t of tracks) {
    base.push({
      id: `track_${t.id}`,
      group: 'branch',
      label: t.label || t.id,
      status: t.status || 'pending',
      defaultLens: t.id === 'minitool' ? 'sandbox' : (t.id === 'wechatPhotos' ? 'wechat' : 'single'),
      details: t.detail || '',
    });
  }
  return base;
}

const DEFAULT_LEFT_W = 296;
const DEFAULT_RIGHT_W = 384;
const MIN_LEFT_W = 220;
const MAX_LEFT_W = 520;
const MIN_RIGHT_W = 280;
const MAX_RIGHT_W = 660;
const MIN_STAGE_WITH_SPLITTERS = 372; // 360px 中栏最小宽度 + 两个 6px 分隔条

// 跟踪是否存在有效拖拽，供重渲染入口兜底清理意外残留的 is-resizing-panes
let isActivePaneDrag = false;

function clampWidth(val, min, max) {
  return Math.max(min, Math.min(max, Math.round(val)));
}

function isValidHexColor(str) {
  return /^#[0-9a-fA-F]{3,8}$/.test(String(str || '').trim());
}

// 精炼常见工序标题，拆分短编号徽记与主标题，消除左栏窄宽下的单字孤行折行
const STEP_LABEL_MAP = new Map([
  ['Phase 0 · 立项与选声/配色', { code: 'P0', title: '立项与选声配色' }],
  ['Phase 0 · 类型与声音路线', { code: 'P0', title: '类型与声音路线' }],
  ['Step 1 · 史实考证与图源快筛', { code: 'S1', title: '史实考证与图源快筛' }],
  ['Step 1 · 实拍与尺寸分件考据', { code: 'S1', title: '尺寸分件考据' }],
  ['Step 2 · 口播写稿与 TTS 锁轴', { code: 'S2', title: '口播写稿与锁轴' }],
  ['Step 2 · 双轨 3D 建模', { code: 'S2', title: '双轨三维建模' }],
  ['Step 3 · 地图/净图/3D 与样张拍板', { code: 'S3', title: '地图净图与三维样张' }],
  ['Step 3 · 关键帧与连续全片预演', { code: 'S3', title: '关键帧与全片预演' }],
  ['Step 4 · C01..Cn 逐章渲染与拍板', { code: 'S4', title: '逐章渲染与审片' }],
  ['Step 4 · 远端批渲与断点续跑', { code: 'S4', title: '远端批渲与续跑' }],
  ['Step 5 · 无损总装与配乐终审', { code: 'S5', title: '无损总装与配乐' }],
  ['Step 5 · 无损总装与接缝终检', { code: 'S5', title: '无损总装与终检' }],
  ['Step 5.5 · 独立老照片短片', { code: '5.5', title: '独立老照片短片' }],
  ['Step 6 · 正片标题与 A-H 封面', { code: 'S6', title: '正片标题与封面' }],
  ['Step 6 · 三层标题与 3:4 封面', { code: 'S6', title: '三层标题与封面' }],
  ['Step 6.5 · 小红书互动小工具', { code: '6.5', title: '小红书互动小工具' }],
  ['Step 6.5 · 3D 拆解互动小工具', { code: '6.5', title: '三维拆解小工具' }],
  ['Step 6.5 · 食材解剖/炊具小工具', { code: '6.5', title: '食材炊具小工具' }],
  ['Step 6.5 · 独立小红书小工具', { code: '6.5', title: '独立小红书小工具' }],
  ['Step 7 · 双平台视频草稿', { code: 'S7', title: '双平台视频草稿' }],
  ['轨道2 · 公众号老照片贴图', { code: '轨2', title: '公众号老照片贴图' }],
  ['门禁一 · 方案选型与四本账预算', { code: 'G1', title: '方案与四本账预算' }],
  ['门禁二 · 0积分 24fps 粗剪与构图', { code: 'G2', title: '粗剪与构图核验' }],
  ['门禁三 · 最难单镜试拍四态抽帧', { code: 'G3', title: '单镜试拍四态抽帧' }],
  ['门禁四 · 三层校验与 1× 原速终审', { code: 'G4', title: '三层校验与终审' }],
  ['老照片短片 · ≤60 秒', { code: '支', title: '老照片短片 ≤60s' }],
  ['公众号装裱贴图', { code: '图', title: '公众号装裱贴图' }],
  ['公众号长文', { code: '文', title: '公众号长文' }],
  ['小红书主题图文', { code: '红', title: '小红书主题图文' }],
  ['小红书老照片图文', { code: '老', title: '小红书老照片图文' }],
  ['YouTube 双语草稿', { code: 'YT', title: 'YouTube 双语草稿' }],
  ['视频号与小红书草稿', { code: '稿', title: '视频号小红书草稿' }],
  ['小红书小工具', { code: '具', title: '小红书小工具' }],
]);

const CN_NUM_MAP = { 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6' };

export function formatStepDisplay(step, idx = 0, isBranch = false) {
  const raw = String(step?.label || '').trim();
  const mapped = STEP_LABEL_MAP.get(raw);
  if (mapped) return mapped;

  const sepIdx = raw.indexOf(' · ');
  if (sepIdx > 0) {
    const prefix = raw.slice(0, sepIdx).trim();
    const rest = raw.slice(sepIdx + 3).trim();
    let code = '';
    const pm = prefix.match(/^phase\s*(\d+)$/i);
    const sm = prefix.match(/^step\s*(\d+(?:\.\d+)?)$/i);
    const gm = prefix.match(/^门禁([一二三四五六]|\d+)$/);
    const tm = prefix.match(/^轨道(\d+)$/);
    if (pm) code = `P${pm[1]}`;
    else if (sm) code = sm[1].includes('.') ? sm[1] : `S${sm[1]}`;
    else if (gm) code = `G${CN_NUM_MAP[gm[1]] || gm[1]}`;
    else if (tm) code = `轨${tm[1]}`;
    else code = prefix.slice(0, 3);
    return { code, title: rest || raw };
  }

  return {
    code: isBranch ? '支' : `S${idx + 1}`,
    title: raw || `工序 ${idx + 1}`,
  };
}

function bindPaneSplitter(splitterEl, container, side, getWidths, onLive, onCommit, onResizeEnd) {
  if (!splitterEl) return;
  let dragging = false;
  let pointerId = null;
  let startX = 0;
  let startLeft = DEFAULT_LEFT_W;
  let startRight = DEFAULT_RIGHT_W;
  let liveLeft = DEFAULT_LEFT_W;
  let liveRight = DEFAULT_RIGHT_W;

  const applyBounds = (nextLeft, nextRight) => {
    const cw = container.getBoundingClientRect().width || 1280;
    if (side === 'left') {
      const maxLeft = Math.max(MIN_LEFT_W, Math.min(MAX_LEFT_W, cw - nextRight - MIN_STAGE_WITH_SPLITTERS));
      const clamped = clampWidth(nextLeft, MIN_LEFT_W, maxLeft);
      liveLeft = clamped;
      liveRight = nextRight;
      container.style.setProperty('--wb-left-w', `${clamped}px`);
    } else {
      const maxRight = Math.max(MIN_RIGHT_W, Math.min(MAX_RIGHT_W, cw - nextLeft - MIN_STAGE_WITH_SPLITTERS));
      const clamped = clampWidth(nextRight, MIN_RIGHT_W, maxRight);
      liveLeft = nextLeft;
      liveRight = clamped;
      container.style.setProperty('--wb-right-w', `${clamped}px`);
    }
    onLive?.({ left: liveLeft, right: liveRight });
  };

  const handleMove = (e) => {
    if (!dragging || (pointerId != null && e.pointerId !== pointerId)) return;
    const dx = e.clientX - startX;
    if (side === 'left') {
      applyBounds(startLeft + dx, startRight);
    } else {
      applyBounds(startLeft, startRight - dx);
    }
  };

  const finishDrag = (e) => {
    if (!dragging) return;
    if (e && e.type !== 'blur' && pointerId != null && e.pointerId !== undefined && e.pointerId !== pointerId) return;
    dragging = false;
    isActivePaneDrag = false;
    const activePointerId = pointerId;
    pointerId = null;
    document.body.classList.remove('is-resizing-panes');
    splitterEl.classList.remove('is-dragging');
    window.removeEventListener('blur', finishDrag);
    window.removeEventListener('pointermove', handleMove);
    window.removeEventListener('pointerup', finishDrag);
    window.removeEventListener('pointercancel', finishDrag);
    try {
      if (activePointerId != null && splitterEl.hasPointerCapture?.(activePointerId)) {
        splitterEl.releasePointerCapture(activePointerId);
      }
    } catch {
      // 忽略释放异常
    }
    if (onResizeEnd) onResizeEnd({ left: liveLeft, right: liveRight });
    else onCommit?.({ left: liveLeft, right: liveRight });
  };

  splitterEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    const cur = getWidths();
    startX = e.clientX;
    startLeft = cur.left;
    startRight = cur.right;
    liveLeft = cur.left;
    liveRight = cur.right;
    dragging = true;
    isActivePaneDrag = true;
    pointerId = e.pointerId;
    document.body.classList.add('is-resizing-panes');
    splitterEl.classList.add('is-dragging');
    window.addEventListener('blur', finishDrag);
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
    try {
      splitterEl.setPointerCapture(e.pointerId);
    } catch {
      // 忽略不支持捕获的环境，依赖 window 监听兜底
    }
  });

  splitterEl.addEventListener('pointermove', handleMove);
  splitterEl.addEventListener('pointerup', finishDrag);
  splitterEl.addEventListener('pointercancel', finishDrag);
  splitterEl.addEventListener('lostpointercapture', finishDrag);

  splitterEl.addEventListener('dblclick', () => {
    const cur = getWidths();
    if (side === 'left') applyBounds(DEFAULT_LEFT_W, cur.right);
    else applyBounds(cur.left, DEFAULT_RIGHT_W);
    onCommit?.({ left: liveLeft, right: liveRight });
  });

  splitterEl.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const cur = getWidths();
    const delta = e.key === 'ArrowRight' ? 16 : -16;
    if (side === 'left') applyBounds(cur.left + delta, cur.right);
    else applyBounds(cur.left, cur.right - delta);
    onCommit?.({ left: liveLeft, right: liveRight });
  });
}

function stepClass(status) {
  if (status === 'needs_user') return 'is-gate';
  if (status === 'done' || status === 'ready' || status === 'approved' || status === 'delivered') return 'is-done';
  if (status === 'blocked' || status === 'failed') return 'is-blocked';
  if (status === 'running') return 'is-running';
  return '';
}

function findActiveGate(project, activeStep) {
  const gates = Array.isArray(project?.pendingGates) ? project.pendingGates : [];
  if (gates.length === 0) return null;
  if (activeStep?.gateScope) {
    const matched = gates.find((g) => g.scope === activeStep.gateScope);
    if (matched) return matched;
  }
  return gates[0];
}

function canonicalApproveFallback(scope) {
  const s = String(scope || '');
  if (s === 'voice') return '同意按此版锁轴';
  if (/^(samples|visual)-/.test(s)) return '同意按此样张继续';
  if (/^C\d+$/.test(s)) return '同意按此预览继续';
  if (/^music-/.test(s)) return '同意使用本片的配乐';
  if (s === 'title') return '同意使用此标题';
  if (/^cover-/.test(s)) return '同意使用此封面';
  return '同意按此版继续';
}

function gateNotePlaceholder(kind, isCustom) {
  if (kind === 'blocked_resolution') {
    return '填写下一步处理决定（例如：废弃旧超时单继续按 v9 生成 / 改用静图运镜等）；也可直接点击下方按钮让主控挂出方案';
  }
  if (kind === 'provider_selection') {
    return isCustom
      ? '请在此填写自定义模型与强度方案（必填，如：执笔用 neon high，审核用 astra 6.3 low）'
      : '补充说明（选填）；若选「自定义指定」或「打回返修」则必填';
  }
  if (kind === 'route_selection') {
    return isCustom
      ? '请在此填写自定义创作路线或讲法要求（必填）'
      : '补充说明（选填）；若选「自定义指定」或「打回返修」则必填';
  }
  return '可填写补充要求或亲改说明后确认推进；打回返修时必填修改意见';
}

function isPlainConfirmGateKind(kind) {
  return kind !== 'provider_selection'
    && kind !== 'route_selection'
    && kind !== 'browser_handoff'
    && kind !== 'external_qr'
    && kind !== 'blocked_resolution';
}

function gateApproveLabel(kind, isCustom) {
  if (isCustom) return '按自定义指定确认推进';
  if (kind === 'provider_selection') return '批准所选跨厂商模型组合';
  if (kind === 'route_selection') return '确认所选创作路线';
  return '';
}

function isSafeRelDocPath(rawPath) {
  const s = String(rawPath || '').replace(/\\/g, '/').trim();
  if (!s || s.startsWith('/') || !isDocPath(s)) return false;
  return !s.split('/').includes('..');
}

function normalizeGateArtifacts(project, gate) {
  const rawList = Array.isArray(gate?.artifacts) ? gate.artifacts : [];
  return rawList
    .map((a) => {
      if (typeof a === 'string') {
        const clean = a.replace(/\\/g, '/').trim();
        if (!clean) return null;
        return { root: project.slug, relPath: clean, label: clean, url: '' };
      }
      if (!a || typeof a !== 'object') return null;
      const relPath = String(a.relPath || a.path || '').replace(/\\/g, '/').trim();
      const label = String(a.label || relPath || '').trim();
      if (!label && !relPath) return null;
      return {
        root: a.root || project.slug,
        relPath,
        label: label || relPath,
        url: a.url || '',
      };
    })
    .filter(Boolean);
}

// 识别描述正文中的书名号文稿名，若能精确或唯一匹配关联产物则包裹为排版阅读链接
function renderGateDescriptionHtml(description, artifacts) {
  const raw = String(description || '确认后将通过 wb_sign.py 原子写入签名凭证并唤醒专属 Orca 会话继续推进。');
  if (!Array.isArray(artifacts) || artifacts.length === 0) return escapeHtml(raw);

  const byRel = new Map();
  const byBase = new Map();
  for (const art of artifacts) {
    if (!isSafeRelDocPath(art.relPath)) continue;
    byRel.set(art.relPath, art);
    const parts = art.relPath.split('/');
    const base = parts[parts.length - 1];
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base).push(art);
  }

  const re = /《([^》\r\n]+\.(?:md|markdown|txt|srt|tsv|csv|log|sha256|json))》/gi;
  let out = '';
  let lastIdx = 0;
  for (const match of raw.matchAll(re)) {
    const start = match.index ?? 0;
    out += escapeHtml(raw.slice(lastIdx, start));
    const token = match[1].replace(/\\/g, '/').trim();
    let hit = byRel.get(token) || null;
    if (!hit) {
      const baseMatches = byBase.get(token);
      if (baseMatches && baseMatches.length === 1) hit = baseMatches[0];
    }
    if (hit) {
      const href = docUrlFor(hit.root, hit.relPath);
      out += `<a class="wb-doc-link" href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(match[0])}</a>`;
    } else {
      out += escapeHtml(match[0]);
    }
    lastIdx = start + match[0].length;
  }
  out += escapeHtml(raw.slice(lastIdx));
  return out;
}

function renderArtifactListHtml(artifacts, isLoopback) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) return '';
  const rows = artifacts.map((art, idx) => {
    const rel = art.relPath;
    const isSafeRel = Boolean(rel && !rel.startsWith('/') && !rel.split('/').includes('..'));
    const isDoc = isSafeRel && isSafeRelDocPath(rel);
    const isMedia = !isDoc && isSafeRel && isMediaPath(rel);
    const canOpenLocal = isLoopback && isSafeRel && isOpenLocalPath(rel);
    if (isDoc) {
      const href = docUrlFor(art.root, rel);
      return `
        <li class="wb-artifact-item">
          <a class="wb-doc-link wb-artifact-name" href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(art.label)}</a>
          ${canOpenLocal ? `<span class="wb-artifact-actions"><button type="button" class="wb-inline-action" data-open-local-root="${escapeHtml(art.root)}" data-open-local-path="${escapeHtml(rel)}">本地应用</button></span>` : ''}
        </li>
      `;
    }
    if (isMedia) {
      const mUrl = art.url || mediaUrlFor({ root: art.root, relPath: rel });
      return `
        <li class="wb-artifact-item">
          <a class="wb-doc-link wb-artifact-name" href="${escapeHtml(mUrl)}" target="_blank" rel="noopener">${escapeHtml(art.label)}</a>
          <span class="wb-artifact-actions">
            <button type="button" class="wb-inline-action" data-preview-artifact-idx="${idx}">舞台检视</button>
            ${canOpenLocal ? `<button type="button" class="wb-inline-action" data-open-local-root="${escapeHtml(art.root)}" data-open-local-path="${escapeHtml(rel)}">本地应用</button>` : ''}
          </span>
        </li>
      `;
    }
    return `
      <li class="wb-artifact-item">
        <span class="wb-artifact-name">${escapeHtml(art.label)}</span>
        ${canOpenLocal ? `<span class="wb-artifact-actions"><button type="button" class="wb-inline-action" data-open-local-root="${escapeHtml(art.root)}" data-open-local-path="${escapeHtml(rel)}">本地应用</button></span>` : ''}
      </li>
    `;
  }).join('');
  return `
    <div class="wb-artifact-block">
      <div class="wb-subtext">关联产物（${artifacts.length}）</div>
      <ul class="wb-artifact-list">${rows}</ul>
    </div>
  `;
}

function renderDirectComposerInner(project, { compact = false } = {}) {
  const slug = project.slug;
  const text = directComposerDrafts.get(slug) || '';
  const items = getDraftAttachments(slug, 'direct');
  return `
    <div class="wb-composer-zone" id="directComposerZone">
      <textarea class="wb-textarea${compact ? ' is-compact' : ''}" id="directComposerText" placeholder="随时补充修改要求、发手机图/文件或附带当前画布帧（支持粘贴截图 / 拖入文件）">${escapeHtml(text)}</textarea>
      ${renderAttachmentToolbarHtml({ slug, composerId: 'direct', items, showCapture: true })}
    </div>
    <button type="button" class="wb-btn-primary wb-direct-send-btn" id="directComposerSendBtn">发送给主控</button>
    <div class="wb-feedback wb-hidden" id="directComposerFeedback"></div>
  `;
}

function renderDirectDrawerHtml(project) {
  if (project?.readOnlyLegacy || !project?.orca?.sessionId) return '';
  const isOpen = Boolean(directDrawerOpen.get(project.slug));
  const attachedCount = getDraftAttachments(project.slug, 'direct').length;
  const suffix = attachedCount > 0 ? ` · 已挂 ${attachedCount} 项` : '';
  return `
    <div class="wb-direct-drawer-wrap">
      <details class="wb-direct-msg" id="wbDirectMsgDetails" ${isOpen ? 'open' : ''}>
        <summary>单独发消息或传图给主控（不触发拍板）${suffix}</summary>
        <div class="wb-direct-msg-body">
          ${renderDirectComposerInner(project, { compact: true })}
        </div>
      </details>
    </div>
  `;
}

function renderGatePanel(project, gate, draft = null, isLoopback = false) {
  const hasActiveSession = !project?.readOnlyLegacy && Boolean(project?.orca?.sessionId);

  if (project?.readOnlyLegacy && !gate) {
    return `
      <div class="wb-right-section">
        <h2 class="wb-h2">历史旧片只读保护中</h2>
        <p class="wb-subtext">本片主目录未含现代清单，工作台不会改动任何旧文件。如需补做老照片短片或小红书小工具，请从左侧发起独立目录单补。</p>
      </div>
    `;
  }

  if (!gate) {
    const idleStall = project?.idleStall;
    if (idleStall) {
      const savedIdleDraft = idleStallDrafts.get(project.slug) || '';
      const stageText = idleStall.stage || project?.currentStageLabel || statusLabel(project?.status);
      const summaryText = String(idleStall.lastAssistantText || '').trim();
      return `
        <div class="wb-right-section wb-idle-stall-card" id="wbIdleStallCard">
          <div class="wb-paused-head">
            <span class="wb-paused-badge">停步待指示</span>
          </div>
          <h2 class="wb-h2">主控已停步等待（未挂出拍板卡）</h2>
          <p class="wb-subtext">当前阶段：${escapeHtml(stageText)}</p>
          ${summaryText ? `<div class="wb-idle-stall-summary">${escapeHtml(summaryText)}</div>` : ''}
          <textarea class="wb-textarea" id="idleStallPrompt" placeholder="填写下一步指令（留空则要求主控继续推进并在 .workbench/state.json 挂出明确门禁）">${escapeHtml(savedIdleDraft)}</textarea>
          <button type="button" class="wb-btn-primary" id="idleStallSubmitBtn">发送指令并让主控挂出下一步门禁</button>
          <div class="wb-feedback wb-hidden" id="idleStallFeedback"></div>
        </div>
        ${renderDirectDrawerHtml(project)}
      `;
    }
    const rej = project?.lastRejectedGate;
    if (rej) {
      return `
        <div class="wb-right-section">
          <h2 class="wb-h2">已打回返修，等待主控处理</h2>
          <p class="wb-subtext">打回节点：${escapeHtml(rej.scope)} · 当前阶段：${escapeHtml(project?.currentStageLabel || statusLabel(project?.status))}</p>
          <div class="wb-feedback is-warn" style="margin-top:10px;">已投递返修意见：${escapeHtml(rej.note)}</div>
          <p class="wb-subtext" style="margin-top:8px;">主控会话正在按上述要求调整，完成后将在此自动亮起新的待拍板卡片，无需重复提交。</p>
        </div>
        ${hasActiveSession ? renderDirectDrawerHtml(project) : ''}
      `;
    }
    if (hasActiveSession) {
      return `
        <div class="wb-right-section" id="wbDirectMsgCard">
          <h2 class="wb-h2">发消息 / 传图给主控</h2>
          <p class="wb-subtext">当前无阻塞拍板门禁 · 阶段：${escapeHtml(project?.currentStageLabel || statusLabel(project?.status))}</p>
          ${renderDirectComposerInner(project, { compact: false })}
        </div>
      `;
    }
    return `
      <div class="wb-right-section">
        <h2 class="wb-h2">当前无阻塞拍板门禁</h2>
        <p class="wb-subtext">当前阶段：${escapeHtml(project?.currentStageLabel || statusLabel(project?.status))}。所有需主人确认的节点会自动在此置顶亮起琥珀金。</p>
      </div>
    `;
  }

  let customControls = '';
  const isBlockedGate = gate.kind === 'blocked_resolution';
  const canonicalText = gate.canonicalApproveText || canonicalApproveFallback(gate.scope);
  let approveBtnLabel = canonicalText;
  let isCustom = false;

  if (gate.kind === 'provider_selection') {
    const models = Array.isArray(gate.candidateModels) ? gate.candidateModels : [];
    const validChoices = models.map((_, i) => String(i)).concat(['__custom__']);
    const fallbackChoice = models.length === 0 ? '__custom__' : '0';
    const selectedChoice = validChoices.includes(draft?.choice) ? draft.choice : fallbackChoice;
    isCustom = selectedChoice === '__custom__';
    customControls = `
      <div style="margin:10px 0;">
        ${models.map((m, i) => `
          <label class="wb-radio-option">
            <input type="radio" name="wbGateModel" value="${i}" ${selectedChoice === String(i) ? 'checked' : ''}>
            <strong>${escapeHtml(m.agent || '')} · ${escapeHtml(m.model || '')}</strong>
            <div class="wb-subtext">${escapeHtml(m.providerFamily || 'other')} · 强度 ${escapeHtml(m.effort || 'default')}${m.costHint ? ` · ${escapeHtml(m.costHint)}` : ''}</div>
          </label>
        `).join('')}
        <label class="wb-radio-option">
          <input type="radio" name="wbGateModel" value="__custom__" ${isCustom ? 'checked' : ''}>
          <strong>自定义指定</strong>
          <div class="wb-subtext">不采用上方预设组合，按下方输入框填写的方案执行</div>
        </label>
      </div>
    `;
    approveBtnLabel = gateApproveLabel(gate.kind, isCustom);
  } else if (gate.kind === 'route_selection') {
    const routes = Array.isArray(gate.routeOptions) ? gate.routeOptions : [];
    const routeValues = routes.map((opt, i) => String(opt.id || opt.value || String(i)));
    const validChoices = routeValues.concat(['__custom__']);
    const fallbackChoice = routes.length === 0 ? '__custom__' : routeValues[0];
    const selectedChoice = validChoices.includes(draft?.choice) ? draft.choice : fallbackChoice;
    isCustom = selectedChoice === '__custom__';
    customControls = `
      <div style="margin:10px 0;">
        ${routes.map((opt, i) => {
          const val = routeValues[i];
          return `
          <label class="wb-radio-option">
            <input type="radio" name="wbGateRoute" value="${escapeHtml(val)}" ${selectedChoice === val ? 'checked' : ''}>
            <strong>${escapeHtml(opt.title || opt.label || `路线 ${i + 1}`)}</strong>
            <div class="wb-subtext">${escapeHtml(opt.summary || opt.description || '')}</div>
          </label>
        `;
        }).join('')}
        <label class="wb-radio-option">
          <input type="radio" name="wbGateRoute" value="__custom__" ${isCustom ? 'checked' : ''}>
          <strong>自定义指定</strong>
          <div class="wb-subtext">不采用上方预设路线，按下方输入框填写的方向执行</div>
        </label>
      </div>
    `;
    approveBtnLabel = gateApproveLabel(gate.kind, isCustom);
  } else if (gate.kind === 'external_qr') {
    customControls = gate.qrImageUrl
      ? `<img class="wb-qr-img" src="${escapeHtml(gate.qrImageUrl)}" alt="扫码预览二维码">`
      : `<p class="wb-subtext" style="margin:8px 0;">请先用手机完成真机扫码实测后再点击确认送审。</p>`;
    approveBtnLabel = '真机预览通过，确认提交审核';
  } else if (gate.kind === 'browser_handoff') {
    customControls = `<p class="wb-subtext" style="margin:8px 0;">任务空间：${escapeHtml(gate.taskSpaceName || 'ego-browser')}。请在桌面浏览器完成扫码或人机验证后点击接力恢复。</p>`;
    approveBtnLabel = '已完成登录验证，继续回读';
  } else if (isBlockedGate) {
    approveBtnLabel = String(draft?.note || '').trim() ? '按输入指令解除暂停并推进' : canonicalText;
  } else if (String(draft?.note || '').trim()) {
    approveBtnLabel = '按输入要求确认推进';
  }

  const notePlaceholder = gateNotePlaceholder(gate.kind, isCustom);
  const artifacts = normalizeGateArtifacts(project, gate);
  const descHtml = renderGateDescriptionHtml(gate.description, artifacts);
  const artifactsHtml = renderArtifactListHtml(artifacts, isLoopback);
  const badgeHtml = isBlockedGate
    ? `<div class="wb-paused-head"><span class="wb-paused-badge">已暂停 · 待下一步指示</span></div>`
    : '';
  const rejectBtnRow = isBlockedGate
    ? ''
    : `<div class="wb-btn-row">
        <button type="button" class="wb-btn-danger" id="gateRejectBtn" style="flex:1;">打回返修</button>
      </div>`;

  const gateComposerId = `gate-${gate.gateId}`;
  const gateAttItems = getDraftAttachments(project.slug, gateComposerId);

  return `
    <div class="wb-right-section${isBlockedGate ? ' wb-idle-stall-card' : ''}">
      ${badgeHtml}
      <h2 class="wb-h2">${escapeHtml(gate.title || `待拍板：${gate.scope}`)}</h2>
      <p class="wb-subtext">${descHtml}</p>
      ${artifactsHtml}
      ${customControls}
      <div class="wb-composer-zone" id="gateComposerZone">
        <textarea class="wb-textarea" id="gateNote" placeholder="${escapeHtml(notePlaceholder)}">${escapeHtml(draft?.note || '')}</textarea>
        ${renderAttachmentToolbarHtml({ slug: project.slug, composerId: gateComposerId, items: gateAttItems, showCapture: true })}
      </div>
      <button type="button" class="wb-btn-primary" id="gateApproveBtn">${escapeHtml(approveBtnLabel)}</button>
      ${rejectBtnRow ? `<label class="wb-subtext">返修问题号（同一问题沿用）<input id="wbIssue" class="wb-input" value="${escapeHtml(draft?.issueId || gate.scope)}" maxlength="100"></label>` : ''}
      ${rejectBtnRow}
      <div class="wb-feedback wb-hidden" id="gateFeedback"></div>
    </div>
    ${hasActiveSession ? renderDirectDrawerHtml(project) : ''}
  `;
}

function toFiniteNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function formatPoints(val) {
  const n = toFiniteNum(val);
  return n === null ? '' : n.toLocaleString('en-US');
}

export function renderBudgetBlock(project) {
  const b = project?.budgets;
  if (!b) return '';
  const items = [
    { key: 'stillSlots', label: '静帧槽位' },
    { key: 'layerSplits', label: '原生拆层' },
    { key: 'videoCredits', label: '动态视频积分' },
    { key: 'reworkBuffer', label: '返工缓冲' },
  ];
  const hasAny = items.some((it) => {
    const v = b[it.key];
    return v && (v.limit != null || Number(v.used) > 0 || Number(v.reserved) > 0);
  });

  const gflow = b.gflow && typeof b.gflow === 'object' ? b.gflow : null;
  const gSpent = gflow ? toFiniteNum(gflow.spentCredits) : null;
  const gPending = gflow ? toFiniteNum(gflow.pendingCredits) : null;
  const gActiveLimit = gflow ? toFiniteNum(gflow.activeLimit) : null;
  const gApprovedLimit = gflow ? toFiniteNum(gflow.approvedCredits) : null;
  const gTierLimit = gActiveLimit ?? gApprovedLimit;
  const gHardLimit = gflow ? toFiniteNum(gflow.hardLimit) : null;
  const gEstVideo = gflow ? toFiniteNum(gflow.estimatedVideoCredits) : null;
  const gAccountCap = gflow ? toFiniteNum(gflow.accountCap) : null;
  const gBalance = gflow ? toFiniteNum(gflow.balanceAtCheck) : null;
  const hasGflow = Boolean(
    gflow && (
      gSpent !== null || gPending !== null || gTierLimit !== null ||
      gHardLimit !== null || gEstVideo !== null || gAccountCap !== null || gBalance !== null
    ),
  );

  const alerts = Array.isArray(b.twoStrikeAlerts) ? b.twoStrikeAlerts : [];
  if (!hasAny && !hasGflow && alerts.length === 0) return '';

  const meters = items.map((it) => {
    const v = b[it.key];
    if (!v || (v.limit == null && !v.used && !v.reserved)) return '';
    const used = Number(v.used || 0);
    const reserved = Number(v.reserved || 0);
    const limit = v.limit != null ? Number(v.limit) : null;
    const pct = limit && limit > 0 ? Math.min(100, Math.round(((used + reserved) / limit) * 100)) : 0;
    const fillClass = pct >= 90 ? 'is-red' : (pct >= 70 ? 'is-amber' : 'is-green');
    return `
      <div class="wb-meter">
        <div class="wb-meter-head">
          <span>${it.label}</span>
          <span>${used}${reserved ? `+${reserved}预占` : ''}${limit != null ? ` / ${limit}` : ''}</span>
        </div>
        ${limit != null ? `<div class="wb-meter-track"><div class="wb-meter-fill ${fillClass}" style="width:${pct}%;"></div></div>` : ''}
      </div>
    `;
  }).join('');

  let gflowHtml = '';
  if (hasGflow) {
    const spentVal = gSpent ?? 0;
    const pendingVal = gPending ?? 0;
    const usageLabel = `${formatPoints(spentVal)}${pendingVal > 0 ? ` + ${formatPoints(pendingVal)} 待核` : ''}`;
    const renderFlowMeter = (label, limitVal) => {
      const pct = limitVal > 0 ? Math.min(100, Math.round(((spentVal + pendingVal) / limitVal) * 100)) : 0;
      const fillClass = pct >= 90 ? 'is-red' : (pct >= 70 ? 'is-amber' : 'is-green');
      return `
        <div class="wb-meter">
          <div class="wb-meter-head">
            <span>${label}</span>
            <span>${usageLabel} / ${formatPoints(limitVal)} 点</span>
          </div>
          <div class="wb-meter-track"><div class="wb-meter-fill ${fillClass}" style="width:${pct}%;"></div></div>
        </div>
      `;
    };
    const flowMeters = [];
    if (gTierLimit !== null) flowMeters.push(renderFlowMeter('Flow 当前档点数', gTierLimit));
    if (gHardLimit !== null && gHardLimit !== gTierLimit) flowMeters.push(renderFlowMeter('Flow 本片硬上限', gHardLimit));
    if (flowMeters.length === 0 && (spentVal > 0 || pendingVal > 0)) {
      flowMeters.push(`
        <div class="wb-meter">
          <div class="wb-meter-head">
            <span>Flow 已消耗点数</span>
            <span>${usageLabel} 点</span>
          </div>
        </div>
      `);
    }
    const metaParts = [];
    if (gEstVideo !== null) metaParts.push(`预计动态 ${formatPoints(gEstVideo)} 点`);
    if (gAccountCap !== null) metaParts.push(`跨片总限 ${formatPoints(gAccountCap)} 点`);
    if (gBalance !== null) metaParts.push(`余额快照 ${formatPoints(gBalance)} 点`);
    gflowHtml = `
      ${flowMeters.join('')}
      ${metaParts.length > 0 ? `<p class="wb-budget-meta">${escapeHtml(metaParts.join(' · '))}</p>` : ''}
    `;
  }

  const alertHtml = alerts.length > 0
    ? alerts.map((a) => `<div class="wb-feedback is-error" style="margin-top:8px;">两轮止损警示：${escapeHtml(typeof a === 'string' ? a : (a.message || JSON.stringify(a)))}</div>`).join('')
    : '';

  return `
    <div class="wb-right-section">
      <h3 class="wb-h3">预算台账与止损警示</h3>
      ${meters}
      ${gflowHtml}
      ${alertHtml}
    </div>
  `;
}

const PROVIDER_DISPLAY_MAP = new Map([
  ['google', 'Google'],
  ['openai', 'OpenAI'],
  ['anthropic', 'Anthropic'],
  ['deepseek', 'DeepSeek'],
  ['kimi', 'Kimi'],
  ['xai', 'xAI'],
  ['zai', 'Z.AI'],
]);

const MODEL_SHORT_MAP = new Map([
  ['gemini-4-neon', 'Neon'],
  ['gemini-4-helium', 'Helium'],
  ['gemini-4-carbon', 'Carbon'],
  ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
  ['gpt-6.3-astra', 'Astra'],
  ['claude-sonnet-5-6', 'Sonnet 5.6'],
  ['claude-sonnet-4', 'Sonnet 4'],
]);

const BLOCK_VERDICTS = new Set(['BLOCK', 'FAIL', 'REJECTED']);
const PASS_VERDICTS = new Set(['PASS', 'APPROVED']);

export function classifyAgentRole(a) {
  const roleRaw = `${a?.role || ''} ${a?.reelRole || ''}`.trim();
  const labelRaw = String(a?.label || '').trim();
  const verdictUpper = String(a?.verdict || '').trim().toUpperCase();
  if (/reviewer|audit|qc|t3|bot-[34]|审|复核|复检/i.test(roleRaw)) return 'reviewer';
  if (/writer|author|执笔|编剧|撰稿/i.test(roleRaw)) return 'writer';
  if (PASS_VERDICTS.has(verdictUpper) || BLOCK_VERDICTS.has(verdictUpper)) return 'reviewer';
  if (/执笔|改稿|重设计|细化|重排/.test(labelRaw) && !/审|复核|复检/.test(labelRaw)) return 'writer';
  return 'other';
}

function roleShortLabel(roleKind) {
  if (roleKind === 'writer') return '执笔';
  if (roleKind === 'reviewer') return '盲审';
  return '协作者';
}

export function formatProviderFamily(family) {
  const raw = String(family || '').trim();
  const key = raw.toLowerCase();
  if (!key || key === 'other') return raw || 'other';
  return PROVIDER_DISPLAY_MAP.get(key) || raw;
}

export function formatCompactModel(model, agent) {
  const rawModel = String(model || '').trim();
  if (!rawModel) return String(agent || '').trim() || '未定';
  const lowered = rawModel.toLowerCase();
  const bare = lowered.includes('/') ? lowered.split('/').pop() : lowered;
  return MODEL_SHORT_MAP.get(lowered) || MODEL_SHORT_MAP.get(bare) || rawModel;
}

export function normalizeCollisionStage(stage) {
  const s = String(stage || '').trim().toLowerCase();
  if (!s) return 'default';
  return s.replace(/[-_](?:audit|review)(?=(?:[-_]v\d+|[-_]r\d+|[-_]recheck|[-_]retry)?$)/i, '');
}

function normalizeBaseStage(stage) {
  const norm = normalizeCollisionStage(stage);
  if (norm === 'default') return 'default';
  let cur = norm;
  while (true) {
    const next = cur.replace(/[-_](?:r\d+|recheck\d*|retry\d*|v\d+)$/i, '');
    if (next === cur) break;
    cur = next;
  }
  return cur || norm;
}

function matchAgentStepId(skill, stage) {
  const s = String(stage || '').trim().toLowerCase();
  if (!s) return null;
  if (skill === 'cooking-process-video') {
    if (/minitool|^step\s*[-_.]?\s*6\s*[-_.]?\s*5|^step65/.test(s)) return 'minitool';
    if (/(^|[-_.:/])(gate\s*1|plan|route|budget|phase\s*0|step\s*0|step\s*1)/.test(s)) return 'gate1_plan';
    if (/(^|[-_.:/])(gate\s*2|animatic|storyboard|comp|voice|narration|step\s*2)/.test(s)) return 'gate2_animatic';
    if (/(^|[-_.:/])(gate\s*3|hero|sample|trial|step\s*3)/.test(s)) return 'gate3_hero';
    if (/(^|[-_.:/])(gate\s*4|final|master|cover|title|step\s*4|step\s*5|step\s*6)/.test(s)) return 'gate4_final';
    return null;
  }
  if (skill === 'artifact-teardown-video') {
    if (/^step\s*[-_.]?\s*6\s*[-_.]?\s*5|^step65|minitool/.test(s)) return 'step65_minitool';
    if (/^phase\s*[-_.]?\s*0/.test(s)) return 'phase0';
    if (/^step\s*[-_.]?\s*1/.test(s) || /research|dimension|route/.test(s)) return 'step1';
    if (/provider/.test(s)) return 'phase0';
    if (/^step\s*[-_.]?\s*2/.test(s) || /model[-_]?3d|3d[-_]?model/.test(s)) return 'step2_3d';
    if (/^step\s*[-_.]?\s*3/.test(s) || /preview|animatic|keyframe|sample/.test(s)) return 'step3_pre';
    if (/^step\s*[-_.]?\s*4/.test(s) || /render|chunk/.test(s)) return 'step4_render';
    if (/^step\s*[-_.]?\s*5/.test(s) || /final|master|seam|music/.test(s)) return 'step5_master';
    if (/^step\s*[-_.]?\s*6|cover|title/.test(s)) return 'step6_cover';
    return null;
  }
  if (/^step\s*[-_.]?\s*5\s*[-_.]?\s*5|^step55|archival/.test(s)) return 'step55_archival';
  if (/^step\s*[-_.]?\s*6\s*[-_.]?\s*5|^step65|minitool/.test(s)) return 'step65_minitool';
  if (/wechat[-_]?photo|sticker|newspic/.test(s)) return 'wechat_photos';
  if (/^phase\s*[-_.]?\s*0/.test(s)) return 'phase0';
  if (/^step\s*[-_.]?\s*1\s*[-_.]?\s*5|^step\s*[-_.]?\s*1|route/.test(s)) return 'step1';
  if (/provider/.test(s)) return 'phase0';
  if (/^step\s*[-_.]?\s*2|narration|script|voice|tts/.test(s)) return 'step2_voice';
  if (/^step\s*[-_.]?\s*3|sample|visual|\b3d\b|3d[-_]|map|g?flow/.test(s)) return 'step3_samples';
  if (/^step\s*[-_.]?\s*4|^c\d+|chunk/.test(s)) return 'step4_chunks';
  if (/^step\s*[-_.]?\s*5|music|master/.test(s)) return 'step5_master';
  if (/^step\s*[-_.]?\s*6|title|cover/.test(s)) return 'step6_cover';
  if (/^step\s*[-_.]?\s*7|draft/.test(s)) return 'step7_drafts';
  return null;
}

function parseTimestampMs(raw) {
  if (!raw) return null;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

function dateKeyLocal(ms) {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function formatCompactTime(ms, refDateKey) {
  if (ms === null) return '';
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  if (refDateKey && dateKeyLocal(ms) === refDateKey) {
    return `${hh}:${mi}`;
  }
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function analyzeAgents(rawAgents) {
  const agents = Array.isArray(rawAgents) ? rawAgents : [];
  const items = agents.map((a, idx) => {
    const roleKind = classifyAgentRole(a);
    const famKey = String(a?.providerFamily || '').trim().toLowerCase();
    const rawState = String(a?.status || a?.state || '').trim().toLowerCase();
    const verdictRaw = String(a?.verdict || '').trim();
    const verdictUpper = verdictRaw.toUpperCase();
    const ts = parseTimestampMs(a?.updatedAt);
    return {
      raw: a,
      idx,
      roleKind,
      roleShort: roleShortLabel(roleKind),
      famKey,
      famDisplay: formatProviderFamily(a?.providerFamily),
      rawState,
      verdictRaw,
      verdictUpper,
      ts,
      collisionStage: normalizeCollisionStage(a?.stage),
      baseStage: normalizeBaseStage(a?.stage),
      dispatchId: String(a?.dispatchId || '').trim(),
      followUpOf: String(a?.followUpOf || '').trim(),
      isCollision: false,
      isResolvedBlock: false,
      isActiveBlock: false,
      isRunning: rawState === 'running' || rawState === 'working',
      statusText: '待推进',
      statusCls: 'wb-muted-text',
      noteText: '',
    };
  });

  // 同阶段同时存在执笔与盲审且厂商家族相同（非空非 other）才判定碰撞
  const byStage = new Map();
  for (const it of items) {
    if (!byStage.has(it.collisionStage)) byStage.set(it.collisionStage, []);
    byStage.get(it.collisionStage).push(it);
  }
  let hasCollision = false;
  for (const [, group] of byStage) {
    const writers = group.filter((x) => x.roleKind === 'writer' && x.famKey && x.famKey !== 'other');
    const reviewers = group.filter((x) => x.roleKind === 'reviewer' && x.famKey && x.famKey !== 'other');
    for (const w of writers) {
      for (const r of reviewers) {
        if (w.famKey === r.famKey) {
          w.isCollision = true;
          r.isCollision = true;
          hasCollision = true;
        }
      }
    }
  }

  // 构建 followUpOf 链并向上追溯所有被后续 PASS/APPROVED 化解的历史节点
  const parentByDispatch = new Map();
  for (const it of items) {
    if (it.dispatchId && it.followUpOf) {
      parentByDispatch.set(it.dispatchId, it.followUpOf);
    }
  }
  const resolvedDispatchIds = new Set();
  for (const it of items) {
    if (!PASS_VERDICTS.has(it.verdictUpper)) continue;
    let cur = it.followUpOf;
    const visited = new Set();
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      resolvedDispatchIds.add(cur);
      cur = parentByDispatch.get(cur) || '';
    }
  }

  const passedReviewers = items.filter((x) => x.roleKind === 'reviewer' && PASS_VERDICTS.has(x.verdictUpper));

  for (const it of items) {
    const isBlockVerdict = BLOCK_VERDICTS.has(it.verdictUpper);
    if (isBlockVerdict) {
      const resolvedByChain = Boolean(it.dispatchId && resolvedDispatchIds.has(it.dispatchId));
      const resolvedByStage = !resolvedByChain && it.baseStage !== 'default' && passedReviewers.some((later) => {
        if (later.idx === it.idx || later.baseStage !== it.baseStage) return false;
        if (later.ts !== null && it.ts !== null && later.ts !== it.ts) return later.ts > it.ts;
        return later.idx > it.idx;
      });
      if (resolvedByChain || resolvedByStage) {
        it.isResolvedBlock = true;
      } else {
        it.isActiveBlock = true;
      }
    }

    const isDoneState = it.rawState === 'completed' || it.rawState === 'done';
    const isLongVerdict = it.verdictRaw.length > 8;
    if (isLongVerdict) {
      it.noteText = it.verdictRaw;
    }

    if (it.isRunning) {
      it.statusText = '执行中';
      it.statusCls = 'wb-run';
    } else if (it.isActiveBlock) {
      it.statusText = '拦截';
      it.statusCls = 'wb-bad';
    } else if (it.isResolvedBlock) {
      it.statusText = '曾退修 · 已过';
      it.statusCls = 'wb-muted-text';
    } else if (PASS_VERDICTS.has(it.verdictUpper)) {
      it.statusText = '通过';
      it.statusCls = 'wb-pass';
    } else if (isLongVerdict) {
      if (isDoneState) {
        it.statusText = it.roleKind === 'writer' ? '已交稿' : '已完成';
        it.statusCls = 'wb-pass';
      } else {
        it.statusText = '待推进';
        it.statusCls = 'wb-muted-text';
      }
    } else if (it.verdictRaw) {
      it.statusText = it.verdictRaw;
      it.statusCls = isDoneState ? 'wb-pass' : '';
    } else if (isDoneState) {
      it.statusText = it.roleKind === 'writer' ? '已交稿' : '已完成';
      it.statusCls = 'wb-pass';
    } else {
      it.statusText = '待推进';
      it.statusCls = 'wb-muted-text';
    }
  }

  // 活跃项（执行中、未化解拦截、异构碰撞）置顶；其余按 updatedAt 倒序，平手按原下标倒序
  const sorted = [...items].sort((a, b) => {
    const aUrgent = a.isRunning || a.isActiveBlock || a.isCollision ? 1 : 0;
    const bUrgent = b.isRunning || b.isActiveBlock || b.isCollision ? 1 : 0;
    if (aUrgent !== bUrgent) return bUrgent - aUrgent;
    if (a.ts !== null && b.ts !== null && a.ts !== b.ts) return b.ts - a.ts;
    if (a.ts !== null && b.ts === null) return -1;
    if (a.ts === null && b.ts !== null) return 1;
    return b.idx - a.idx;
  });

  const writerFams = [...new Set(items.filter((x) => x.roleKind === 'writer' && x.famKey && x.famKey !== 'other').map((x) => x.famDisplay))];
  const reviewerFams = [...new Set(items.filter((x) => x.roleKind === 'reviewer' && x.famKey && x.famKey !== 'other').map((x) => x.famDisplay))];
  const maxTs = items.reduce((acc, x) => (x.ts !== null && (acc === null || x.ts > acc) ? x.ts : acc), null);
  const refDateKey = maxTs !== null ? dateKeyLocal(maxTs) : '';

  return { items: sorted, total: items.length, hasCollision, writerFams, reviewerFams, refDateKey };
}

export function renderAgentsBlock(project, isLoopback = false, options = {}) {
  const agents = Array.isArray(project?.agents) ? project.agents : [];
  if (agents.length === 0) {
    return `
      <div class="wb-right-section">
        <h3 class="wb-h3">跨厂商异构盲审</h3>
        <p class="wb-subtext">暂无已登记的子 Agent 审计记录。派发执笔、工程审 bot-3 或审美审 bot-4 后将自动核验 Provider 家族去重。</p>
      </div>
    `;
  }

  const analysis = analyzeAgents(agents);
  const summaryParts = [];
  if (analysis.writerFams.length > 0) summaryParts.push(`${escapeHtml(analysis.writerFams.join('/'))} 执笔`);
  if (analysis.reviewerFams.length > 0) summaryParts.push(`${escapeHtml(analysis.reviewerFams.join('/'))} 盲审`);
  if (analysis.hasCollision) {
    summaryParts.push('<span class="wb-bad">同厂商碰撞需核查</span>');
  } else if (analysis.writerFams.length > 0 || analysis.reviewerFams.length > 0) {
    summaryParts.push('<span class="wb-pass">异构合规</span>');
  }
  summaryParts.push(`共 ${analysis.total} 条`);

  const activeStep = options.activeStep || null;
  const activeStepId = activeStep?.id || '';
  const activeStepCode = options.activeStepCode || '';
  const filterMode = options.agentsFilter === 'step' ? 'step' : 'all';
  const historyOpen = Boolean(options.agentsHistoryOpen);

  const filtered = filterMode === 'step' && activeStepId
    ? analysis.items.filter((it) => matchAgentStepId(project?.skill, it.raw?.stage) === activeStepId)
    : analysis.items;

  const stepTabLabel = activeStepCode ? `当前工序 (${activeStepCode})` : '当前工序';

  const renderEntry = (it) => {
    const a = it.raw;
    const roleText = a.label || a.reelRole || a.role || '成员';
    const modelShort = formatCompactModel(a.model, a.agent);
    const effortText = String(a.effort || '').trim();
    const modelDisplay = effortText ? `${modelShort} (${effortText})` : modelShort;
    const fullModelTitle = [a.agent, a.model, a.effort].filter(Boolean).join(' · ');
    const timeText = formatCompactTime(it.ts, analysis.refDateKey);
    const vendorDisplay = it.famKey && it.famKey !== 'other' ? it.famDisplay : '';
    const modelChunk = vendorDisplay ? `${vendorDisplay} ${modelDisplay}` : modelDisplay;
    const metaText = [it.roleShort, modelChunk, timeText].filter(Boolean).join(' · ');

    const hasReport = isSafeRelDocPath(a.reportPath);
    const hasReview = isSafeRelDocPath(a.reviewPath);
    const docRefs = [
      hasReport ? { label: hasReview ? '稿件' : '', path: a.reportPath } : null,
      hasReview ? { label: hasReport ? '复检' : '', path: a.reviewPath } : null,
    ].filter(Boolean);

    const docsHtml = docRefs.map((d) => {
      const href = docUrlFor(project.slug, d.path);
      const fileName = String(d.path).split('/').pop() || d.path;
      return `
        <div class="wb-agent-doc-row">
          ${d.label ? `<span class="wb-agent-doc-tag">${escapeHtml(d.label)}</span>` : ''}
          <a class="wb-doc-link wb-agent-doc-link" href="${escapeHtml(href)}" target="_blank" rel="noopener" title="${escapeHtml(d.path)}">${escapeHtml(fileName)}</a>
          ${isLoopback ? `<button type="button" class="wb-inline-action" data-open-local-root="${escapeHtml(project.slug)}" data-open-local-path="${escapeHtml(d.path)}">打开</button>` : ''}
        </div>
      `;
    }).join('');

    const itemCls = [
      'wb-agent-item',
      it.isRunning ? 'is-running' : '',
      it.isActiveBlock ? 'is-blocked' : '',
      it.isCollision ? 'is-violation' : '',
    ].filter(Boolean).join(' ');

    return `
      <article class="${itemCls}">
        <div class="wb-agent-row-top">
          <span class="wb-agent-title">${escapeHtml(roleText)}</span>
          <span class="wb-agent-status ${it.statusCls}">${escapeHtml(it.statusText)}</span>
        </div>
        <div class="wb-agent-meta" title="${escapeHtml(fullModelTitle)}">${escapeHtml(metaText)}</div>
        ${it.noteText ? `<div class="wb-agent-note">${escapeHtml(it.noteText)}</div>` : ''}
        ${docsHtml}
      </article>
    `;
  };

  let bodyHtml = '';
  if (filtered.length === 0) {
    bodyHtml = `<p class="wb-subtext wb-agents-empty">当前工序暂无审计记录，可切回「全部最新」查看全部 ${analysis.total} 条。</p>`;
  } else {
    const visible = filtered.slice(0, 5);
    const rest = filtered.slice(5);
    bodyHtml = `
      <div class="wb-agents-list">
        ${visible.map(renderEntry).join('')}
      </div>
      ${rest.length > 0 ? `
        <details class="wb-details wb-agents-more" id="wbAgentsHistoryDetails" ${historyOpen ? 'open' : ''}>
          <summary>查看更早记录（其余 ${rest.length} 条）</summary>
          <div class="wb-agents-more-list">
            ${rest.map(renderEntry).join('')}
          </div>
        </details>
      ` : ''}
    `;
  }

  return `
    <div class="wb-right-section" id="wbAgentsSection">
      <div class="wb-agents-head">
        <h3 class="wb-h3" style="margin:0;">跨厂商异构盲审</h3>
        <div class="wb-seg wb-agents-seg" role="tablist" aria-label="筛选审计记录">
          <button type="button" class="wb-seg-item" role="tab" aria-selected="${filterMode === 'all'}" data-agents-filter="all">全部最新</button>
          <button type="button" class="wb-seg-item" role="tab" aria-selected="${filterMode === 'step'}" data-agents-filter="step">${escapeHtml(stepTabLabel)}</button>
        </div>
      </div>
      <p class="wb-agents-summary">${summaryParts.join(' · ')}</p>
      ${bodyHtml}
    </div>
  `;
}

export function renderRemoteBlock(project) {
  const r = project?.remote || {};
  const done = Number(r.framesDone || 0);
  const total = Number(r.totalFrames || 0);
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const ttsOk = r.services?.tts8000;
  const asrOk = r.services?.asr8001;
  const tail = Array.isArray(r.logTail) ? r.logTail.slice(-20).join('\n') : '';

  const shortHost = String(r.host || '远端算力节点').replace(/^[^@]+@/, '');
  return `
    <div class="wb-right-section" id="wbRemoteSection">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <h3 class="wb-h3" style="margin:0;">远端算力 ${escapeHtml(shortHost)}</h3>
        <button type="button" class="wb-btn-secondary" id="probeRemoteBtn">刷新探针</button>
      </div>
      <div class="wb-meter">
        <div class="wb-meter-head">
          <span>${escapeHtml(r.activeStage || '空闲')}</span>
          <span>${total > 0 ? `${done} / ${total} 帧 (${pct}%)` : '无在途帧任务'}</span>
        </div>
        <div class="wb-meter-track"><div class="wb-meter-fill" style="width:${pct}%;"></div></div>
      </div>
      <p class="wb-subtext" style="margin-top:8px;">
        TTS :8000 <span class="${ttsOk ? 'wb-pass' : ''}">${ttsOk ? '在线' : '未探测/离线'}</span> ·
        ASR :8001 <span class="${asrOk ? 'wb-pass' : ''}">${asrOk ? '在线' : '未探测/离线'}</span>
      </p>
      ${tail ? `<pre class="wb-log-tail">${escapeHtml(tail)}</pre>` : ''}
    </div>
  `;
}

export function bindProbeButton(rootEl, slug, onRefresh) {
  const probeBtn = rootEl?.querySelector('#probeRemoteBtn');
  if (!probeBtn) return;
  probeBtn.addEventListener('click', async () => {
    probeBtn.disabled = true;
    probeBtn.textContent = '探测中...';
    try {
      await apiProbeRemote(slug);
      showToast('远端探针已更新', 'ok');
      onRefresh();
    } catch (err) {
      showToast(`探针失败：${err.message}`, 'error');
    } finally {
      probeBtn.disabled = false;
      probeBtn.textContent = '刷新探针';
    }
  });
}

function renderMessagesBlock(project, uiState) {
  const rawMessages = Array.isArray(uiState.messagesBySlug?.[project.slug])
    ? uiState.messagesBySlug[project.slug]
    : (Array.isArray(project?.messages) ? project.messages : []);
  // 过滤无文本内容的纯工具调用噪音，避免刷屏空白气泡
  const messages = rawMessages.filter((m) => {
    const text = String(m?.text ?? m?.content ?? '').trim();
    if (m?.kind === 'tool' || m?.role === 'tool') return Boolean(text);
    return true;
  });
  const sessionId = project?.orca?.sessionId || '';
  const canSwitch = !project?.readOnlyLegacy;

  return `
    <div class="wb-right-section">
      <details class="wb-details" ${uiState.messagesOpen ? 'open' : ''} id="orcaMsgDetails">
        <summary>专属 Orca 会话消息流${sessionId ? '' : '（未绑定）'}</summary>
        <div class="wb-msg-list">
          ${messages.length > 0
            ? messages.map((m) => {
              const isErr = m.role === 'error' || m.kind === 'error';
              const isUser = m.role === 'user' || m.role === 'owner';
              const cls = isErr ? 'is-error' : (isUser ? 'is-user' : '');
              const roleLabel = isErr ? '异常中断' : (m.role || 'agent');
              return `
              <div class="wb-msg-item ${cls}">
                <div class="wb-msg-role">${escapeHtml(roleLabel)}${m.time ? ` · ${escapeHtml(m.time)}` : ''}</div>
                <div>${escapeHtml(m.text || m.content || '')}</div>
              </div>
            `;
            }).join('')
            : `<p class="wb-subtext">暂无消息记录。${sessionId ? '可点击下方刷新或直接发消息干预。' : '在片库立项后将自动绑定独立会话。'}</p>`}
        </div>
        <div class="wb-btn-row" style="margin-top:6px;">
          <input type="text" class="wb-input" id="directMsgInput" data-slug="${escapeHtml(project.slug)}" value="${escapeHtml(directMsgDrafts.get(project.slug) || '')}" placeholder="直接向本片专属会话发消息..." style="font-size:var(--wb-t-sm);padding:7px 10px;">
        </div>
        <div class="wb-btn-row">
          <button type="button" class="wb-btn-secondary" id="sendDirectMsgBtn" ${sessionId ? '' : 'disabled'}>发送消息</button>
          <button type="button" class="wb-btn-secondary" id="refreshMsgsBtn">同步消息</button>
        </div>
        ${canSwitch ? `
          <details class="wb-details wb-switch-inline" ${uiState.msgSwitchOpen ? 'open' : ''} id="msgSwitchDetails">
            <summary>更换主控模型接力续跑</summary>
            ${renderSwitchModelForm('msg', project, uiState, '用新模型接力续跑本片')}
          </details>
        ` : ''}
      </details>
    </div>
  `;
}

export function renderCockpit(container, project, uiState, callbacks) {
  if (!isActivePaneDrag) {
    document.body.classList.remove('is-resizing-panes');
  }
  if (!project) {
    container.innerHTML = `
      <div style="grid-column:1 / -1;padding:40px 24px;text-align:center;">
        <h2 class="wb-h2">暂无可展示的影片</h2>
        <p class="wb-subtext" style="margin-bottom:14px;">请前往「片库与新片立项」新建影片，或确认监控目录路径。</p>
        <button type="button" class="wb-btn-secondary" id="goSlateBtn">前往片库与新片立项</button>
      </div>
    `;
    container.querySelector('#goSlateBtn')?.addEventListener('click', () => callbacks.onModeChange('slate'));
    return;
  }

  const steps = buildSteps(project);
  const gates = Array.isArray(project?.pendingGates) ? project.pendingGates : [];
  let activeStep = steps.find((s) => s.id === uiState.activeStepId);
  if (!activeStep) {
    // 优先选存在真实对应 pendingGates 的待拍板步骤，否则优先选有可播放媒体的步骤，避免落入空封面页
    const gatedStep = steps.find((s) => s.status === 'needs_user' && s.gateScope && gates.some((g) => g.scope === s.gateScope));
    const hasVideos = Array.isArray(project?.cabinets?.videos) && project.cabinets.videos.length > 0;
    const mediaStep = steps.find((s) => s.primaryMedia)
      || (hasVideos ? steps.find((s) => ['single', 'frame', 'ruler'].includes(String(s.defaultLens || '').toLowerCase())) : null);
    activeStep = gatedStep || mediaStep || steps[0];
    uiState.activeStepId = activeStep?.id || '';
  }
  const activeGate = findActiveGate(project, activeStep);
  const draftKey = activeGate ? `${project.slug}:${activeGate.gateId}` : '';
  const activeDraft = draftKey ? (gateDrafts.get(draftKey) || null) : null;
  // 重绘前记录输入框草稿、焦点与选区，避免 SSE 刷新打断正在输入的打回意见或会话消息
  const prevActive = document.activeElement;
  const restoreNoteFocus = prevActive?.id === 'gateNote'
    ? { start: prevActive.selectionStart, end: prevActive.selectionEnd }
    : null;
  const prevDirectInput = container.querySelector('#directMsgInput');
  if (prevDirectInput?.dataset?.slug) {
    if (prevDirectInput.value) directMsgDrafts.set(prevDirectInput.dataset.slug, prevDirectInput.value);
    else directMsgDrafts.delete(prevDirectInput.dataset.slug);
  }
  const restoreDirectMsgFocus = prevActive?.id === 'directMsgInput' && prevDirectInput?.dataset?.slug === project.slug
    ? { start: prevActive.selectionStart, end: prevActive.selectionEnd }
    : null;
  const prevDirectComposer = container.querySelector('#directComposerText');
  if (prevDirectComposer && container?.dataset?.activeSlug) {
    if (prevDirectComposer.value) directComposerDrafts.set(container.dataset.activeSlug, prevDirectComposer.value);
    else directComposerDrafts.delete(container.dataset.activeSlug);
  }
  const restoreInputFocusId = ['directComposerText', 'sessionRetryPrompt', 'idleStallPrompt', 'alertSwitchNote', 'msgSwitchNote'].includes(prevActive?.id)
    ? { id: prevActive.id, start: prevActive.selectionStart, end: prevActive.selectionEnd }
    : null;

  const spineSteps = steps.filter((s) => s.group !== 'branch');
  const branchSteps = steps.filter((s) => s.group === 'branch');
  const doneSpineCount = spineSteps.filter((s) => ['done', 'ready', 'approved', 'delivered'].includes(s.status)).length;
  const spinePct = spineSteps.length > 0 ? Math.round((doneSpineCount / spineSteps.length) * 100) : 0;
  const hasGatedSpine = spineSteps.some((s) => s.status === 'needs_user');
  const hasGatedBranch = branchSteps.some((s) => s.status === 'needs_user');
  const readyBranchCount = branchSteps.filter((s) => ['done', 'ready', 'approved', 'delivered'].includes(s.status)).length;
  const branchDetailsOpen = hasGatedBranch || uiState.branchesOpen !== false;

  const renderStepItems = (list, isBranch = false) => list.map((s, idx) => {
    const disp = formatStepDisplay(s, idx, isBranch);
    return `
    <li>
      <button type="button" class="wb-step-btn ${stepClass(s.status)}" ${s.id === activeStep?.id ? 'aria-current="step"' : ''} data-step-id="${escapeHtml(s.id)}" title="${escapeHtml(s.label)}">
        <span class="wb-step-code">${escapeHtml(disp.code)}</span>
        <span class="wb-step-label">${escapeHtml(disp.title)}</span>
        <span class="wb-state-word">${escapeHtml(statusLabel(s.status))}</span>
      </button>
    </li>
  `;
  }).join('');

  const bgColorRaw = project?.colors?.background || '默认底色';
  const colorDotHtml = isValidHexColor(bgColorRaw)
    ? `<span class="wb-color-dot" style="background:${escapeHtml(bgColorRaw)};"></span>`
    : '';
  const registered=project?.usage?.registry?.rows?.findLast(r=>r.role==="项目经理" && r.status!=="observed" && r.short);
  const sessionText = registered ? "原生主控 "+registered.short : project?.orca?.sessionId ? `会话 ${String(project.orca.sessionId).slice(-8)}` : '未绑定会话';

  const profileSwitch = project.profiles?.['16x9'] && project.profiles?.['9x16']
    ? `
      <div class="wb-profile-box">
        <div class="wb-seg" role="tablist" aria-label="切换审片画幅" style="width:100%;">
          <button type="button" class="wb-seg-item" style="flex:1;" role="tab" aria-selected="${uiState.aspect !== '16x9'}" data-aspect="9x16">9:16 竖屏</button>
          <button type="button" class="wb-seg-item" style="flex:1;" role="tab" aria-selected="${uiState.aspect === '16x9'}" data-aspect="16x9">16:9 横屏</button>
        </div>
      </div>
    `
    : '';

  const legacyActionsHtml = project.readOnlyLegacy
    ? `
      <div class="wb-legacy-box">
        <div class="wb-subtext" style="margin-bottom:6px;">旧片只读单补（独立目录执行）</div>
        <div class="wb-btn-row">
          <button type="button" class="wb-btn-secondary" data-supplement="archival">单补老照片短片</button>
          <button type="button" class="wb-btn-secondary" data-supplement="minitool">单补小工具</button>
        </div>
      </div>
    `
    : '';

  const fullTitle = String(project.title || project.slug || '');
  // 每次渲染都同步写入当前持久化栏宽，避免 SSE 自动刷新重置拖拽结果
  const curLeftW = Number(uiState.leftPaneWidth) || DEFAULT_LEFT_W;
  const curRightW = Number(uiState.rightPaneWidth) || DEFAULT_RIGHT_W;
  container.style.setProperty('--wb-left-w', `${curLeftW}px`);
  container.style.setProperty('--wb-right-w', `${curRightW}px`);

  const activeStepIdx = Math.max(0, steps.findIndex((s) => s.id === activeStep?.id));
  const activeStepDisp = activeStep ? formatStepDisplay(activeStep, activeStepIdx, activeStep.group === 'branch') : null;

  // 同项目重绘（SSE 刷新或筛选切换）时保留左右侧栏及历史抽屉滚动位置
  const sameProjectRender = container?.dataset?.activeSlug === project.slug;
  const prevLeftScroll = sameProjectRender ? (container.querySelector('.wb-left-scroll')?.scrollTop || 0) : 0;
  const prevRightScroll = sameProjectRender ? (container.querySelector('.wb-pane-right')?.scrollTop || 0) : 0;
  const prevMoreScroll = sameProjectRender ? (container.querySelector('.wb-agents-more-list')?.scrollTop || 0) : 0;
  if (container?.dataset) container.dataset.activeSlug = project.slug;

  container.innerHTML = `
    <aside class="wb-pane-left" aria-label="影片工序与分叉交付轨">
      <div class="wb-left-header">
        <h2 class="wb-film-title" title="《${escapeHtml(fullTitle)}》">《${escapeHtml(fullTitle)}》</h2>
        <div class="wb-meta-tags">
          <span class="wb-meta-tag">${escapeHtml(skillLabel(project.skill))}</span>
          <span class="wb-meta-tag is-nowrap">${colorDotHtml}${escapeHtml(bgColorRaw)}</span>
          <span class="wb-meta-tag is-nowrap">${escapeHtml(sessionText)}</span>
          ${project.sessionAlert?.state === 'stalled_error'
            ? `<span class="wb-meta-tag is-nowrap is-alert">会话中断</span>`
            : project.sessionAlert?.state === 'retrying'
              ? `<span class="wb-meta-tag is-nowrap is-retrying">自动重试中</span>`
              : project.isBlockedPause
                ? `<span class="wb-meta-tag is-nowrap is-retrying">暂停待解封</span>`
                : (!project.pendingGatesCount && project.idleStall)
                  ? `<span class="wb-meta-tag is-nowrap is-retrying">停步待指示</span>`
                  : ''}
        </div>
        <div class="wb-spine-progress">
          <div class="wb-spine-progress-head">
            <span>主轴进度 ${doneSpineCount} / ${spineSteps.length}</span>
            <span class="${hasGatedSpine ? 'wb-warn' : (spinePct === 100 ? 'wb-pass' : '')}">${hasGatedSpine ? '当前待拍板' : (spinePct === 100 ? '全部完成' : `${spinePct}%`)}</span>
          </div>
          <div class="wb-spine-track"><div class="wb-spine-fill ${hasGatedSpine ? 'is-amber' : (spinePct === 100 ? 'is-green' : '')}" style="width:${spinePct}%;"></div></div>
        </div>
        ${profileSwitch}
      </div>
      <div class="wb-left-scroll">
        <div class="wb-track-group-title">主轴制作工序</div>
        <ul class="wb-step-list">${renderStepItems(spineSteps, false)}</ul>
        ${branchSteps.length > 0 ? `
          <details class="wb-branch-details" id="wbBranchDetails" ${branchDetailsOpen ? 'open' : ''}>
            <summary class="wb-branch-summary">
              <span>并行交付支线</span>
              <span class="wb-branch-count ${hasGatedBranch ? 'wb-warn' : ''}">${hasGatedBranch ? '待拍板 · ' : ''}已就绪 ${readyBranchCount} / ${branchSteps.length}</span>
            </summary>
            <ul class="wb-step-list">${renderStepItems(branchSteps, true)}</ul>
          </details>
        ` : ''}
        ${legacyActionsHtml}
      </div>
    </aside>

    <div class="wb-splitter" id="wbSplitterLeft" role="separator" aria-orientation="vertical" aria-label="拖拽调整左栏宽度" tabindex="0" title="拖拽调整左栏宽度（双击恢复默认）"></div>

    <div class="wb-pane-stage" id="inspectorMount"></div>

    <div class="wb-splitter" id="wbSplitterRight" role="separator" aria-orientation="vertical" aria-label="拖拽调整右栏宽度" tabindex="0" title="拖拽调整右栏宽度（双击恢复默认）"></div>

    <aside class="wb-pane-right" aria-label="门禁拍板与运行透视">
      ${renderSessionAlertPanel(project, uiState)}
      ${renderGatePanel(project, activeGate, activeDraft, Boolean(uiState.isLoopback))}
      ${renderUsage(project.usage, sameProjectRender ? container : null)}
      ${renderAgentsBlock(project, Boolean(uiState.isLoopback), {
        activeStep,
        activeStepCode: activeStepDisp?.code || '',
        agentsFilter: uiState.agentsFilter || 'all',
        agentsHistoryOpen: Boolean(uiState.agentsHistoryOpen),
      })}
      ${renderRemoteBlock(project)}
      ${renderBudgetBlock(project)}
      ${uiState.isLoopback || !project.usage ? renderMessagesBlock(project, uiState) : ''}
    </aside>
  `;

  bindUsage(container.querySelector('#wbUsage'), project.slug, callbacks.onRefresh);
  if (prevLeftScroll > 0) {
    const el = container.querySelector('.wb-left-scroll');
    if (el) el.scrollTop = prevLeftScroll;
  }
  if (prevRightScroll > 0) {
    const el = container.querySelector('.wb-pane-right');
    if (el) el.scrollTop = prevRightScroll;
  }
  if (prevMoreScroll > 0) {
    const el = container.querySelector('.wb-agents-more-list');
    if (el) el.scrollTop = prevMoreScroll;
  }

  // 绑定双分隔条拖拽调宽（Pointer Events + 双击复位 + 方向键微调）
  const getLiveWidths = () => ({
    left: Number(uiState.leftPaneWidth) || DEFAULT_LEFT_W,
    right: Number(uiState.rightPaneWidth) || DEFAULT_RIGHT_W,
  });
  const onLiveWidths = (next) => callbacks.onPaneWidthsLive?.(next);
  const onCommitWidths = (next) => callbacks.onPaneWidthsChange?.(next);
  const onResizeEnd = (next) => callbacks.onPaneResizeEnd?.(next);
  bindPaneSplitter(container.querySelector('#wbSplitterLeft'), container, 'left', getLiveWidths, onLiveWidths, onCommitWidths, onResizeEnd);
  bindPaneSplitter(container.querySelector('#wbSplitterRight'), container, 'right', getLiveWidths, onLiveWidths, onCommitWidths, onResizeEnd);

  // 记忆并行交付支线折叠状态（若有支线待拍板则保持展开提示）
  const branchDetailsEl = container.querySelector('#wbBranchDetails');
  if (branchDetailsEl) {
    branchDetailsEl.addEventListener('toggle', () => {
      if (!hasGatedBranch) callbacks.onBranchesToggle?.(branchDetailsEl.open);
    });
  }

  // 渲染中央暗房舞台
  container.classList.toggle('is-focus-canvas', Boolean(uiState.focusCanvas));
  const inspectorMount = container.querySelector('#inspectorMount');
  renderInspector(inspectorMount, project, activeStep, uiState, callbacks, activeGate);

  // 绑定左栏步骤切换
  container.querySelectorAll('[data-step-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = steps.find((s) => s.id === btn.dataset.stepId);
      callbacks.onStepSelect(btn.dataset.stepId, normalizeLens(target?.defaultLens || 'single'));
    });
  });

  // 绑定烹饪双画幅切换
  container.querySelectorAll('[data-aspect]').forEach((btn) => {
    btn.addEventListener('click', () => callbacks.onAspectChange(btn.dataset.aspect));
  });

  // 绑定历史旧片单补快捷入口
  container.querySelectorAll('[data-supplement]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const kind = btn.dataset.supplement;
      btn.disabled = true;
      try {
        await apiLaunchProject({
          skill: project.skill || 'scenic-history-video',
          brief: `为历史旧片《${project.title || project.slug}》独立单补${kind === 'archival' ? '老照片短片' : '小红书互动小工具'}`,
          mode: 'pm',
          hostId: 'antigravity',
          modelId: 'default',
          options: {
            supplementForLegacySlug: project.slug,
            supplementKind: kind,
          },
        });
        showToast(`已发起 ${project.slug} 独立${kind === 'archival' ? '老照片短片' : '小工具'}单补任务`, 'ok');
        callbacks.onRefresh();
      } catch (err) {
        showToast(`单补失败：${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  // 绑定门禁产物「舞台检视」与全局「本地应用」按钮
  const gateArtifacts = activeGate ? normalizeGateArtifacts(project, activeGate) : [];
  container.querySelectorAll('[data-preview-artifact-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const art = gateArtifacts[Number(btn.dataset.previewArtifactIdx)];
      if (!art) return;
      const mUrl = art.url || mediaUrlFor({ root: art.root, relPath: art.relPath });
      callbacks.onPreviewMedia({
        root: art.root,
        relPath: art.relPath,
        name: art.label,
        label: art.label,
        url: mUrl,
      });
    });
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

  // 绑定右栏拍板批准与打回
  const approveBtn = container.querySelector('#gateApproveBtn');
  const rejectBtn = container.querySelector('#gateRejectBtn');
  const noteInput = container.querySelector('#gateNote');
  const fbEl = container.querySelector('#gateFeedback');
  const gateComposerId = activeGate ? `gate-${activeGate.gateId}` : '';
  const rerenderSelf = () => renderCockpit(container, project, uiState, callbacks);

  const showGateFb = (msg, type = 'ok') => {
    if (!fbEl) return;
    fbEl.textContent = msg;
    fbEl.classList.remove('wb-hidden', 'is-error', 'is-warn');
    if (type === 'error') fbEl.classList.add('is-error');
    if (type === 'warn') fbEl.classList.add('is-warn');
  };

  const clearGateFb = (onlyWarn = false) => {
    if (!fbEl) return;
    if (onlyWarn && !fbEl.classList.contains('is-warn')) return;
    fbEl.textContent = '';
    fbEl.classList.add('wb-hidden');
    fbEl.classList.remove('is-warn', 'is-error');
  };

  const radioNameForGate = activeGate?.kind === 'provider_selection'
    ? 'wbGateModel'
    : activeGate?.kind === 'route_selection'
      ? 'wbGateRoute'
      : '';
  const issue = container.querySelector('#wbIssue');
  const saveGateDraft = () => {
    if (!draftKey) return;
    const picked = radioNameForGate
      ? (container.querySelector(`input[name="${radioNameForGate}"]:checked`)?.value ?? null)
      : null;
    gateDrafts.set(draftKey, { note: noteInput?.value ?? '', issueId: issue?.value, choice: picked });
  };

  issue?.addEventListener('input', saveGateDraft);
  if (activeGate && radioNameForGate) {
    container.querySelectorAll(`input[name="${radioNameForGate}"]`).forEach((radio) => {
      radio.addEventListener('change', () => {
        const isCustom = radio.value === '__custom__';
        if (approveBtn) approveBtn.textContent = gateApproveLabel(activeGate.kind, isCustom);
        if (noteInput) noteInput.placeholder = gateNotePlaceholder(activeGate.kind, isCustom);
        saveGateDraft();
        // 切换任一单选项时都清除旧警告或错误提示，避免残留上一选项的状态反馈
        clearGateFb(false);
        if (isCustom) {
          noteInput?.focus();
        }
      });
    });
  }
  if (activeGate && noteInput) {
    noteInput.addEventListener('input', () => {
      if (approveBtn && activeGate.kind === 'blocked_resolution') {
        const canonicalLabel = activeGate.canonicalApproveText || canonicalApproveFallback(activeGate.scope);
        approveBtn.textContent = noteInput.value.trim() ? '按输入指令解除暂停并推进' : canonicalLabel;
      } else if (approveBtn && isPlainConfirmGateKind(activeGate.kind)) {
        const canonicalLabel = activeGate.canonicalApproveText || canonicalApproveFallback(activeGate.scope);
        approveBtn.textContent = noteInput.value.trim() ? '按输入要求确认推进' : canonicalLabel;
      }
      saveGateDraft();
      if (noteInput.value.trim()) clearGateFb(true);
    });
    if (restoreNoteFocus) {
      noteInput.focus();
      try {
        noteInput.setSelectionRange(restoreNoteFocus.start, restoreNoteFocus.end);
      } catch {
        // 忽略不支持光标恢复的环境异常
      }
    }
  }

  if (activeGate && gateComposerId) {
    bindAttachmentComposer({
      rootEl: container,
      composerId: gateComposerId,
      project,
      uiState,
      textareaEl: noteInput,
      dropZoneEl: container.querySelector('#gateComposerZone'),
      onChange: rerenderSelf,
    });
  }

  // 绑定轻量「发消息 / 传图给主控」入口与折叠抽屉记忆
  const directDrawerEl = container.querySelector('#wbDirectMsgDetails');
  if (directDrawerEl) {
    directDrawerEl.addEventListener('toggle', () => {
      directDrawerOpen.set(project.slug, directDrawerEl.open);
    });
  }
  const directComposerTextEl = container.querySelector('#directComposerText');
  if (directComposerTextEl) {
    directComposerTextEl.addEventListener('input', () => {
      if (directComposerTextEl.value) directComposerDrafts.set(project.slug, directComposerTextEl.value);
      else directComposerDrafts.delete(project.slug);
    });
    bindAttachmentComposer({
      rootEl: container,
      composerId: 'direct',
      project,
      uiState,
      textareaEl: directComposerTextEl,
      dropZoneEl: container.querySelector('#directComposerZone'),
      onChange: rerenderSelf,
    });
  }
  const directComposerSendBtn = container.querySelector('#directComposerSendBtn');
  if (directComposerSendBtn) {
    const directFb = container.querySelector('#directComposerFeedback');
    const showDirectFb = (msg, kind = 'ok') => {
      if (!directFb) return;
      directFb.textContent = msg;
      directFb.classList.remove('wb-hidden', 'is-error', 'is-warn');
      if (kind === 'error') directFb.classList.add('is-error');
      if (kind === 'warn') directFb.classList.add('is-warn');
    };
    directComposerSendBtn.addEventListener('click', async () => {
      const txt = directComposerTextEl?.value?.trim() || '';
      const attItems = getDraftAttachments(project.slug, 'direct');
      if (!txt && attItems.length === 0) {
        showDirectFb('请输入消息或先附带当前帧/文件', 'warn');
        directComposerTextEl?.focus();
        return;
      }
      directComposerSendBtn.disabled = true;
      try {
        const res = await apiSendSessionMessage(project.slug, {
          text: txt,
          attachments: toAttachmentPayload(attItems),
        });
        directComposerDrafts.delete(project.slug);
        clearDraftAttachments(project.slug, 'direct');
        if (directComposerTextEl) directComposerTextEl.value = '';
        const countNote = res.sentAttachmentsCount > 0 ? `（含 ${res.sentAttachmentsCount} 个附件）` : '';
        showDirectFb(`已发送至主控会话${countNote}`, 'ok');
        showToast(`已发送至主控${countNote}`, 'ok');
        rerenderSelf();
      } catch (err) {
        showDirectFb(`发送失败：${err.message}`, 'error');
      } finally {
        directComposerSendBtn.disabled = false;
      }
    });
  }

  if (approveBtn && activeGate) {
    approveBtn.addEventListener('click', async () => {
      const note = noteInput?.value?.trim() || '';
      const gateAttItems = getDraftAttachments(project.slug, gateComposerId);
      const payload = {
        version: activeGate.version, reviewId: activeGate.reviewId, issueId: issue?.value.trim() || activeGate.scope,
        gateId: activeGate.gateId,
        scope: activeGate.scope,
        note,
        signature: activeGate.signature,
        ...(gateAttItems.length > 0 ? { attachments: toAttachmentPayload(gateAttItems) } : {}),
      };
      if (activeGate.kind === 'provider_selection') {
        const pickedVal = container.querySelector('input[name="wbGateModel"]:checked')?.value || '__custom__';
        payload.action = 'select_option';
        if (pickedVal === '__custom__') {
          if (!note && gateAttItems.length === 0) {
            showGateFb('选择「自定义指定」时请先在输入框填写具体方案', 'warn');
            noteInput?.focus();
            return;
          }
          // 自定义模式不附带预设模型字段，避免向会话投递冲突指令
          payload.customMode = true;
        } else {
          payload.selectedModel = activeGate.candidateModels?.[Number(pickedVal)];
        }
      } else if (activeGate.kind === 'route_selection') {
        const pickedVal = container.querySelector('input[name="wbGateRoute"]:checked')?.value || '__custom__';
        payload.action = 'select_option';
        if (pickedVal === '__custom__') {
          if (!note && gateAttItems.length === 0) {
            showGateFb('选择「自定义指定」时请先在输入框填写具体方案', 'warn');
            noteInput?.focus();
            return;
          }
          payload.customMode = true;
        } else {
          payload.selectedOption = pickedVal;
        }
      } else if (activeGate.kind === 'blocked_resolution') {
        payload.action = 'unblock';
      } else if (activeGate.kind === 'browser_handoff') {
        payload.action = 'resume_handoff';
      } else {
        payload.action = 'approve';
        payload.decisionText = activeGate.canonicalApproveText || canonicalApproveFallback(activeGate.scope);
      }
      approveBtn.disabled = true;
      try {
        await apiDecideGate(project.slug, payload);
        if (draftKey) gateDrafts.delete(draftKey);
        if (gateComposerId) clearDraftAttachments(project.slug, gateComposerId);
        const okMsg = activeGate.kind === 'blocked_resolution'
          ? '已发送解封指令并通知专属会话继续推进'
          : '已完成落签并通知专属会话推进下一步';
        showGateFb(okMsg, 'ok');
        showToast(activeGate.kind === 'blocked_resolution' ? '已解除暂停' : '门禁已拍板', 'ok');
        callbacks.onRefresh();
      } catch (err) {
        showGateFb(`操作失败：${err.message}`, 'error');
      } finally {
        approveBtn.disabled = false;
      }
    });
  }

  if (rejectBtn && activeGate) {
    rejectBtn.addEventListener('click', async () => {
      const note = noteInput?.value?.trim() || '';
      const gateAttItems = getDraftAttachments(project.slug, gateComposerId);
      if (!note && gateAttItems.length === 0) {
        showGateFb('打回返修必须填写镜号或具体修改意见，或附带当前画布帧/截图', 'warn');
        noteInput?.focus();
        return;
      }
      rejectBtn.disabled = true;
      try {
        await apiDecideGate(project.slug, {
          version: activeGate.version, reviewId: activeGate.reviewId, issueId: issue?.value.trim() || activeGate.scope,
        gateId: activeGate.gateId,
          scope: activeGate.scope,
          action: 'reject',
          signature: activeGate.signature || null,
          note,
          ...(gateAttItems.length > 0 ? { attachments: toAttachmentPayload(gateAttItems) } : {}),
        });
        if (draftKey) gateDrafts.delete(draftKey);
        if (gateComposerId) clearDraftAttachments(project.slug, gateComposerId);
        showGateFb('已记录返修意见并投递至专属会话', 'warn');
        showToast('已打回返修', 'ok');
        callbacks.onRefresh();
      } catch (err) {
        showGateFb(`打回失败：${err.message}`, 'error');
      } finally {
        rejectBtn.disabled = false;
      }
    });
  }

  // 绑定异常恢复卡（自动重试开关、手动唤醒原会话、换模型接力续跑）
  const alertFbEl = container.querySelector('#sessionAlertFeedback');
  const showAlertFb = (msg, type = 'ok') => {
    if (!alertFbEl) return;
    alertFbEl.textContent = msg;
    alertFbEl.classList.remove('wb-hidden', 'is-error', 'is-warn');
    if (type === 'error') alertFbEl.classList.add('is-error');
    if (type === 'warn') alertFbEl.classList.add('is-warn');
  };

  const autoRetryToggle = container.querySelector('#autoRetryBusyToggle');
  if (autoRetryToggle) {
    autoRetryToggle.addEventListener('change', async () => {
      const nextVal = Boolean(autoRetryToggle.checked);
      autoRetryToggle.disabled = true;
      try {
        await apiUpdateRecoverySettings({ autoRetryBusy: nextVal });
        if (uiState.bootstrap) {
          uiState.bootstrap.recoverySettings = { autoRetryBusy: nextVal, maxAutoRetries: 2 };
        }
        showToast(nextVal ? '已开启服务繁忙自动退避重试' : '已关闭自动重试，异常将直接提醒', 'ok');
        callbacks.onRefresh();
      } catch (err) {
        autoRetryToggle.checked = !nextVal;
        showAlertFb(`更新自动重试偏好失败：${err.message}`, 'error');
      } finally {
        autoRetryToggle.disabled = false;
      }
    });
  }

  const retryPromptInp = container.querySelector('#sessionRetryPrompt');
  if (retryPromptInp) {
    retryPromptInp.addEventListener('input', () => {
      retryPromptDrafts.set(project.slug, retryPromptInp.value);
    });
  }
  const retryBtn = container.querySelector('#sessionRetryBtn');
  if (retryBtn) {
    retryBtn.addEventListener('click', async () => {
      const promptText = retryPromptInp?.value?.trim() || '继续';
      retryBtn.disabled = true;
      try {
        await apiRetrySession(project.slug, promptText);
        retryPromptDrafts.delete(project.slug);
        showAlertFb('已发送唤醒指令至原主控会话', 'ok');
        showToast('已唤醒原会话', 'ok');
        callbacks.onRefresh();
      } catch (err) {
        showAlertFb(`唤醒失败：${err.message}`, 'error');
        showToast(`唤醒失败：${err.message}`, 'error');
      } finally {
        retryBtn.disabled = false;
      }
    });
  }

  // 绑定无门禁孤儿停机提醒卡
  const idleStallInp = container.querySelector('#idleStallPrompt');
  const idleStallBtn = container.querySelector('#idleStallSubmitBtn');
  const idleStallFb = container.querySelector('#idleStallFeedback');
  if (idleStallInp) {
    idleStallInp.addEventListener('input', () => {
      if (idleStallInp.value) idleStallDrafts.set(project.slug, idleStallInp.value);
      else idleStallDrafts.delete(project.slug);
    });
  }
  if (idleStallBtn) {
    idleStallBtn.addEventListener('click', async () => {
      const promptText = idleStallInp?.value?.trim() || DEFAULT_IDLE_STALL_PROMPT;
      idleStallBtn.disabled = true;
      try {
        await apiRetrySession(project.slug, promptText);
        idleStallDrafts.delete(project.slug);
        if (idleStallFb) {
          idleStallFb.textContent = '已发送指令并要求主控挂出下一步门禁';
          idleStallFb.classList.remove('wb-hidden', 'is-error', 'is-warn');
        }
        showToast('已唤醒主控继续推进', 'ok');
        callbacks.onRefresh();
      } catch (err) {
        if (idleStallFb) {
          idleStallFb.textContent = `发送失败：${err.message}`;
          idleStallFb.classList.remove('wb-hidden', 'is-warn');
          idleStallFb.classList.add('is-error');
        }
        showToast(`发送失败：${err.message}`, 'error');
      } finally {
        idleStallBtn.disabled = false;
      }
    });
  }

  bindSwitchModelForm(container, 'alert', project, uiState, callbacks, showAlertFb);
  bindSwitchModelForm(container, 'msg', project, uiState, callbacks, null);
  const msgSwitchDetails = container.querySelector('#msgSwitchDetails');
  if (msgSwitchDetails) {
    msgSwitchDetails.addEventListener('toggle', () => callbacks.onMsgSwitchToggle?.(msgSwitchDetails.open));
  }
  if (restoreInputFocusId) {
    const el = container.querySelector(`#${restoreInputFocusId.id}`);
    if (el) {
      el.focus();
      try {
        el.setSelectionRange(restoreInputFocusId.start, restoreInputFocusId.end);
      } catch {
        // 忽略不支持光标恢复的环境异常
      }
    }
  }

  // 绑定跨厂商异构盲审筛选分段控制器与更早记录折叠记忆
  container.querySelectorAll('[data-agents-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      callbacks.onAgentsFilterChange?.(btn.dataset.agentsFilter === 'step' ? 'step' : 'all');
    });
  });
  const agentsHistoryEl = container.querySelector('#wbAgentsHistoryDetails');
  if (agentsHistoryEl) {
    agentsHistoryEl.addEventListener('toggle', () => {
      callbacks.onAgentsHistoryToggle?.(agentsHistoryEl.open);
    });
  }

  // 绑定手动刷新远端探针
  bindProbeButton(container, project.slug, callbacks.onRefresh);

  // 绑定专属会话折叠状态、刷新与直发消息
  const detailsEl = container.querySelector('#orcaMsgDetails');
  if (detailsEl) {
    detailsEl.addEventListener('toggle', () => callbacks.onMessagesToggle(detailsEl.open));
  }
  const refreshMsgsBtn = container.querySelector('#refreshMsgsBtn');
  if (refreshMsgsBtn) {
    refreshMsgsBtn.addEventListener('click', async () => {
      try {
        const res = await apiProjectMessages(project.slug);
        callbacks.onMessagesLoaded(project.slug, res.messages || []);
      } catch (err) {
        showToast(`拉取消息失败：${err.message}`, 'error');
      }
    });
  }
  const directMsgInput = container.querySelector('#directMsgInput');
  if (directMsgInput) {
    directMsgInput.addEventListener('input', () => {
      if (directMsgInput.value) directMsgDrafts.set(project.slug, directMsgInput.value);
      else directMsgDrafts.delete(project.slug);
    });
    if (restoreDirectMsgFocus) {
      directMsgInput.focus();
      try {
        directMsgInput.setSelectionRange(restoreDirectMsgFocus.start, restoreDirectMsgFocus.end);
      } catch {
        // 忽略不支持光标恢复的环境异常
      }
    }
  }
  const sendMsgBtn = container.querySelector('#sendDirectMsgBtn');
  if (sendMsgBtn) {
    sendMsgBtn.addEventListener('click', async () => {
      const inp = container.querySelector('#directMsgInput');
      const txt = inp?.value?.trim() || '';
      if (!txt) return;
      sendMsgBtn.disabled = true;
      try {
        await apiSendMessage(project.slug, txt);
        directMsgDrafts.delete(project.slug);
        if (inp) inp.value = '';
        showToast('已发送至专属 Orca 会话', 'ok');
        const res = await apiProjectMessages(project.slug);
        callbacks.onMessagesLoaded(project.slug, res.messages || []);
      } catch (err) {
        showToast(`发送失败：${err.message}`, 'error');
      } finally {
        sendMsgBtn.disabled = false;
      }
    });
  }
}
