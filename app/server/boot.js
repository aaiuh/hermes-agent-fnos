'use strict';
/**
 * Hermes Agent for fnOS — 面板服务入口。
 *
 * 职责：
 *   1. 在 ${TRIM_APPDEST}/hermes-agent.sock 上监听 Unix Socket（飞牛统一网关转发到这里）。
 *   2. 以 /app/hermes-agent 为前缀提供：管理面板静态页、面板 API、以及到 Python Gateway 的反向代理（含 WebSocket）。
 *   3. 托管 Python 运行时的准备过程（首启下载 Python + uv，按上游 uv.lock 安装依赖），并把进度暴露给面板。
 *   4. 拉起并守护 Hermes Gateway 进程。
 *
 * 仅使用 Node.js 内置模块，不依赖 npm 安装，因此安装包可以很小且离线可安装。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const paths = require('./lib/paths');
const { log, logFile } = require('./lib/log').create(paths.varDir);
const { loadConfig, saveConfig } = require('./lib/config');
const runtime = require('./lib/runtime');
const gateway = require('./lib/gateway');
const proxy = require('./lib/proxy');
const update = require('./lib/update');

const PREFIX = paths.gatewayPrefix;

const state = {
  startedAt: Date.now(),
  booting: true,
  message: '正在启动',
  lastError: '',
};

function sendJson(res, code, body) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function stripPrefix(url) {
  if (!url.startsWith(PREFIX)) return null;
  const rest = url.slice(PREFIX.length);
  return rest === '' ? '/' : rest;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
};

function serveStatic(req, res, rest) {
  const clean = decodeURIComponent(rest.split('?')[0]);
  const uiRoot = path.join(paths.appDir, 'app', 'ui');
  let rel = clean === '/' ? '/index.html' : clean;
  const target = path.normalize(path.join(uiRoot, rel));
  if (!target.startsWith(uiRoot + path.sep) && target !== uiRoot) {
    return sendJson(res, 400, { error: 'bad path' });
  }
  fs.readFile(target, (err, data) => {
    if (err) {
      // 单页应用回退：未知路径返回 index.html。
      return fs.readFile(path.join(uiRoot, 'index.html'), (err2, html) => {
        if (err2) return sendJson(res, 404, { error: 'not found' });
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(html);
      });
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function handleApi(req, res, rest) {
  const url = new URL(rest, 'http://local');
  const route = url.pathname.replace(/^\/api/, '');
  const method = req.method || 'GET';

  if (route === '/health') {
    return sendJson(res, 200, {
      ok: true,
      app: paths.appVersion,
      hermes: paths.hermesVersion,
      uptime: Math.floor((Date.now() - state.startedAt) / 1000),
      runtime: runtime.status(),
      gateway: gateway.status(),
    });
  }

  if (route === '/status') {
    return sendJson(res, 200, {
      app: paths.appVersion,
      hermes: paths.hermesVersion,
      runtime: runtime.status(),
      gateway: gateway.status(),
      webapp: { ready: runtime.webappReady(), dir: runtime.webappDir() },
      ports: { gateway: gateway.status().port, webapp: gateway.status().webappPort || 0 },
      update: update.status(),
      config: loadConfig(),
    });
  }

  if (route === '/update/check') {
    const result = await update.check();
    return sendJson(res, 200, result);
  }

  if (route === '/update/kernel' && method === 'POST') {
    const body = await readBody(req);
    let payload = {};
    try {
      payload = JSON.parse(body.toString('utf8') || '{}');
    } catch (err) {
      /* 允许空 body */
    }
    const result = await update.updateKernel(payload.version);
    return sendJson(res, 200, result);
  }

  if (route === '/webapp/install' && method === 'POST') {
    try {
      const dir = await runtime.ensureWebapp();
      return sendJson(res, 200, { ok: true, dir });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  if (route === '/runtime/install' && method === 'POST') {
    runtime.ensure({ force: url.searchParams.get('force') === '1' });
    return sendJson(res, 202, { ok: true, runtime: runtime.status() });
  }

  if (route === '/gateway/start' && method === 'POST') {
    gateway.start();
    return sendJson(res, 200, { ok: true, gateway: gateway.status() });
  }

  if (route === '/gateway/stop' && method === 'POST') {
    await gateway.stop();
    return sendJson(res, 200, { ok: true, gateway: gateway.status() });
  }

  if (route === '/gateway/restart' && method === 'POST') {
    await gateway.restart();
    return sendJson(res, 200, { ok: true, gateway: gateway.status() });
  }

  if (route === '/logs') {
    const which = (url.searchParams.get('file') || 'gateway').replace(/[^a-z0-9._-]/gi, '');
    const file = path.join(paths.dataDir, 'logs', `${which}.log`);
    const fallback = path.join(paths.varDir, 'info.log');
    const target = fs.existsSync(file) ? file : fallback;
    let text = '';
    try {
      const stat = fs.statSync(target);
      const start = Math.max(0, stat.size - 256 * 1024);
      const fd = fs.openSync(target, 'r');
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      text = buf.toString('utf8');
    } catch (err) {
      text = `(无法读取日志：${err.message})`;
    }
    return sendJson(res, 200, { file: target, text });
  }

  if (route === '/config') {
    if (method === 'POST') {
      const body = await readBody(req);
      let patch = {};
      try {
        patch = JSON.parse(body.toString('utf8') || '{}');
      } catch (err) {
        return sendJson(res, 400, { error: 'invalid json' });
      }
      const next = saveConfig(patch);
      return sendJson(res, 200, { ok: true, config: next });
    }
    return sendJson(res, 200, { config: loadConfig() });
  }

  return sendJson(res, 404, { error: 'unknown api', route });
}

function createServer() {
  return http.createServer((req, res) => {
    const rest = stripPrefix(req.url || '/');
    if (rest === null) {
      // 健康检查 / 直接访问根路径。
      if ((req.url || '') === '/' || (req.url || '').startsWith('/health')) {
        return sendJson(res, 200, { ok: true, app: 'hermes-agent', prefix: PREFIX });
      }
      res.writeHead(302, { Location: PREFIX + '/' });
      return res.end();
    }
    if (rest.startsWith('/api')) {
      handleApi(req, res, rest).catch((err) => {
        log(`API 处理失败：${err.stack || err.message}`);
        sendJson(res, 500, { error: err.message });
      });
      return;
    }
    // 面板自己的路由：/api/* 由 handleApi 处理。
    // 其余全部交给 Hermes Gateway（官方 WebApp、它的 HTTP API 与 WebSocket）。
    const gw = gateway.status();
    const query = (req.url || '').includes('?') ? (req.url || '').slice((req.url || '').indexOf('?')) : '';
    // servePort 是实际提供 WebApp 的端口（上游 1.0 由 gateway 自己的监听器提供），
    // 回退到 gateway 端口以兼容旧行为。
    const target = gw.servePort || gw.port;
    if (gw.state === 'running' && target) {
      proxy.proxyHttp(req, res, { port: target, path: rest + query, prefix: PREFIX });
      return;
    }
    // Gateway 尚未就绪：面板自己的静态资源（/、/app.js、/app.css、/images/*）仍然可访问；
    // 其余路径属于 Hermes WebApp，提示稍后重试。
    const panelFiles = /^\/(panel(\/.*)?|app\.js|app\.css|images\/)/;
    if (rest === '/' || panelFiles.test(rest)) {
      serveStatic(req, res, rest);
      return;
    }
    sendJson(res, 503, {
      error: 'gateway_not_ready',
      detail: gateway.status().detail || 'Gateway 正在启动',
      runtime: runtime.status().state,
    });
  });
}

function cleanupSocket() {
  try {
    if (fs.existsSync(paths.socketPath)) fs.unlinkSync(paths.socketPath);
  } catch (err) {
    log(`清理 socket 失败：${err.message}`);
  }
}

async function main() {
  log(`启动面板 v${paths.appVersion}（Hermes ${paths.hermesVersion}）`);
  log(`日志文件：${logFile}`);

  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(path.join(paths.dataDir, 'logs'), { recursive: true });
  fs.mkdirSync(paths.varDir, { recursive: true });

  runtime.onProgress((s) => {
    state.message = s.message;
  });

  gateway.onChange((s) => {
    log(`Gateway 状态：${s.state} ${s.detail || ''}`);
  });

  // 启动运行时准备（异步，不阻塞面板）。
  runtime.ensure({});

  cleanupSocket();
  const server = createServer();
  server.keepAliveTimeout = 65_000;

  server.on('upgrade', (req, socket, head) => {
    const rest = stripPrefix(req.url || '/');
    const gw = gateway.status();
    const target = gw.servePort || gw.port;
    if (rest !== null && gw.state === 'running' && target) {
      proxy.proxyUpgrade(req, socket, head, { port: target, path: rest });
      return;
    }
    socket.destroy();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(paths.socketPath, () => {
      try {
        fs.chmodSync(paths.socketPath, 0o666);
      } catch (err) {
        log(`设置 socket 权限失败：${err.message}`);
      }
      log(`监听 Unix Socket：${paths.socketPath}`);
      resolve();
    });
  });

  // 网关以独立端口在本机运行，反向代理即可；准备完成后启动。
  runtime.whenReady().then(() => {
    gateway.start();
  }).catch((err) => {
    state.lastError = err.message;
    log(`运行时不可用：${err.message}`);
  });

  const shutdown = async (signal) => {
    log(`收到 ${signal}，准备退出`);
    try {
      await gateway.stop();
    } catch (err) {
      log(`停止网关失败：${err.message}`);
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  process.on('uncaughtException', (err) => log(`未捕获异常：${err.stack || err.message}`));
  process.on('unhandledRejection', (err) => log(`未处理的 Promise 拒绝：${err && (err.stack || err.message)}`));

  state.booting = false;
  log('面板已就绪');
}

main().catch((err) => {
  log(`面板启动失败：${err.stack || err.message}`);
  process.exit(1);
});
