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
const { log } = require('./log').create(paths.varDir);

const state = {
  state: 'stopped', // stopped | starting | running | stopping | error
  pid: 0,
  port: 0,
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

async function pickPort(preferred) {
  for (let i = 0; i < 20; i += 1) {
    const port = preferred + i * 10000;
    if (port > 65000) break;
    if (await portFree(port)) return port;
  }
  return preferred;
}

function childEnv(port) {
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
    HERMES_WEBAPP_DIST: runtime.webappDir(),
    HERMES_GATEWAY_HOST: '127.0.0.1',
    HERMES_WEBAPP_URL: `http://127.0.0.1:${port}`,
    TZ: loadConfig().timezone,
    LANG: process.env.LANG || 'zh_CN.UTF-8',
    _HERMES_PYTHON: python,
  };
}

async function waitPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port }, () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => resolve(false));
      sock.setTimeout(1000, () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return true;
    if (child && child.exitCode !== null) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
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

  const cfg = loadConfig();
  const port = await pickPort(cfg.gatewayPort);
  ensureWebappEnabled(port);
  const kernel = runtime.kernelDirForRun();
  const python = path.join(runtime.venvDir(), 'bin', 'python');
  const logPath = path.join(paths.dataDir, 'logs', 'gateway.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const out = fs.createWriteStream(logPath, { flags: 'a' });

  emit({ state: 'starting', port, detail: '正在启动 Gateway', startedAt: Date.now() });
  log(`启动 Gateway：port=${port} cwd=${kernel}`);

  // 上游 1.0 由 gateway 自己的 HTTP 监听器提供 WebApp，config.yaml 里 webapp.enabled 需为真；
  // 面板会在首次启动前确保该键已写好（见 ensureWebappEnabled）。
  // --replace：允许接管上次异常退出留下的 host 记录，避免「已有一个 gateway」导致的启动失败。
  child = spawn(python, ['-m', 'hermes_cli.main', 'gateway', 'run', '--quiet', '--replace', '--external-supervisor'], {
    cwd: kernel,
    env: childEnv(port),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.pipe(out);
  child.stderr.pipe(out);
  fs.writeFileSync(pidFile(), String(child.pid), { mode: 0o600 });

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

  const ok = await waitPort(port, 120_000);
  if (ok) {
    emit({ state: 'running', pid: child ? child.pid : 0, detail: '运行中' });
    log(`Gateway 就绪：127.0.0.1:${port}`);
  } else {
    emit({ state: 'error', detail: '网关启动超时，请查看 gateway.log' });
    log('Gateway 启动超时');
  }
  return status();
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
