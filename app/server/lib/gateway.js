'use strict';
/**
 * Hermes Gateway 进程管理。
 *
 * 上游启动方式：在 Hermes 内核目录下用虚拟环境入口启动
 *   python -m hermes_cli.main gateway run --quiet
 * 面板负责：按需拉起、健康检查、优雅停止（TERM → 超时 KILL）、异常退出记录。
 */

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const paths = require('./paths');
const runtime = require('./runtime');
const { loadConfig } = require('./config');
const { createServicePorts } = require('./ports');
const { log } = require('./log').create(paths.varDir);

const state = {
  state: 'stopped', // stopped | starting | running | stopping | error
  pid: 0,
  port: 0,
  webappPort: 0,
  servePort: 0,
  detail: '',
  lastExit: null,
  startedAt: 0,
};

let child = null;
const listeners = new Set();

function emit(patch) {
  Object.assign(state, patch);
  for (const fn of listeners) {
    try {
      fn({ ...state });
    } catch (err) {
      /* ignore */
    }
  }
}

function onChange(fn) {
  listeners.add(fn);
}

function status() {
  return { ...state };
}

function pidFile() {
  return path.join(paths.dataDir, 'gateway.pid');
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

function childEnv(port, webappPort) {
  const kernel = runtime.kernelDirForRun();
  const venv = runtime.venvDir();
  const python = path.join(venv, 'bin', 'python');
  return {
    ...process.env,
    PATH: `${path.join(venv, 'bin')}:${path.dirname(runtime.pythonDir() + '/x')}:${process.env.PATH}`,
    PYTHONPATH: kernel,
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    HOME: paths.dataDir,
    HERMES_HOME: paths.dataDir,
    HERMES_CONFIG_DIR: paths.dataDir,
    HERMES_GATEWAY_PORT: String(port),
    // 上游支持用环境变量指定预构建的 WebApp 产物目录，避免在 NAS 上装 Node 与前端构建链。
    HERMES_WEBAPP_DIST: runtime.webappPath(),
    HERMES_GATEWAY_HOST: '127.0.0.1',
    HERMES_WEBAPP_URL: `http://127.0.0.1:${port}`,
    // 与已装版本一致的端口环境变量名
    GATEWAY_PORT: String(port),
    WEBAPP_PORT: String(webappPort),
    TZ: loadConfig().timezone,
    LANG: process.env.LANG || 'zh_CN.UTF-8',
    _HERMES_PYTHON: python,
  };
}

async function waitPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeOnce(port)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/** 单次 TCP 连通探测。用 resolve 幂等保证不会重复触发。 */
function probeOnce(port) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch (err) {
        /* ignore */
      }
      resolve(ok);
    };
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
    sock.setTimeout(2000, () => finish(false));
  });
}

/**
 * 确保 Hermes 配置里启用了 WebApp（1.0 起对话界面由 gateway 自己提供）。
 * 只做最小改动：文件不存在就创建，存在但缺 webapp 段就补上，已有配置一律不动。
 */
function ensureWebappEnabled(port) {
  const fs = require('node:fs');
  const configPath = path.join(paths.dataDir, 'config.yaml');
  let text = '';
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    text = '';
  }
  if (/(^|\n)webapp:\s*\n(?:[ \t]+.*\n)*?[ \t]+enabled:\s*true/m.test(text)) {
    return;
  }
  if (text.trim() === '') {
    fs.writeFileSync(
      configPath,
      `# 由 Hermes Agent for fnOS 自动生成：对话界面由 gateway 提供\nwebapp:\n  enabled: true\n  host: 127.0.0.1\n  port: ${port}\n`,
      { mode: 0o600 }
    );
    log(`已创建默认配置：${configPath}`);
    return;
  }
  if (/(^|\n)webapp:/.test(text)) {
    log('config.yaml 已有 webapp 段但未启用，请在 WebApp 设置中开启（不自动改写用户配置）');
    return;
  }
  fs.writeFileSync(configPath, `${text.replace(/\s*$/, '')}\n\nwebapp:\n  enabled: true\n  host: 127.0.0.1\n  port: ${port}\n`, {
    mode: 0o600,
  });
  log('已在 config.yaml 追加 webapp 段并启用');
}

/**
 * 清掉指向已退出进程的 gateway host 记录。
 * 上游用 <HERMES_HOME>/.local/state/hermes/gateway-locks/host-gateway.json 做单例判定，
 * 进程被强杀时会留下陈旧记录，导致后续启动报「已有一个 gateway」。
 */
function clearStaleHostRecord() {
  const lockDir = path.join(paths.dataDir, '.local', 'state', 'hermes', 'gateway-locks');
  const record = path.join(lockDir, 'host-gateway.json');
  try {
    const data = JSON.parse(fs.readFileSync(record, 'utf8'));
    const pid = Number(data.pid);
    let alive = false;
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (err) {
        alive = false;
      }
    }
    if (!alive) {
      fs.rmSync(record, { force: true });
      log(`已清理失效的 gateway 记录（pid=${pid}）`);
    }
  } catch (err) {
    /* 记录不存在或不可读，无需处理 */
  }
}

