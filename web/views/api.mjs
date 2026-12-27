// 后端 API 客户端、CSRF 管理、SSE 订阅与通用格式化工具

let csrfToken = '';
let toastTimer = null;

export function setCsrfToken(token) {
  csrfToken = token || '';
}

export function getCsrfToken() {
  return csrfToken;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function showToast(message, kind = 'info') {
  const el = document.getElementById('wbToast');
  if (!el) return;
  el.textContent = message;
  el.classList.remove('wb-hidden', 'is-error', 'is-ok');
  if (kind === 'error') el.classList.add('is-error');
  if (kind === 'ok') el.classList.add('is-ok');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add('wb-hidden');
  }, 3600);
}

export async function copyText(text, label = '内容') {
  const content = String(text ?? '');
  if (!content) {
    showToast(`没有可复制的${label}`, 'error');
    return false;
  }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(content);
    } else {
      const ta = document.createElement('textarea');
      ta.value = content;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(`已复制${label}`, 'ok');
    return true;
  } catch {
    showToast(`复制${label}失败，请手动选中复制`, 'error');
    return false;
  }
}

async function requestJson(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}) };
  if (method !== 'GET' && method !== 'HEAD') {
    headers['content-type'] = 'application/json';
    if (csrfToken) headers['x-workbench-csrf'] = csrfToken;
  }
  const resp = await fetch(url, {
    ...options,
    method,
    headers,
  });
  let data = null;
  try {
    data = await resp.json();
  } catch {
    data = { ok: false, error: `HTTP ${resp.status}` };
  }
  if (!resp.ok || data?.ok === false) {
    const err = new Error(data?.error || data?.message || `请求失败 (${resp.status})`);
    err.status = resp.status;
    err.payload = data;
    throw err;
  }
  return data;
}

// 1. 启动元数据与 CSRF
export async function apiBootstrap() {
  const data = await requestJson('/api/bootstrap');
  if (data.csrfToken) setCsrfToken(data.csrfToken);
  return data;
}

// 2. 在线宿主与模型列表
export async function apiAgents(refresh = false) {
  return requestJson(`/api/agents?refresh=${refresh ? '1' : '0'}`);
}

// 3. 项目列表
export async function apiProjects() {
  return requestJson('/api/projects');
}

// 4. 项目详情
export async function apiProjectDetail(slug) {
  return requestJson(`/api/projects/${encodeURIComponent(slug)}`);
}

// 4b. 按需拉取项目专属 Orca 会话消息
export async function apiProjectMessages(slug) {
  return requestJson(`/api/projects/${encodeURIComponent(slug)}/messages`);
}

