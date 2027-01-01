// 后端 API 客户端、CSRF 管理、SSE 订阅与通用格式化工具

let csrfToken = '';
let toastTimer = null;
let authRequiredHandler = null;

export function setCsrfToken(token) {
  csrfToken = token || '';
}

export function setAuthRequiredHandler(fn) {
  authRequiredHandler = typeof fn === 'function' ? fn : null;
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

const ERROR_MESSAGES = {
  project_already_exists: '该项目已存在，请直接在片库打开或在高级参数中更换项目短名',
  missing_required_fields: '缺少必填字段，请检查项目参数',
  invalid_options: '参数格式无效',
  invalid_matrix: '画幅或分发渠道参数无效',
  no_mounted_root: '未找到已挂载的项目根目录，请检查外置盘连接',
  legacy_project_read_only: '历史旧片为只读档案，不允许直接修改',
  session_not_bound: '该项目尚未绑定专属 Orca 会话',
  project_not_found: '未找到对应项目',
  custom_note_required: '选择「自定义指定」时请先在输入框填写具体方案',
  reject_note_required: '打回返修必须填写镜号或具体修改意见',
  csrf_invalid: '页面安全令牌已刷新，请重试',
  auth_required: '请先验证局域网访问口令',
  invalid_access_code: '访问口令不正确，请核对本机顶栏口令',
  too_many_attempts: '口令尝试次数过多，请 5 分钟后再试',
  loopback_only: '仅允许在本机浏览器执行该操作',
  env_access_code_locked: '当前口令由环境变量固定指定，请更新环境变量后重启服务',
  doc_extension_forbidden: '仅支持阅读 Markdown、JSON 与纯文本文稿',
  doc_too_large: '文稿超过 5 MiB 阅读上限，请用本地应用打开',
  open_extension_forbidden: '该文件类型不支持直接调起本地应用',
  open_local_failed: '调起本机应用失败',
  missing_host_id: '请先选择要接力的宿主',
  invalid_recovery_settings: '自动重试设置参数无效',
  unsupported_attachment_type: '不支持该文件类型（支持常见图片及 PDF/MD/TXT/JSON/CSV/SRT/VTT）',
  too_many_attachments: '单次最多上传 6 个附件',
  empty_attachment: '附件内容为空，请重新选择',
  attachment_not_found: '未找到已上传的附件，请重新附带',
  attachment_path_forbidden: '附件路径不合法，已拒绝访问',
  no_active_session: '该项目尚未绑定活跃的主控会话',
  message_empty: '请输入消息或先附带画面/文件',
  payload_too_large: '附件体积超过 20 MB 上限',
};

function formatApiError(data, status) {
  if (typeof data?.message === 'string' && data.message.trim()) {
    return data.message.trim();
  }
  if (typeof data?.error === 'string' && data.error.trim()) {
    const code = data.error.trim();
    return ERROR_MESSAGES[code] || code;
  }
  if (data?.error && typeof data.error === 'object') {
    const code = data.error.code ? String(data.error.code) : '';
    const detail = data.error.data?.nextSteps?.[0] || data.error.message || '';
    const joined = [code, detail].filter(Boolean).join(': ');
    return joined || JSON.stringify(data.error);
  }
  return `请求失败 (${status})`;
}

async function requestJson(url, options = {}) {
  const { _csrfRetried = false, ...fetchOptions } = options;
  const method = (fetchOptions.method || 'GET').toUpperCase();
  const headers = { ...(fetchOptions.headers || {}) };
  if (method !== 'GET' && method !== 'HEAD') {
    headers['content-type'] = 'application/json';
    if (csrfToken) headers['x-workbench-csrf'] = csrfToken;
  }
  const resp = await fetch(url, {
    ...fetchOptions,
    method,
    headers,
  });
  let data = null;
  try {
    data = await resp.json();
  } catch {
    data = { ok: false, error: `HTTP ${resp.status}` };
  }
  if (
    method !== 'GET' &&
    method !== 'HEAD' &&
    resp.status === 403 &&
    data?.error === 'csrf_invalid' &&
    !_csrfRetried &&
    csrfToken
  ) {
    // 后台热重启等导致内存外令牌更新时，透明刷新一次 CSRF 并重发原请求
    await apiBootstrap();
    return requestJson(url, { ...fetchOptions, _csrfRetried: true });
  }
  if (resp.status === 401 && data?.error === 'auth_required' && !url.startsWith('/api/auth/')) {
    if (authRequiredHandler) authRequiredHandler();
  }
  if (!resp.ok || data?.ok === false) {
    const err = new Error(formatApiError(data, resp.status));
    err.status = resp.status;
    err.payload = data;
    throw err;
  }
  return data;
}

// 0. 局域网鉴权与连接信息
export async function apiAuthStatus() {
  const data = await requestJson('/api/auth/status');
  if (data.csrfToken) setCsrfToken(data.csrfToken);
  return data;
}

export async function apiAuthLogin(accessCode) {
  const data = await requestJson('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ accessCode }),
  });
  if (data.csrfToken) setCsrfToken(data.csrfToken);
  return data;
}

