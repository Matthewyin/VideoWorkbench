// 审片驾驶舱视图（左栏工序树 + 中栏暗房舞台 + 右栏唯一拍板与异构透视）
import {
  escapeHtml,
  statusLabel,
  statusClass,
  skillLabel,
  apiDecideGate,
  apiProbeRemote,
  apiSendMessage,
  apiProjectMessages,
  apiLaunchProject,
  apiOpenLocal,
  docUrlFor,
  mediaUrlFor,
  isDocPath,
  isMediaPath,
  showToast,
} from './api.mjs';
import { renderInspector, normalizeLens } from './inspector.mjs';

// 暂存各门禁正在编辑的意见与选项草稿，以及专属会话输入框草稿，防止 SSE 重绘冲刷用户输入
const gateDrafts = new Map();
const directMsgDrafts = new Map();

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
    && kind !== 'external_qr';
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
    const isDoc = rel && isSafeRelDocPath(rel);
    const isMedia = !isDoc && rel && isMediaPath(rel) && !rel.startsWith('/') && !rel.split('/').includes('..');
    if (isDoc) {
      const href = docUrlFor(art.root, rel);
      return `
        <li class="wb-artifact-item">
          <a class="wb-doc-link wb-artifact-name" href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(art.label)}</a>
          ${isLoopback ? `<span class="wb-artifact-actions"><button type="button" class="wb-inline-action" data-open-local-root="${escapeHtml(art.root)}" data-open-local-path="${escapeHtml(rel)}">本地应用</button></span>` : ''}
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
            ${isLoopback ? `<button type="button" class="wb-inline-action" data-open-local-root="${escapeHtml(art.root)}" data-open-local-path="${escapeHtml(rel)}">本地应用</button>` : ''}
          </span>
        </li>
      `;
    }
    return `
      <li class="wb-artifact-item">
        <span class="wb-artifact-name">${escapeHtml(art.label)}</span>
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

function renderGatePanel(project, gate, draft = null, isLoopback = false) {
  if (project?.readOnlyLegacy && !gate) {
    return `
      <div class="wb-right-section">
        <h2 class="wb-h2">历史旧片只读保护中</h2>
        <p class="wb-subtext">本片主目录未含现代清单，工作台不会改动任何旧文件。如需补做老照片短片或小红书小工具，请从左侧发起独立目录单补。</p>
      </div>
    `;
  }

  if (!gate) {
    const rej = project?.lastRejectedGate;
    if (rej) {
      return `
        <div class="wb-right-section">
          <h2 class="wb-h2">已打回返修，等待主控处理</h2>
          <p class="wb-subtext">打回节点：${escapeHtml(rej.scope)} · 当前阶段：${escapeHtml(project?.currentStageLabel || statusLabel(project?.status))}</p>
          <div class="wb-feedback is-warn" style="margin-top:10px;">已投递返修意见：${escapeHtml(rej.note)}</div>
          <p class="wb-subtext" style="margin-top:8px;">主控会话正在按上述要求调整，完成后将在此自动亮起新的待拍板卡片，无需重复提交。</p>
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
  } else if (String(draft?.note || '').trim()) {
    approveBtnLabel = '按输入要求确认推进';
  }

  const notePlaceholder = gateNotePlaceholder(gate.kind, isCustom);
  const artifacts = normalizeGateArtifacts(project, gate);
  const descHtml = renderGateDescriptionHtml(gate.description, artifacts);
  const artifactsHtml = renderArtifactListHtml(artifacts, isLoopback);

  return `
    <div class="wb-right-section">
      <h2 class="wb-h2">${escapeHtml(gate.title || `待拍板：${gate.scope}`)}</h2>
      <p class="wb-subtext">${descHtml}</p>
      ${artifactsHtml}
      ${customControls}
      <textarea class="wb-textarea" id="gateNote" placeholder="${escapeHtml(notePlaceholder)}">${escapeHtml(draft?.note || '')}</textarea>
      <button type="button" class="wb-btn-primary" id="gateApproveBtn">${escapeHtml(approveBtnLabel)}</button>
      <div class="wb-btn-row">
        <button type="button" class="wb-btn-danger" id="gateRejectBtn" style="flex:1;">打回返修</button>
      </div>
      <div class="wb-feedback wb-hidden" id="gateFeedback"></div>
    </div>
  `;
}

function renderBudgetBlock(project) {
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
  const alerts = Array.isArray(b.twoStrikeAlerts) ? b.twoStrikeAlerts : [];
  if (!hasAny && alerts.length === 0) return '';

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

  const alertHtml = alerts.length > 0
    ? alerts.map((a) => `<div class="wb-feedback is-error" style="margin-top:8px;">两轮止损警示：${escapeHtml(typeof a === 'string' ? a : (a.message || JSON.stringify(a)))}</div>`).join('')
    : '';

  return `
    <div class="wb-right-section">
      <h3 class="wb-h3">预算台账与止损警示</h3>
      ${meters}
      ${alertHtml}
    </div>
  `;
}

