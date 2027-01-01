// 片库与场记板立项视图（实时 GET /api/agents + 监控目录管理）
import { matrixDefaults } from '../matrix.mjs';
import {
  escapeHtml,
  statusLabel,
  statusClass,
  skillLabel,
  apiLaunchProject,
  apiConfirmStart,
  apiAddRoot,
  apiDeleteRoot,
  showToast,
} from './api.mjs';

function buildModelOptions(host) {
  const models = Array.isArray(host?.models) ? host.models : [];
  if (models.length === 0) {
    return `<option value="default">默认模型</option>`;
  }
  return models.map((m) => {
    const fam = m.providerFamily ? ` [${m.providerFamily}]` : '';
    return `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label || m.id)}${escapeHtml(fam)}</option>`;
  }).join('');
}

function buildEffortOptions(model) {
  const efforts = Array.isArray(model?.efforts) && model.efforts.length > 0
    ? model.efforts
    : ['low', 'medium', 'high'];
  const def = model?.defaultEffort || 'high';
  return efforts.map((ef) => `<option value="${escapeHtml(ef)}" ${ef === def ? 'selected' : ''}>${escapeHtml(ef)}</option>`).join('');
}

export function renderSlate(container, state, callbacks) {
  const confirmations=new Map([...container.querySelectorAll('form[data-start]')].map(form=>
    [form.dataset.start,Object.fromEntries(new FormData(form))]));
  const saved = [...container.querySelectorAll('#newSkill, #newBrief, [id^="opt"], [data-delivery]')]
    .map((el) => ({ id: el.id, value: el.value, checked: el.checked }));
  const hosts = Array.isArray(state.agentsInfo?.hosts) ? state.agentsInfo.hosts : [];
  const selectedHostId = state.launchHostId || hosts.find((h) => h.default)?.id || hosts[0]?.id || '';
  const selectedHost = hosts.find((h) => h.id === selectedHostId) || hosts[0] || null;
  const models = selectedHost?.models || [];
  const selectedModelId = state.launchModelId && models.some((m) => m.id === state.launchModelId)
    ? state.launchModelId
    : (models[0]?.id || '');
  const selectedModel = models.find((m) => m.id === selectedModelId) || models[0] || null;

  const projects = Array.isArray(state.projects) ? state.projects : [];
  const roots = Array.isArray(state.bootstrap?.storageRoots) ? state.bootstrap.storageRoots : [];

  container.innerHTML = `
    <div class="wb-slate-form">
      <div style="display:flex;justify-content:space-between;align-items:baseline;gap:10px;margin-bottom:6px;">
        <h2 class="wb-h2" style="margin:0;">立项开拍新影片</h2>
        <button type="button" class="wb-btn-secondary" id="refreshAgentsBtn">刷新在线模型</button>
      </div>
      <p class="wb-subtext" style="margin-bottom:16px;">每部新片自动在 Orca 单开独立会话并写入 .workbench/state.json，多片并行互不串台。</p>

      <div class="wb-field">
        <label for="newSkill">调用视频技能</label>
        <select class="wb-select wb-select-full" id="newSkill">
          <option value="scenic-history-video">scenic-history-video（景点古建五轨全链路）</option>
          <option value="artifact-teardown-video">artifact-teardown-video（文物与机械三维拆解）</option>
          <option value="cooking-process-video">cooking-process-video（烹饪双画幅与四账门禁）</option>
        </select>
      </div>

      <div class="wb-field">
        <label for="newBrief">创作指令</label>
        <input class="wb-input" id="newBrief" type="text" placeholder="例如：做午门视频，重点讲五凤楼形制与明清朝会空间">
      </div>

      <div class="wb-matrix-options">
        <label class="wb-switch-label"><input type="checkbox" id="optDual" checked>双画幅同出 · 9:16 + 16:9</label>
        <select class="wb-select wb-hidden" aria-label="单画幅" id="optAspect">
          <option value="9x16">9:16 竖屏</option>
          <option value="16x9">16:9 横屏</option>
        </select>
        <span class="wb-subtext" id="budgetHint">烹饪双画幅预算 ×2，付费前另行确认</span>
      </div>
      <div class="wb-matrix-options">
        ${Object.entries({
          youtube: 'YouTube 中英双语草稿', wechatArticle: '公众号长文', xhsTopic: '小红书主题图文',
          wechatPhotos: '公众号装裱贴图', xhsArchival: '小红书老照片图文',
        }).map(([key, label]) => `<label class="wb-switch-label"><input type="checkbox" id="${key}" data-delivery>${label}</label>`).join('')}
      </div>
      <div class="wb-field">
        <label>主控运行模式</label>
        <div class="wb-seg" role="tablist" aria-label="主控运行模式" style="width:100%;">
          <button type="button" class="wb-seg-item" style="flex:1;" role="tab" aria-selected="${state.launchMode !== 'direct'}" data-launch-mode="pm">项目经理五角色团队</button>
          <button type="button" class="wb-seg-item" style="flex:1;" role="tab" aria-selected="${state.launchMode === 'direct'}" data-launch-mode="direct">目标仓库单主控直跑</button>
        </div>
      </div>

      <div class="wb-row-2">
        <div class="wb-field">
          <label for="newHost">在线宿主</label>
          <select class="wb-select wb-select-full" id="newHost">
            ${hosts.length > 0
              ? hosts.map((h) => `<option value="${escapeHtml(h.id)}" ${h.id === selectedHost?.id ? 'selected' : ''}>${escapeHtml(h.name || h.id)} (${escapeHtml(h.triggerPrefix || '')})</option>`).join('')
              : '<option value="antigravity">暂未探测到宿主</option>'}
          </select>
        </div>
        <div class="wb-field">
          <label for="newModel">模型（标注 Provider 家族）</label>
          <select class="wb-select wb-select-full" id="newModel">${buildModelOptions(selectedHost)}</select>
        </div>
      </div>

      <div class="wb-field">
        <label for="newEffort">推理强度</label>
        <select class="wb-select wb-select-full" id="newEffort">${buildEffortOptions(selectedModel)}</select>
      </div>

      <details class="wb-details" style="margin-bottom:16px;">
        <summary>高级立项参数（可选）</summary>
        <div class="wb-row-2" style="margin-top:10px;">
          <div class="wb-field">
            <label for="optSlug">项目短名 slug</label>
            <input class="wb-input" id="optSlug" type="text" placeholder="留空自动生成">
          </div>
          <div class="wb-field">
            <label for="optTier">成片档位</label>
            <select class="wb-select wb-select-full" id="optTier">
              <option value="">由主控初筛后确定</option>
              <option value="slice">slice 精华档</option>
              <option value="standard">standard 标准档</option>
              <option value="deep">deep 深度档</option>
            </select>
          </div>
        </div>
        <div class="wb-row-2">
          <div class="wb-field">
            <label for="optVoice">声音路线</label>
            <select class="wb-select wb-select-full" id="optVoice">
              <option value="">Phase 0 确认</option>
              <option value="human">真人录音</option>
              <option value="ai">AI 配音 (Qwen TTS)</option>
              <option value="silent">无旁白纯器乐</option>
            </select>
          </div>

        </div>
        <div style="display:flex;gap:16px;flex-wrap:wrap;">
          <label class="wb-switch-label"><input type="checkbox" id="optArch"><span>古建专题 (--architecture)</span></label>
          <label class="wb-switch-label"><input type="checkbox" id="opt3d"><span>启用 3D 建模 (--with-3d)</span></label>
          <label class="wb-switch-label"><input type="checkbox" id="optMinitool"><span>同步立项小红书小工具</span></label>
        </div>
      </details>

      <button type="button" class="wb-btn-primary" id="launchFilmBtn">创建独立会话并开始考证</button>
      <div class="wb-feedback wb-hidden" id="slateFeedback"></div>
    </div>

    <div class="wb-portfolio-list">
      ${(state.bootstrap?.pendingStarts || []).map(j=>`
        <form class="wb-usage" data-start="${j.id}">
          <h2 class="wb-h2">立项待核 · ${escapeHtml(j.slug)}</h2>
          <p>${escapeHtml(j.reason)}。请在原工作区查证，核销不会重新发送。</p>
          <label>处理方式<select class="wb-input" name="action"><option value="confirmed">核对原聊天并补建档案</option>
            ${!j.candidate && !j.receiptId ? '<option value="not_sent">已核实未投递</option>':''}</select></label>
          <label>原会话<textarea class="wb-textarea" rows="2" name="sessionId">${escapeHtml(j.candidate || '')}</textarea></label>
          <label>原回执<textarea class="wb-textarea" rows="2" name="receiptId">${escapeHtml(j.receiptId || '')}</textarea></label>
          <label>核验依据<input class="wb-input" required maxlength="300" name="result"></label>
          <button class="wb-btn-secondary">核销立项</button>
        </form>`).join('')}
      <h2 class="wb-h2">跨盘纳管片库</h2>
      <p class="wb-subtext" style="margin-bottom:10px;">历史旧片保持零写入只读保护，点击可直接进入驾驶舱审阅或从独立目录发起单补。</p>

      <div>
        ${projects.length > 0
          ? projects.map((p) => `
            <div class="wb-film-row" role="button" tabindex="0" data-open-slug="${escapeHtml(p.slug)}">
              <div style="min-width:0;">
                <strong>《${escapeHtml(p.title || p.slug)}》</strong>
                <div class="wb-subtext">${escapeHtml(skillLabel(p.skill))} · ${escapeHtml(p.currentStageLabel || statusLabel(p.status))}</div>
              </div>
              <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex-shrink:0;">
                <span class="${statusClass(p.status)}" style="font-size:var(--wb-t-sm);">${escapeHtml(statusLabel(p.status))}</span>
                ${p.readOnlyLegacy ? `
                  <button type="button" class="wb-btn-secondary" data-quick-sup="${escapeHtml(p.slug)}" data-sup-skill="${escapeHtml(p.skill || 'scenic-history-video')}">单补短片</button>
                ` : ''}
              </div>
            </div>
          `).join('')
          : '<p class="wb-subtext">当前未扫描到任何影片目录。</p>'}
      </div>

      <div style="margin-top:24px;padding-top:16px;border-top:1px solid var(--wb-line);">
        <h3 class="wb-h3">监控根目录管理</h3>
        ${roots.map((r) => `
          <div class="wb-root-row">
            <div style="min-width:0;">
              <div style="word-break:break-all;">${escapeHtml(r.path)}</div>
              <div class="wb-subtext">${escapeHtml(r.kind || 'custom')} · ${r.mounted !== false && r.exists !== false ? '可用' : '离线/不存在'}</div>
            </div>
            ${r.custom ? `<button type="button" class="wb-btn-danger" data-del-root="${escapeHtml(r.path)}">移除</button>` : ''}
          </div>
        `).join('')}

        <div class="wb-btn-row" style="margin-top:12px;">
          <input type="text" class="wb-input" id="newRootPath" placeholder="新增目录绝对路径" style="flex:1;min-width:160px;font-size:var(--wb-t-sm);padding:7px 10px;">
          <select class="wb-select" id="newRootKind">
            <option value="travel">景点古建</option>
            <option value="video">视频工程</option>
            <option value="minitool">小工具</option>
          </select>
          <button type="button" class="wb-btn-secondary" id="addRootBtn">添加目录</button>
        </div>
      </div>
    </div>
  `;

  const skill = container.querySelector('#newSkill');
  const dual = container.querySelector('#optDual');
  const aspect = container.querySelector('#optAspect');
  const deliveries = container.querySelectorAll('[data-delivery]');
  function updateMatrix(reset) {
    const defaults = matrixDefaults(skill.value);
    const scenic = skill.value === 'scenic-history-video';
    for (const input of deliveries) {
      input.closest('label').classList.toggle('wb-hidden', !scenic && ['wechatPhotos', 'xhsArchival'].includes(input.id));
      if (reset) input.checked = defaults[input.id];
    }
    aspect.classList.toggle('wb-hidden', dual.checked);
    container.querySelector('#budgetHint').classList.toggle('wb-hidden', !dual.checked || skill.value !== 'cooking-process-video');
  }
  for (const entry of saved) {
    const el = container.querySelector('#' + entry.id);
    el.value = entry.value;
    el.checked = entry.checked;
  }
  updateMatrix(!saved.length);
  skill.addEventListener('change', () => updateMatrix(true));
  dual.addEventListener('change', () => updateMatrix(false));
  container.querySelector('#newModel').value = selectedModel?.id || 'default';

  // 刷新在线模型
  container.querySelector('#refreshAgentsBtn')?.addEventListener('click', () => callbacks.onRefreshAgents());

  // 双模式切换
  container.querySelectorAll('[data-launch-mode]').forEach((btn) => {
    btn.addEventListener('click', () => callbacks.onLaunchModeChange(btn.dataset.launchMode));
  });

  // 宿主与模型联动
  container.querySelector('#newHost')?.addEventListener('change', (e) => {
    callbacks.onLaunchHostChange(e.target.value);
  });
  container.querySelector('#newModel')?.addEventListener('change', (e) => {
    callbacks.onLaunchModelChange(e.target.value);
  });

  for (const form of container.querySelectorAll('form[data-start]')) {
    for (const [name,value] of Object.entries(confirmations.get(form.dataset.start) || {})) form.elements.namedItem(name).value=value;
    form.onsubmit=async event=>{
      event.preventDefault();
      const btn=form.querySelector('button');
      btn.disabled=true;
      try {
        await apiConfirmStart({...Object.fromEntries(new FormData(form)),id:form.dataset.start});
        showToast('已核销，未重发','ok');
        callbacks.onRefresh();
      } catch (err) {showToast(err.message,'error');}
      finally {btn.disabled=false;}
    };
  }

  // 提交立项
  container.querySelector('#launchFilmBtn')?.addEventListener('click', async () => {
    const brief = container.querySelector('#newBrief')?.value?.trim() || '';
    const fb = container.querySelector('#slateFeedback');
    if (!brief) {
      if (fb) {
        fb.textContent = '请先填写创作指令';
        fb.classList.remove('wb-hidden');
        fb.classList.add('is-error');
      }
      return;
    }
    const btn = container.querySelector('#launchFilmBtn');
    btn.disabled = true;
    try {
      const options = {};
      const tier = container.querySelector('#optTier')?.value;
      const voiceMode = container.querySelector('#optVoice')?.value;
      for (const input of deliveries) options[input.id] = input.checked;
      if (tier) options.tier = tier;
      if (voiceMode) options.voiceMode = voiceMode;
      options.aspect = dual.checked ? 'dual' : aspect.value;
      if (container.querySelector('#optArch')?.checked) options.architecture = true;
      if (container.querySelector('#opt3d')?.checked) options.with3d = true;
      if (container.querySelector('#optMinitool')?.checked) options.minitool = true;

      const payload = {
        skill: container.querySelector('#newSkill')?.value || 'scenic-history-video',
        brief,
        mode: state.launchMode || 'pm',
        hostId: container.querySelector('#newHost')?.value || selectedHost?.id || 'antigravity',
        modelId: container.querySelector('#newModel')?.value || selectedModel?.id || 'default',
        effort: container.querySelector('#newEffort')?.value || 'high',
        options,
      };
      const customSlug = container.querySelector('#optSlug')?.value?.trim();
      if (customSlug) payload.slug = customSlug;

      const res = await apiLaunchProject(payload);
      if (fb) {
        fb.textContent = `已创建独立会话并立项：${res.slug || ''}`;
        fb.classList.remove('wb-hidden', 'is-error');
      }
      showToast(`新片 ${res.slug || ''} 已启动`, 'ok');
      callbacks.onProjectLaunched(res.slug);
    } catch (err) {
      if (err.status >= 500) {
        showToast('请在片库核对立项结果，勿重复提交','error');
        callbacks.onRefresh();
      }
      if (fb) {
        fb.textContent = `立项失败：${err.message}`;
        fb.classList.remove('wb-hidden');
        fb.classList.add('is-error');
      }
    } finally {
      btn.disabled = false;
    }
  });

  // 打开某影片
  container.querySelectorAll('[data-open-slug]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('[data-quick-sup]')) return;
      callbacks.onSelectProject(row.dataset.openSlug, 'cockpit');
    });
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        callbacks.onSelectProject(row.dataset.openSlug, 'cockpit');
      }
    });
  });

  // 旧片一键单补
  container.querySelectorAll('[data-quick-sup]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const slug = btn.dataset.quickSup;
      btn.disabled = true;
      try {
        await apiLaunchProject({
          skill: btn.dataset.supSkill || 'scenic-history-video',
          brief: `为历史旧片 ${slug} 独立单补老照片短片`,
          mode: 'pm',
          hostId: selectedHost?.id || 'antigravity',
          modelId: selectedModel?.id || 'default',
          options: { supplementForLegacySlug: slug, supplementKind: 'archival' },
        });
        showToast(`已为 ${slug} 发起独立单补`, 'ok');
        callbacks.onRefreshAll();
      } catch (err) {
        showToast(`单补失败：${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  // 新增自定义监控目录
  container.querySelector('#addRootBtn')?.addEventListener('click', async () => {
    const pathVal = container.querySelector('#newRootPath')?.value?.trim() || '';
    const kindVal = container.querySelector('#newRootKind')?.value || 'video';
    if (!pathVal) return;
    try {
      await apiAddRoot(pathVal, kindVal);
      showToast('已添加监控目录', 'ok');
      callbacks.onRefreshAll();
    } catch (err) {
      showToast(`添加失败：${err.message}`, 'error');
    }
  });

  // 删除自定义监控目录
  container.querySelectorAll('[data-del-root]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiDeleteRoot(btn.dataset.delRoot);
        showToast('已移除监控目录', 'ok');
        callbacks.onRefreshAll();
      } catch (err) {
        showToast(`移除失败：${err.message}`, 'error');
      }
    });
  });
}
