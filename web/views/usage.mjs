import { escapeHtml, apiFinish, apiHandoff, apiResumeWork, apiWorkDispatch, apiWorkEvent, showToast } from './api.mjs';

const labels = {
  manual: '待手动重试', cancelled: '已取消', transferred: '已转交', sending: '投递待核', delivered: '落盘待核', unknown: '回执待核', queued: '排队', running: '已受理',
  reply: '收到回执', observed: '绑定记录', old: '原会话', approval: '等待审批', generation: '等待生成', upload: '等待上传',
  render: '等待渲染', ready: '可续派', done: '已结束', paused: '已暂停', failed: '未投递', rejected: '打回',
};
const fmt = n => Number.isFinite(n) ? n.toLocaleString('zh-CN') : '缺测';
const when = t => t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '时间缺测';
const tone = s => /到限|变更/.test(s.reason) ? 'is-limit' : s.reason === '准备交接' ? 'is-warn' : '';

function totals(rows) {
  const total = key => {
    const values = rows.map(r => r[key]).filter(Number.isFinite);
    if (!values.length) return '缺测';
    return (values.length < rows.length || rows.some(r => r.partial) ? '至少 ' : '') + fmt(values.reduce((a, b) => a + b, 0));
  };
  return `<dl class="wb-token-totals">${[['调用', 'calls'], ['非缓存输入', 'input'], ['缓存读取', 'cache'], ['输出', 'output']]
    .map(([name, key]) => `<div><dt>${name}</dt><dd>${total(key)}</dd></div>`).join('')}</dl>`;
}