function renderAgentsBlock(project, isLoopback = false) {
  const agents = Array.isArray(project?.agents) ? project.agents : [];
  if (agents.length === 0) {
    return `
      <div class="wb-right-section">
        <h3 class="wb-h3">跨厂商异构盲审</h3>
        <p class="wb-subtext">暂无已登记的子 Agent 审计记录。派发执笔、工程审 bot-3 或审美审 bot-4 后将自动核验 Provider 家族去重。</p>
      </div>
    `;
  }

  // 检测同阶段不同角色是否发生 Provider 家族碰撞
  const byStage = new Map();
  for (const a of agents) {
    const key = a.stage || 'default';
    if (!byStage.has(key)) byStage.set(key, []);
    byStage.get(key).push(a);
  }
  const collisions = new Set();
  for (const [, group] of byStage) {
    const famMap = new Map();
    for (const a of group) {
      const fam = String(a.providerFamily || '').toLowerCase();
      if (!fam || fam === 'other') continue;
      if (famMap.has(fam)) {
        collisions.add(a);
        collisions.add(famMap.get(fam));
      } else {
        famMap.set(fam, a);
      }
    }
  }

  const rows = agents.map((a) => {
    const roleText = a.label || a.reelRole || a.role || '成员';
    const isHit = collisions.has(a);
    const docRefs = [
      { label: '报告', path: a.reportPath },
      { label: '审核', path: a.reviewPath },
    ].filter((d) => isSafeRelDocPath(d.path));
    const docLinksHtml = docRefs.length > 0
      ? docRefs.map((d) => {
        const href = docUrlFor(project.slug, d.path);
        const fileName = String(d.path).split('/').pop() || d.label;
        return `
          <div class="wb-agent-links">
            <span class="wb-agent-doc-name">${escapeHtml(d.label)}：</span>
            <a class="wb-doc-link" href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(fileName)}</a>
            ${isLoopback ? `<button type="button" class="wb-inline-action" data-open-local-root="${escapeHtml(project.slug)}" data-open-local-path="${escapeHtml(d.path)}">本地应用</button>` : ''}
          </div>
        `;
      }).join('')
      : '';
    return `
      <tr class="${isHit ? 'is-violation' : ''}">
        <td>${escapeHtml(roleText)}${docLinksHtml}</td>
        <td>${escapeHtml(a.model || a.agent || '未定')}</td>
        <td class="${isHit ? 'wb-bad' : ''}">${escapeHtml(a.providerFamily || 'other')}</td>
        <td class="${statusClass(a.verdict || a.state)}">${escapeHtml(a.verdict || statusLabel(a.state || 'pending'))}</td>
      </tr>
    `;
  }).join('');

  return `
    <div class="wb-right-section">
      <h3 class="wb-h3">跨厂商异构盲审</h3>
      <table class="wb-table">
        <thead><tr><th>职责</th><th>模型</th><th>厂商</th><th>结论</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${collisions.size > 0 ? '<p class="wb-feedback is-error">检测到同阶段存在同厂商家族重复审查，请人工核查。</p>' : ''}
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
  const messages = Array.isArray(uiState.messagesBySlug?.[project.slug])
    ? uiState.messagesBySlug[project.slug]
    : (Array.isArray(project?.messages) ? project.messages : []);
  const sessionId = project?.orca?.sessionId || '';

  return `
    <div class="wb-right-section">
      <details class="wb-details" ${uiState.messagesOpen ? 'open' : ''} id="orcaMsgDetails">
        <summary>专属 Orca 会话消息流${sessionId ? '' : '（未绑定）'}</summary>
        <div class="wb-msg-list">
          ${messages.length > 0
            ? messages.map((m) => `
              <div class="wb-msg-item ${m.role === 'user' || m.role === 'owner' ? 'is-user' : ''}">
                <div class="wb-msg-role">${escapeHtml(m.role || 'agent')}${m.time ? ` · ${escapeHtml(m.time)}` : ''}</div>
                <div>${escapeHtml(m.text || m.content || '')}</div>
              </div>
            `).join('')
            : `<p class="wb-subtext">暂无消息记录。${sessionId ? '可点击下方刷新或直接发消息干预。' : '在片库立项后将自动绑定独立会话。'}</p>`}
        </div>
        <div class="wb-btn-row" style="margin-top:6px;">
          <input type="text" class="wb-input" id="directMsgInput" data-slug="${escapeHtml(project.slug)}" value="${escapeHtml(directMsgDrafts.get(project.slug) || '')}" placeholder="直接向本片专属会话发消息..." style="font-size:var(--wb-t-sm);padding:7px 10px;">
        </div>
        <div class="wb-btn-row">
          <button type="button" class="wb-btn-secondary" id="sendDirectMsgBtn" ${sessionId ? '' : 'disabled'}>发送消息</button>
          <button type="button" class="wb-btn-secondary" id="refreshMsgsBtn">同步消息</button>
        </div>
      </details>
    </div>
  `;
}

export function renderCockpit(container, project, uiState, callbacks) {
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

  const spineSteps = steps.filter((s) => s.group !== 'branch');
  const branchSteps = steps.filter((s) => s.group === 'branch');

  const renderStepItems = (list) => list.map((s) => `
    <li>
      <button type="button" class="wb-step-btn ${stepClass(s.status)}" ${s.id === activeStep?.id ? 'aria-current="step"' : ''} data-step-id="${escapeHtml(s.id)}">
        <span class="wb-step-label">${escapeHtml(s.label)}</span>
        <span class="wb-state-word">${escapeHtml(statusLabel(s.status))}</span>
      </button>
    </li>
  `).join('');

  const bgColor = project?.colors?.background || '默认底色';
  const sessionText = project?.orca?.sessionId ? `会话 ${String(project.orca.sessionId).slice(-8)}` : '未绑定会话';

  const profileSwitch = project.profiles?.['16x9'] && project.profiles?.['9x16']
    ? `
      <div class="wb-profile-box">
        <div class="wb-subtext" style="margin-bottom:6px;">原生双画幅轨道</div>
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

  container.innerHTML = `
    <aside class="wb-pane-left" aria-label="影片工序与分叉交付轨">
      <div class="wb-pane-head">
        <h2 class="wb-film-title">《${escapeHtml(project.title || project.slug)}》</h2>
        <p class="wb-subtext">${escapeHtml(skillLabel(project.skill))} · 主色 ${escapeHtml(bgColor)} · ${escapeHtml(sessionText)}</p>
      </div>
      ${profileSwitch}
      <div class="wb-track-group-title">主轴制作工序</div>
      <ul class="wb-step-list">${renderStepItems(spineSteps)}</ul>
      ${branchSteps.length > 0 ? `
        <div class="wb-track-group-title">并行交付支线</div>
        <ul class="wb-step-list">${renderStepItems(branchSteps)}</ul>
      ` : ''}
      ${legacyActionsHtml}
    </aside>

    <div class="wb-pane-stage" id="inspectorMount"></div>

    <aside class="wb-pane-right" aria-label="门禁拍板与运行透视">
      ${renderGatePanel(project, activeGate, activeDraft, Boolean(uiState.isLoopback))}
      ${renderAgentsBlock(project, Boolean(uiState.isLoopback))}
      ${renderRemoteBlock(project)}
      ${renderBudgetBlock(project)}
      ${renderMessagesBlock(project, uiState)}
    </aside>
  `;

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
  const saveGateDraft = () => {
    if (!draftKey) return;
    const picked = radioNameForGate
      ? (container.querySelector(`input[name="${radioNameForGate}"]:checked`)?.value ?? null)
      : null;
    gateDrafts.set(draftKey, { note: noteInput?.value ?? '', choice: picked });
  };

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
      if (approveBtn && isPlainConfirmGateKind(activeGate.kind)) {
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

  if (approveBtn && activeGate) {
    approveBtn.addEventListener('click', async () => {
      const note = noteInput?.value?.trim() || '';
      const payload = {
        gateId: activeGate.gateId,
        scope: activeGate.scope,
        note,
        signature: activeGate.signature,
      };
      if (activeGate.kind === 'provider_selection') {
        const pickedVal = container.querySelector('input[name="wbGateModel"]:checked')?.value || '__custom__';
        payload.action = 'select_option';
        if (pickedVal === '__custom__') {
          if (!note) {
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
          if (!note) {
            showGateFb('选择「自定义指定」时请先在输入框填写具体方案', 'warn');
            noteInput?.focus();
            return;
          }
          payload.customMode = true;
        } else {
          payload.selectedOption = pickedVal;
        }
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
        showGateFb('已完成落签并通知专属会话推进下一步', 'ok');
        showToast('门禁已拍板', 'ok');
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
      if (!note) {
        showGateFb('打回返修必须填写镜号或具体修改意见', 'warn');
        noteInput?.focus();
        return;
      }
      rejectBtn.disabled = true;
      try {
        await apiDecideGate(project.slug, {
          gateId: activeGate.gateId,
          scope: activeGate.scope,
          action: 'reject',
          note,
        });
        if (draftKey) gateDrafts.delete(draftKey);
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