export async function apiAuthLogout() {
  return requestJson('/api/auth/logout', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function apiLanInfo(base = '') {
  const qs = base ? `?base=${encodeURIComponent(base)}` : '';
  return requestJson(`/api/lan-info${qs}`);
}

export async function apiRotateLanCode(base = '') {
  return requestJson('/api/lan-info/rotate', {
    method: 'POST',
    body: JSON.stringify({ base }),
  });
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
export async function apiProjects(refresh = false) {
  return requestJson(refresh ? '/api/projects?refresh=1' : '/api/projects');
}

// 4. 项目详情
export async function apiUsage(slug) {
  return requestJson(`/api/projects/${encodeURIComponent(slug)}/work/usage`);
}

export async function apiProjectDetail(slug, refresh = false) {
  return requestJson(`/api/projects/${encodeURIComponent(slug)}${refresh ? '?refresh=1' : ''}`);
}

// 4b. 按需拉取项目专属 Orca 会话消息
export async function apiProjectMessages(slug) {
  return requestJson(`/api/projects/${encodeURIComponent(slug)}/messages`);
}

// 网络中断后保留本次意图的编号，明确成功或拒绝后下一次点击生成新编号。
const pendingIntents = new Map();
async function submitIntent(url, payload) {
  const key = JSON.stringify([url, payload]);
  const eventId = pendingIntents.get(key) || crypto.getRandomValues(new Uint32Array(4)).join('-');
  pendingIntents.set(key, eventId);
  try {
    const response = await requestJson(url, { method: 'POST', body: JSON.stringify({ ...payload, eventId }) });
    pendingIntents.delete(key);
    return response;
  } catch (error) {
    if (error.status >= 400 && error.status < 500) pendingIntents.delete(key);
    throw error;
  }
}

export const apiFinish = (slug, payload) => submitIntent(`/api/projects/${encodeURIComponent(slug)}/work/finish`, payload);
export const apiHandoff = (slug, payload) => submitIntent(`/api/projects/${encodeURIComponent(slug)}/work/handoff`, payload);
export const apiResumeWork = (slug, resumeOf) => submitIntent(`/api/projects/${encodeURIComponent(slug)}/session/retry`, {prompt:'继续',resumeOf});
export const apiConfirmStart = payload => submitIntent('/api/projects/launch/confirm',payload);
export const apiWorkDispatch = (slug, payload) => submitIntent(`/api/projects/${encodeURIComponent(slug)}/work/dispatch`, payload);
export const apiWorkEvent = (slug, payload) => submitIntent(`/api/projects/${encodeURIComponent(slug)}/work/event`, payload);
export const apiLaunchProject = payload => submitIntent('/api/projects/launch', payload);
export const apiDecideGate = (slug, payload) => submitIntent(`/api/projects/${encodeURIComponent(slug)}/gates/decide`, payload);
export const apiSendMessage = (slug, text) => submitIntent(`/api/projects/${encodeURIComponent(slug)}/message`, { text });

// 7a. 上传附件或画布抓帧
export async function apiUploadAttachments(slug, files) {
  return requestJson(`/api/projects/${encodeURIComponent(slug)}/attachments`, {
    method: 'POST',
    body: JSON.stringify({ files }),
  });
}

export const apiSendSessionMessage = (slug, payload) => submitIntent(`/api/projects/${encodeURIComponent(slug)}/session/message`, payload);
export const apiRetrySession = (slug, prompt = '继续') => submitIntent(`/api/projects/${encodeURIComponent(slug)}/session/retry`, { prompt });
export const apiSwitchSessionModel = (slug, payload) => submitIntent(`/api/projects/${encodeURIComponent(slug)}/session/switch-model`, payload);

// 7d. 更新异常停机自动退避重试偏好
export async function apiUpdateRecoverySettings(payload) {
  return requestJson('/api/settings/recovery', {
    method: 'POST',
    body: JSON.stringify(payload),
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

// 9c. 本机默认应用打开安全文稿或媒体
export async function apiOpenLocal(root, relPath) {
  return requestJson('/api/open-local', {
    method: 'POST',
    body: JSON.stringify({ root, path: relPath }),
  });
}

// 10. 文稿与媒体地址构造
export const DOC_EXT_RE = /\.(md|markdown|txt|srt|tsv|csv|log|sha256|json)$/i;
export const MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|svg|mp4|mov|webm|mp3|wav|m4a|pdf)$/i;
export const OPEN_LOCAL_EXT_RE = /\.(md|markdown|txt|srt|tsv|csv|sha256|json|pdf|png|jpe?g|webp|gif|svg|mp4|mov|webm|mp3|wav|m4a|zip)$/i;

export function isDocPath(relPath) {
  return DOC_EXT_RE.test(String(relPath || ''));
}

export function isMediaPath(relPath) {
  return MEDIA_EXT_RE.test(String(relPath || ''));
}

export function isOpenLocalPath(relPath) {
  return OPEN_LOCAL_EXT_RE.test(String(relPath || ''));
}

export function docUrlFor(root, relPath) {
  if (!root || !relPath) return '';
  return `/api/doc?root=${encodeURIComponent(root)}&path=${encodeURIComponent(String(relPath).replace(/\\/g, '/'))}`;
}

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

// 11. SSE 订阅（自动断开旧连接，并在彻底断开时延迟自愈重连）
export function subscribeEvents(handlers) {
  let closed = false;
  let es = null;
  let reconnectTimer = null;

  const connect = () => {
    if (closed) return;
    es = new EventSource('/api/events');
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
    es.onerror = () => {
      if (handlers.onError) handlers.onError();
      // 服务端重启或闪断导致浏览器放弃内置重连时，自动重建 SSE 连接
      if (!closed && es && es.readyState === EventSource.CLOSED) {
        es.close();
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(connect, 2500);
      }
    };
  };

  connect();
  return () => {
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (es) {
      es.close();
      es = null;
    }
  };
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