function renderRooms(r,open) {
  if (!r) return "";
  const state={closed:"已关闭",checking:"核验中",pending:"待复查",failed:"需项目经理处理",cancelled:"已停止回收"};
  return `<details class="wb-details" data-usage-key="rooms" ${open("rooms")}>
    <summary>项目侧聊与结项回收 · ${r.rows.length} 条</summary>
    <p>Home 接单，项目主控调度。跨阶段优先复用，历史线索只观察。</p>
    ${r.rows.map(x=>`<div class="wb-usage-session"><strong>${escapeHtml(x.role)} · ${escapeHtml(x.short||"待登记")} · ${labels[x.status]||"待核"}</strong>
      <p>${escapeHtml(x.version||"版本待核")}${x.item?" · 事项 "+escapeHtml(String(x.item)):""} · ${escapeHtml(x.decision)}${x.role==="审美"?" · 本单限 "+fmt(x.images)+" 张":""}</p></div>`).join("")||"<p>暂无已核实的侧聊。</p>"}
    ${r.reason?`<p class="is-limit">${escapeHtml(r.reason)}</p>`:""}
    ${r.recycle.map(x=>`<p class="${x.state==="failed"?"is-limit":""}">${escapeHtml(x.role)} · ${escapeHtml(x.short)} · ${state[x.state]}<br>${escapeHtml(x.reason)}${x.next?" · 下次 "+when(x.next):""}</p>`).join("")}
    ${r.stamp?`<p>结项号 <span class="wb-usage-id">${escapeHtml(r.stamp)}</span></p>`:""}
    ${r.accept?`<form data-work="finish" data-id="${r.accept.snapshot}">
      <p>整片验收后仅回收已核实的本片标签，保留历史。阶段完成请勿提交。</p>
      <input type="hidden" name="snapshot" value="${r.accept.snapshot}"><input type="hidden" name="version" value="${escapeHtml(r.accept.version)}">
      <label><input type="checkbox" name="confirm" value="整片已验收" required> 我已验收整片及全部交付物</label>
      <button class="wb-btn-secondary">确认结项并核验回收</button></form>`:""}
    </details>`;
}
export function renderUsage(data, root) {
  if (!data) return '';
  const expanded = new Set([...root?.querySelectorAll('[data-usage-key][open]') || []].map(el => el.dataset.usageKey));
  const open = k => expanded.has(k) ? 'open' : '';
  const rows = data.sessions;
  const warnings = rows.filter(r => tone(r) && (r.current || !['old', 'done'].includes(r.status)));
  const alert = data.blocked ? '连续打回，等待人工裁定' : data.conflict ? '会话归属冲突，已隔离' :
    data.paused ? '暂停中，请核对投递和原回执' : data.queued ? `${data.queued} 项排队` : '';
  return `<section id="wbUsage" class="wb-right-section wb-usage">
    <h3 class="wb-h3">五岗用量与交接</h3>
    ${data.disabledReason ? `<p class="is-warn">${escapeHtml(data.disabledReason)}</p>` : ''}
    ${alert ? `<p class="is-limit">${alert}</p><p>${escapeHtml(data.history[0]?.reason || '')}</p>` : ''}
    ${warnings.map(r => `<p class="${tone(r)}">${r.role} · ${r.reason} · ${r.estimated && r.context != null ? '约 ' : ''}${fmt(r.context)} Token · ${r.partial && r.rounds ? '至少 ' : ''}${fmt(r.rounds)} 轮</p>`).join('')}
    <p>本片累计 · ${rows.length} 个会话 · 单项最多打回 ${data.strikes} 次</p>
    ${data.unmatched ? `<p>另有 ${data.unmatched} 条记录缺少岗位或会话映射，未计入。</p>` : ''}
    ${data.registry?.failed?`<p class="is-limit">项目经理待处理 · ${data.registry.failed} 条侧聊回收异常</p>`:""}
    ${renderRooms(data.registry,open)}
    ${totals(rows)}
    <p>受管活跃 · Carbon 高强度 ${data.carbon} / 1</p>
    ${Object.entries(data.limits).map(([role, [warn, max, turns, cap]]) => {
      const group = rows.filter(s => s.role === role);
      return `<details class="wb-details" data-usage-key="${role}" ${open(role)}>
        <summary><span>${role} · ${group.length} 会话</span><span>活跃 ${data.active[role]} / ${cap}</span></summary>
        <p>预警 ${warn / 10000} 万 · 上限 ${max / 10000} 万或 ${turns} 轮</p>
        ${group.length > 1 ? totals(group) : ''}
        ${group.map(r => `<div class="wb-usage-session">
          <strong>${escapeHtml(r.short)} · ${labels[r.status]} · <span class="${tone(r)}">${r.reason}</span></strong>
          <p>上下文（含缓存） ${r.estimated && r.context != null ? '约 ' : ''}${fmt(r.context)} Token</p>
          <p>Orca · ${when(r.contextAt)} · ${r.partial && r.rounds ? '至少 ' : r.visibleOnly ? '可见 ' : ''}${fmt(r.rounds)} 轮</p>
          ${totals([r])}
          <p class="${r.large || r.zeroPairs ? 'is-warn' : ''}">${r.partial ? '部分记录 · ' : ''}大输入 ${fmt(r.large)} · 连续零缓存 ${fmt(r.zeroPairs)}</p>
          <p>${escapeHtml(r.source || '调用记录缺测')} · ${when(r.usageAt)}</p>
        </div>`).join('') || '<p>暂无已关联会话</p>'}
      </details>`;
    }).join('')}
    ${data.operations ? controls(data, open) : ''}
    <details class="wb-details" data-usage-key="log" ${open('log')}>
      <summary>派发与交接记录（${data.history.length}）</summary>
      ${data.history.map(h => `<p>${when(h.at)} · ${h.role} ${escapeHtml(h.short || '')}<br>${labels[h.status]} · ${escapeHtml(h.reason)}
        ${h.id ? `<br>记录号 <span class="wb-usage-id">${escapeHtml(h.id)}</span>
          ${h.taskId ? `<br>任务 ${escapeHtml(h.taskId)}` : ''}
          ${h.replyId ? `<br>回复 ${escapeHtml(h.replyId)}` : ''}` : ''}</p>`).join('') || '<p>尚无受管派发</p>'}
    </details>
    <p>累计 Token 不代表订阅扣费。大输入按单次非缓存输入满 5 万计，连续零缓存按相邻两次都为零计。缺测时按可见轮次和阶段判断。</p>
  </section>`;
}

const drafts = new Map();
const actions = { generation:'等待生成', upload:'等待上传', render:'等待渲染', approval:'等待审批', ready:'结果已核实，待续派',
  done:'核实完成并结单', rejected:'打回', resolved:'记录人工裁定', not_sent:'已核实未投递', confirmed:'凭原回执核销' };

