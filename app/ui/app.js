'use strict';
/* 管理面板前端：只做状态轮询与少量操作，不引入构建工具。 */

const PREFIX = '/app/hermes-agent';
const $ = (id) => document.getElementById(id);

let logChannel = 'gateway';

async function api(path, options) {
  const res = await fetch(`${PREFIX}/api${path}`, {
    headers: { Accept: 'application/json' },
    ...options,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function setState(el, text, kind) {
  el.textContent = text;
  el.className = kind ? `state-${kind}` : '';
}

const RUNTIME_LABEL = {
  idle: '未开始',
  downloading: '下载中',
  installing: '安装中',
  ready: '就绪',
  error: '失败',
};

const GATEWAY_LABEL = {
  stopped: '已停止',
  starting: '启动中',
  running: '运行中',
  stopping: '停止中',
  error: '异常',
};

async function refresh() {
  let data;
  try {
    data = await api('/status');
  } catch (err) {
    setState($('rt-state'), '面板不可达', 'err');
    return;
  }
  $('app-version').textContent = data.app ? `v${data.app}` : '';
  $('hermes-ver').textContent = data.hermes || '—';

  const rt = data.runtime || {};
  setState(
    $('rt-state'),
    RUNTIME_LABEL[rt.state] || rt.state,
    rt.state === 'ready' ? 'ok' : rt.state === 'error' ? 'err' : 'warn'
  );

  const gw = data.gateway || {};
  setState(
    $('gw-state'),
    GATEWAY_LABEL[gw.state] || gw.state,
    gw.state === 'running' ? 'ok' : gw.state === 'error' ? 'err' : 'warn'
  );

  const busy = rt.state === 'downloading' || rt.state === 'installing';
  $('progress-wrap').hidden = !(busy || rt.state === 'ready');
  $('progress-bar').style.width = `${rt.percent || 0}%`;
  $('progress-msg').textContent = rt.message || '';

  $('rt-error').hidden = rt.state !== 'error';
  if (rt.state === 'error') $('rt-error').textContent = rt.error || '准备失败';

  $('btn-install').hidden = rt.state === 'ready' || busy;
  $('btn-retry').hidden = rt.state !== 'error';
  $('btn-install').disabled = busy;
  $('btn-chat').disabled = gw.state !== 'running' || !(data.webapp && data.webapp.ready);

  const webapp = data.webapp || {};
  const waEl = $('webapp-state');
  if (webapp.ready) {
    waEl.textContent = '已就绪';
    waEl.className = 'state-ok';
  } else {
    waEl.textContent = '未安装';
    waEl.className = 'state-warn';
  }
  $('btn-webapp').hidden = Boolean(webapp.ready);

  renderUpdate(data.update || {});
}

function renderUpdate(u) {
  const app = u.app || {};
  const kernel = u.kernel || {};
  $('app-ver-row').textContent = app.hasUpdate ? `v${app.current} → v${app.latest}` : `v${app.current}（已是最新）`;
  $('app-ver-row').className = app.hasUpdate ? 'state-warn' : 'state-ok';
  $('kernel-ver-row').textContent = kernel.hasUpdate ? `${kernel.current} → ${kernel.latest}` : `${kernel.current}（已是最新）`;
  $('kernel-ver-row').className = kernel.hasUpdate ? 'state-warn' : 'state-ok';

  const busy = Boolean(u.updating);
  $('btn-check-update').disabled = busy || Boolean(u.checking);
  $('btn-check-update').textContent = u.checking ? '检查中…' : '检查更新';
  $('btn-update-kernel').hidden = !kernel.hasUpdate;
  $('btn-update-kernel').disabled = busy;

  const prog = u.updateProgress;
  $('upd-progress-wrap').hidden = !prog || (!busy && !(prog && prog.percent > 0 && prog.percent < 100));
  if (prog) {
    $('upd-progress-bar').style.width = `${prog.percent || 0}%`;
    $('upd-progress-msg').textContent = prog.message || '';
  }
  if (app.hasUpdate) {
    $('upd-hint').innerHTML = `发现应用新版本 v${app.latest}，请到飞牛应用中心更新应用本体。`;
  }
}

async function loadLog() {
  try {
    const data = await api(`/logs?file=${encodeURIComponent(logChannel)}`);
    const box = $('log');
    const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
    box.textContent = data.text || '(空)';
    if (atBottom) box.scrollTop = box.scrollHeight;
  } catch (err) {
    $('log').textContent = `读取日志失败：${err.message}`;
  }
}

function bind() {
  $('btn-install').addEventListener('click', async () => {
    $('btn-install').disabled = true;
    try {
      await api('/runtime/install', { method: 'POST' });
    } catch (err) {
      /* 下一次轮询会显示错误 */
    }
    refresh();
  });

  $('btn-retry').addEventListener('click', async () => {
    try {
      await api('/runtime/install?force=0', { method: 'POST' });
    } catch (err) {
      /* ignore */
    }
    refresh();
  });

  $('btn-restart').addEventListener('click', async () => {
    $('btn-restart').disabled = true;
    try {
      await api('/gateway/restart', { method: 'POST' });
    } catch (err) {
      /* ignore */
    }
    setTimeout(() => {
      $('btn-restart').disabled = false;
      refresh();
    }, 1500);
  });

  $('btn-check-update').addEventListener('click', async () => {
    $('btn-check-update').disabled = true;
    try {
      await api('/update/check');
    } catch (err) {
      /* ignore */
    }
    refresh();
  });

  $('btn-update-kernel').addEventListener('click', async () => {
    $('btn-update-kernel').disabled = true;
    try {
      await api('/update/kernel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
    } catch (err) {
      /* ignore */
    }
    refresh();
  });

  $('btn-webapp').addEventListener('click', async () => {
    $('btn-webapp').disabled = true;
    $('btn-webapp').textContent = '安装中…';
    try {
      const r = await api('/webapp/install', { method: 'POST' });
      if (!r.ok) throw new Error(r.error || '安装失败');
    } catch (err) {
      alert(`安装对话界面失败：${err.message}`);
    }
    $('btn-webapp').textContent = '修复对话界面';
    $('btn-webapp').disabled = false;
    refresh();
  });

  $('btn-chat').addEventListener('click', () => {
    window.location.href = `${PREFIX}/`;
  });

  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      logChannel = tab.dataset.log;
      loadLog();
    });
  }
}

bind();
refresh();
loadLog();
setInterval(refresh, 3000);
setInterval(loadLog, 5000);