async function start() {
  if (state.state === 'running' || state.state === 'starting') return status();
  if (!runtime.isReady()) {
    emit({ state: 'stopped', detail: '运行时尚未就绪' });
    return status();
  }

  clearStaleHostRecord();

  const ports = createServicePorts({ varDir: paths.varDir, log });
  const port = await ports.confirm('gateway');
  const webappPort = await ports.confirm('webapp');
  ensureWebappEnabled(webappPort);
  const kernel = runtime.kernelDirForRun();
  const python = path.join(runtime.venvDir(), 'bin', 'python');
  const logPath = path.join(paths.dataDir, 'logs', 'gateway.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const out = fs.createWriteStream(logPath, { flags: 'a' });

  emit({ state: 'starting', port, webappPort, detail: '正在启动 Gateway', startedAt: Date.now() });
  log(`启动 Gateway：port=${port} cwd=${kernel}`);

  // 上游 1.0 由 gateway 自己的 HTTP 监听器提供 WebApp，config.yaml 里 webapp.enabled 需为真；
  // 面板会在首次启动前确保该键已写好（见 ensureWebappEnabled）。
  // --replace：允许接管上次异常退出留下的 host 记录，避免「已有一个 gateway」导致的启动失败。
  child = spawn(python, ['-m', 'hermes_cli.main', 'gateway', 'run', '--quiet', '--replace', '--external-supervisor'], {
    cwd: kernel,
    env: childEnv(port, webappPort),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.pipe(out);
  child.stderr.pipe(out);
  // 注意：上游可能写 JSON 记录到同一位置，这里只在文件不存在时写简单 pid，
  // 避免破坏上游用于 --replace 判定的记录。
  try {
    if (!fs.existsSync(pidFile())) fs.writeFileSync(pidFile(), String(child.pid), { mode: 0o600 });
  } catch (err) {
    /* ignore */
  }

  child.on('exit', (code, signal) => {
    log(`Gateway 退出：code=${code} signal=${signal}`);
    emit({ state: 'stopped', pid: 0, detail: `已退出（code=${code} signal=${signal || '-'}）`, lastExit: { code, signal, at: Date.now() } });
    try {
      fs.rmSync(pidFile(), { force: true });
    } catch (err) {
      /* ignore */
    }
    child = null;
  });

  // 上游 1.0 由 gateway 自己的监听器提供 WebApp（webapp.port），
  // 因此优先探测 webapp 端口，其次再试 gateway 端口。
  // 上游 1.0 由 gateway 自己的监听器提供 WebApp（webapp.port），
  // 因此优先探测 webapp 端口，其次再试 gateway 端口。
  const candidates = webappPort && webappPort !== port ? [webappPort, port] : [port];
  let readyPort = 0;
  for (const candidate of candidates) {
    if (await waitPort(candidate, 60_000)) {
      readyPort = candidate;
      break;
    }
  }

  if (readyPort) {
    emit({ state: 'running', pid: currentPid(), webappPort, servePort: readyPort, detail: '运行中' });
    log(`Gateway 就绪：127.0.0.1:${readyPort}`);
  } else if (child && child.exitCode === null) {
    // 进程还在：可能仍在初始化，转后台复查，不误报失败。
    emit({ state: 'starting', detail: '仍在初始化，稍后自动确认' });
    log('Gateway 进程存活但端口未就绪，转为后台复查');
    monitorReady(port, webappPort);
  } else {
    emit({ state: 'error', detail: '网关启动失败，请查看 gateway.log' });
    log('Gateway 启动失败');
  }
  return status();
}

/** 进程存活但端口尚未就绪时的后台复查（不依赖 child 引用，避免 --replace 后失效）。 */
function monitorReady(port, webappPort) {
  const candidates = webappPort && webappPort !== port ? [webappPort, port] : [port];
  let tries = 0;
  const timer = setInterval(async () => {
    tries += 1;
    if (state.state === 'running') {
      clearInterval(timer);
      return;
    }
    for (const candidate of candidates) {
      if (await waitPort(candidate, 1_500)) {
        clearInterval(timer);
        emit({ state: 'running', pid: currentPid(), webappPort, servePort: candidate, detail: '运行中' });
        log(`Gateway 就绪（复查确认）：127.0.0.1:${candidate}`);
        return;
      }
    }
    if (tries >= 40) {
      clearInterval(timer);
      emit({ state: 'error', detail: '网关长时间未监听端口，请查看 gateway.log' });
      log('Gateway 复查超时');
    }
  }, 3_000);
}

/** 从 pid 文件读取当前 gateway 进程号。 */
function currentPid() {
  try {
    const raw = fs.readFileSync(pidFile(), 'utf8');
    const data = JSON.parse(raw);
    if (data && Number.isInteger(data.pid)) return data.pid;
  } catch (err) {
    /* 旧格式可能是纯数字 */
    try {
      const raw = fs.readFileSync(pidFile(), 'utf8').trim();
      const num = Number.parseInt(raw, 10);
      if (Number.isInteger(num)) return num;
    } catch (e) {
      /* ignore */
    }
  }
  return child ? child.pid : 0;
}

async function stop() {
  if (!child) {
    emit({ state: 'stopped', pid: 0, detail: '' });
    return status();
  }
  emit({ state: 'stopping', detail: '正在停止 Gateway' });
  const pid = child.pid;
  child.kill('SIGTERM');
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (!child || child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  if (child && child.exitCode === null) {
    log('Gateway 未在 15 秒内退出，强制结束');
    child.kill('SIGKILL');
  }
  child = null;
  try {
    fs.rmSync(pidFile(), { force: true });
  } catch (err) {
    /* ignore */
  }
  emit({ state: 'stopped', pid: 0, detail: '' });
  return status();
}

async function restart() {
  await stop();
  return start();
}

module.exports = { start, stop, restart, status, onChange, portFree };