function controls(data, open) {
  const input = (name, label, value='', required=true) => ['sessionId','receiptId'].includes(name)
    ? `<label>${label}<textarea class="wb-textarea" rows="2" name="${name}">${escapeHtml(value || '')}</textarea></label>`
    : `<label>${label}<input class="wb-input" name="${name}" ${required ? 'required' : ''} value="${escapeHtml(value || '')}"></label>`;
  const dispatchForm = job => `<form data-work="dispatch" data-id="${job?.id || ''}">
    <label>岗位<select class="wb-input" name="role">${(job ? [job.role] : Object.keys(data.limits).slice(1)).map(role=>`<option>${role}</option>`).join('')}</select></label>
    ${input('taskId','新任务号')}${input('version','影片版本')}${input('stage','大阶段')}${input('batch','批次')}
    <label>交接摘要<textarea required class="wb-textarea" name="summary" maxlength="1200"></textarea></label>
    <button class="wb-btn-primary">${job ? '核对并续派' : '核对并派发'}</button></form>`;
  const canSend = data.managed && !data.conflict && !data.blocked;
  return `${data.handoffSession && !data.conflict && !data.blocked ? `
    <form data-work="handoff" data-id="${escapeHtml(data.handoffSession)}">
      <p>按当前配置建立空聊天，保留审批、预算和旧回执。交接后仍需手动决定下一步。</p>
      <button class="wb-btn-secondary">仅交接到空聊天，不执行任务</button>
    </form>` : ''}
    ${canSend ? `<details class="wb-details" data-usage-key="dispatch" ${open('dispatch')}><summary>派发专员任务</summary>${dispatchForm()}</details>` : ''}
    ${data.operations.map(j=>{
      const locked = ['unknown','sending','delivered'].includes(j.status);
      const choices = locked ? ['confirmed', ...(!j.receiptId && !j.sessionId && !j.candidate ? ['not_sent'] : [])] :
        j.status === 'rejected' ? ['resolved'] : j.status === 'running' ? ['generation','upload','render','approval','done','rejected'] :
        j.status === 'ready' ? ['done','rejected'] : ['ready','done','rejected'];
      return `<details class="wb-details" data-usage-key="${j.id}" ${open(j.id)}>
        <summary>${j.role} · ${escapeHtml(j.taskId || j.id.slice(0,8))} · ${labels[j.status]}</summary>
        <p>${escapeHtml(j.reason)}。核对原任务、回执和产物后再登记。</p>
        ${j.status === 'ready' && canSend && j.role !== '项目经理' ? dispatchForm(j) : ''}
        ${j.status==='ready' && j.role==='项目经理' ? `<form data-work="resume" data-id="${j.id}"><button class="wb-btn-secondary">核对原单后恢复一次</button></form>` : ''}
        <form data-work="event" data-id="${j.id}">
          <label>处理结果<select class="wb-input" name="action" required><option value="">请选择</option>${choices.map(a=>`<option value="${a}">${actions[a]}</option>`).join('')}</select></label>
          ${input('sessionId','原会话',j.sessionId || j.candidate || j.previous,false)}
          ${input('receiptId','原回执',j.receiptId,false)}
          ${input('issueId','问题号（打回必填）','',false)}
          ${input('result','核验依据或产物路径')}
          <button class="wb-btn-secondary">登记处理结果</button>
        </form></details>`;
    }).join('')}`;
}

export function bindUsage(panel, slug, refresh) {
  for (const form of panel?.querySelectorAll('form[data-work]') || []) {
    const { work, id } = form.dataset;
    const key = [slug,work,id].join('/');
    for (const [k,v] of Object.entries(drafts.get(key) || {})) form.elements.namedItem(k).value = v;
    form.oninput = () => work!=="finish" && drafts.set(key, Object.fromEntries(new FormData(form)));
    form.onsubmit = async event => {
      event.preventDefault();
      const button = form.querySelector('button');
      if (button.disabled) return;
      button.disabled = true;
      try {
        const body = Object.fromEntries(new FormData(form));
        const res = work === 'finish' ? await apiFinish(slug,body) : work === 'handoff' ? await apiHandoff(slug,{sessionId:id}) :
          work === 'resume' ? await apiResumeWork(slug,id) :
          work === 'event' ? await apiWorkEvent(slug,{...body,id}) :
          await apiWorkDispatch(slug,{...body,...(id ? { resumeOf:id } : {})});
        drafts.delete(key);
        form.reset();
        showToast(labels[res.status] || '已登记','ok');
        refresh();
      } catch (error) { showToast(error.message,'error'); }
      finally { button.disabled = false; }
    };
  }
}
