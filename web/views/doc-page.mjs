// 文稿阅读页交互脚本（零内联脚本，遵循同源 CSP）

const root = document.body.dataset.root || '';
const relPath = document.body.dataset.path || '';
const isLoopback = document.body.dataset.loopback === '1';

let toastTimer = null;

function showDocToast(message, kind = 'info') {
  const el = document.getElementById('docToast');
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

async function copyFullText() {
  const rawEl = document.getElementById('docRawSource');
  const content = rawEl ? rawEl.textContent || '' : '';
  if (!content) {
    showDocToast('当前文稿为空，无可复制内容', 'error');
    return;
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
    showDocToast('已复制全文', 'ok');
  } catch {
    showDocToast('复制失败，请切换原始源码后手动选中复制', 'error');
  }
}

function bindViewToggle() {
  const renderedBtn = document.getElementById('docModeRendered');
  const rawBtn = document.getElementById('docModeRaw');
  const renderedView = document.getElementById('docRenderedView');
  const rawView = document.getElementById('docRawSource');
  if (!renderedBtn || !rawBtn || !renderedView || !rawView) return;

  const setMode = (mode) => {
    const showRaw = mode === 'raw';
    renderedView.classList.toggle('wb-hidden', showRaw);
    rawView.classList.toggle('wb-hidden', !showRaw);
    renderedBtn.setAttribute('aria-selected', String(!showRaw));
    rawBtn.setAttribute('aria-selected', String(showRaw));
  };

  renderedBtn.addEventListener('click', () => setMode('rendered'));
  rawBtn.addEventListener('click', () => setMode('raw'));
}

async function openInLocalApp(btn) {
  if (!isLoopback) {
    showDocToast('仅在本机浏览器访问时可调起本地应用', 'error');
    return;
  }
  btn.disabled = true;
  try {
    const statusResp = await fetch('/api/auth/status');
    const statusData = await statusResp.json();
    const csrfToken = statusData?.csrfToken || '';
    if (!statusResp.ok || !csrfToken) {
      throw new Error('获取安全令牌失败');
    }

    const resp = await fetch('/api/open-local', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-workbench-csrf': csrfToken,
      },
      body: JSON.stringify({ root, path: relPath }),
    });
    const data = await resp.json().catch(() => ({ ok: false }));
    if (!resp.ok || data?.ok === false) {
      throw new Error(data?.message || data?.error || `HTTP ${resp.status}`);
    }
    showDocToast(`已在本地默认应用中打开 ${relPath}`, 'ok');
  } catch (err) {
    showDocToast(`打开失败：${err.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
}

bindViewToggle();
document.getElementById('docCopyBtn')?.addEventListener('click', copyFullText);

const openBtn = document.getElementById('docOpenLocalBtn');
if (openBtn) {
  openBtn.addEventListener('click', () => openInLocalApp(openBtn));
}