// 5. 新片立项或历史旧片单补
export async function apiLaunchProject(payload) {
  return requestJson('/api/projects/launch', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

// 6. 门禁拍板与打回
export async function apiDecideGate(slug, payload) {
  return requestJson(`/api/projects/${encodeURIComponent(slug)}/gates/decide`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

// 7. 直接向专属会话发送消息
export async function apiSendMessage(slug, text) {
  return requestJson(`/api/projects/${encodeURIComponent(slug)}/message`, {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
}

// 8a. 触发远端按需探针
export async function apiProbeRemote(slug) {
  return requestJson(`/api/projects/${encodeURIComponent(slug)}/remote/probe`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

// 8b. 按需从远端单抽单帧
export async function apiPullRemoteFrame(slug, remoteRelPath) {
  return requestJson(`/api/projects/${encodeURIComponent(slug)}/remote/pull-frame`, {
    method: 'POST',
    body: JSON.stringify({ remoteRelPath }),
  });
}

// 9a. 添加自定义监控根目录
export async function apiAddRoot(path, kind = 'video') {
  return requestJson('/api/roots', {
    method: 'POST',
    body: JSON.stringify({ path, kind }),
  });
}

// 9b. 删除自定义监控根目录
export async function apiDeleteRoot(path) {
  return requestJson('/api/roots', {
    method: 'DELETE',
    body: JSON.stringify({ path }),
  });
}

// 10. 媒体地址构造
export function mediaUrlFor(item, fallbackRoot = '') {
  if (!item) return '';
  if (typeof item === 'string') {
    if (item.startsWith('/') || item.startsWith('http://') || item.startsWith('https://')) {
      return item;
    }
    if (fallbackRoot) {
      return `/api/media?root=${encodeURIComponent(fallbackRoot)}&path=${encodeURIComponent(item)}`;
    }
    return '';
  }
  if (item.url) return item.url;
  if (item.mediaUrl) return item.mediaUrl;
  const root = item.root || fallbackRoot;
  const relPath = item.relPath || item.path || '';
  if (root && relPath) {
    return `/api/media?root=${encodeURIComponent(root)}&path=${encodeURIComponent(relPath)}`;
  }
  return '';
}

// 11. SSE 订阅（自动断开旧连接并支持事件分发）
export function subscribeEvents(handlers) {
  const es = new EventSource('/api/events');
  if (handlers.onSnapshot) {
    es.addEventListener('snapshot', (e) => {
      try { handlers.onSnapshot(JSON.parse(e.data)); } catch { /* 忽略格式异常事件 */ }
    });
  }
  if (handlers.onProjectUpdated) {
    es.addEventListener('project_updated', (e) => {
      try { handlers.onProjectUpdated(JSON.parse(e.data)); } catch { /* 忽略格式异常事件 */ }
    });
  }
  if (handlers.onRuntimeTick) {
    es.addEventListener('runtime_tick', (e) => {
      try { handlers.onRuntimeTick(JSON.parse(e.data)); } catch { /* 忽略格式异常事件 */ }
    });
  }
  if (handlers.onError) {
    es.onerror = () => handlers.onError();
  }
  return () => es.close();
}

export function statusLabel(status) {
  const map = {
    needs_user: '待拍板',
    running: '运行中',
    done: '已通过',
    ready: '已就绪',
    blocked: '已阻断',
    blocked_upstream: '待上游',
    pending: '待推进',
    disabled: '未启用',
    archived: '已归档',
    legacy: '历史旧片',
    generated: '已生成',
    technical_pass: '机检通过',
    visual_pass: '视觉通过',
    approved: '已批准',
    delivered: '已交付',
    draft: '草稿',
    draft_saved: '已存草稿',
    receipt_present: '有回执待核',
    failed: '失败',
    built: '已打包',
    scaffolded: '已建目录',
    preview: '预览中',
    submitted: '已送审',
    pending_review: '待审阅',
    in_progress: '进行中',
  };
  return map[status] || status || '未知';
}

export function statusClass(status) {
  if (status === 'needs_user' || status === 'pending_review') return 'wb-warn';
  if (status === 'draft_saved' || status === 'done' || status === 'ready' || status === 'approved' || status === 'delivered' || status === 'pass' || status === 'PASS') return 'wb-pass';
  if (status === 'blocked' || status === 'failed' || status === 'rejected' || status === 'FAIL') return 'wb-bad';
  if (status === 'running' || status === 'preview' || status === 'submitted') return 'wb-run';
  return '';
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatTimecode(seconds, fps = 30) {
  const s = Math.max(0, Number(seconds) || 0);
  const frame = Math.round(s * fps);
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(Math.floor(s % 60)).padStart(2, '0');
  const cs = String(Math.floor((s % 1) * 100)).padStart(2, '0');
  return { frame, text: `${mm}:${ss}.${cs}` };
}

export function shortSha(sha) {
  if (!sha) return '';
  return String(sha).slice(0, 12);
}

export function skillLabel(skill) {
  if (skill === 'scenic-history-video') return '景点古建五轨';
  if (skill === 'artifact-teardown-video') return '文物三维拆解';
  if (skill === 'cooking-process-video') return '烹饪双画幅';
  return skill || '未知技能';
}
