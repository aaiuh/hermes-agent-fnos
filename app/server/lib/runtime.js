'use strict';
/**
 * Python 运行时准备。
 *
 * 安装包**不带** Python、uv 和依赖 wheel（那样会 1 GB 以上），而是在首次启动时：
 *   1. 下载私有 CPython 3.14（python-build-standalone install_only），校验 SHA256；
 *   2. 下载 uv，校验 SHA256；
 *   3. 用 uv 按随包的上游 pyproject.toml / uv.lock 创建虚拟环境并安装依赖，
 *      优先使用国内 PyPI 镜像，失败回退官方源。
 *
 * 所有下载与安装状态都通过 progress 回调暴露给面板，用户能看到进度。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const downloader = require('./download');

const paths = require('./paths');
const { log } = require('./log').create(paths.varDir);

const env = paths.runtimeEnv;
const ARCH_MAP = { x64: 'x86_64', arm64: 'aarch64' };
const hostArch = ARCH_MAP[process.arch];

const state = {
  state: 'idle', // idle | downloading | installing | ready | error
  step: '',
  message: '尚未开始',
  percent: 0,
  error: '',
  startedAt: 0,
  finishedAt: 0,
};

const listeners = new Set();
let currentPromise = null;
let readyResolve = null;
let readyReject = null;
const readyPromise = new Promise((resolve, reject) => {
  readyResolve = resolve;
  readyReject = reject;
});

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

function onProgress(fn) {
  listeners.add(fn);
}

/** 写入运行时清单，供下次启动快速判定与面板显示。 */
function writeMarker(kernelDirUsed) {
  try {
    fs.writeFileSync(
      markerFile(),
      JSON.stringify(
        {
          hermes: paths.hermesVersion,
          python: env.PYTHON_VERSION,
          uv: env.UV_VERSION,
          arch: hostArch,
          kernel: kernelDirUsed || kernelDir(),
          installedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
  } catch (err) {
    log(`写运行时清单失败：${err.message}`);
  }
}

function status() {
  return { ...state, arch: hostArch || process.arch };
}

/**
 * 目录布局与已装版本保持一致（覆盖安装时可以直接复用已下载的运行时）：
 *   ${HERMES_HOME}/data/venv               Python 虚拟环境
 *   ${HERMES_HOME}/data/python             私有 CPython
 *   ${HERMES_HOME}/data/bin/uv             uv
 *   ${HERMES_HOME}/data/packaged-kernels/  Hermes 内核源码（按 commit 分目录）
 *   ${HERMES_HOME}/data/.fnos-runtime.json 运行时清单
 */
function runtimeRoot() {
  return paths.dataDir;
}

function venvDir() {
  return path.join(paths.dataDir, 'venv');
}

function pythonDir() {
  return path.join(paths.dataDir, 'python');
}

function uvBinary() {
  return path.join(paths.dataDir, 'bin', 'uv');
}

function markerFile() {
  return path.join(paths.dataDir, '.fnos-runtime.json');
}

function kernelRoot() {
  return path.join(paths.dataDir, 'packaged-kernels');
}

/** 当前生效的内核目录。已装版本用 active.json 记录选择，这里兼容读取。 */
function kernelDir() {
  const active = path.join(kernelRoot(), 'active.json');
  try {
    const data = JSON.parse(fs.readFileSync(active, 'utf8'));
    if (data && data.commit) {
      const candidate = path.join(kernelRoot(), String(data.commit), 'src');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch (err) {
    /* 没有 active.json */
  }
  return path.join(kernelRoot(), hostArch + '-' + paths.hermesVersion, 'src');
}

/** 供 gateway.js 使用：返回已安装的内核目录（未安装时也返回预期路径）。 */
function kernelDirForRun() {
  return kernelDir();
}

function isReady() {
  try {
    const marker = JSON.parse(fs.readFileSync(markerFile(), 'utf8'));
    if (marker.hermes) {
      return fs.existsSync(path.join(venvDir(), 'bin', 'python')) &&
        fs.existsSync(path.join(kernelDir(), 'pyproject.toml')) &&
        fs.existsSync(path.join(webappDir(), 'index.html'));
    }
  } catch (err) {
    /* 没有我们的清单，继续看是否可复用旧版本运行时 */
  }
  return reuseExistingRuntime();
}

/**
 * 复用已有运行时（覆盖安装场景）。
 *
 * 已安装的旧版本把运行时放在同一套目录里：data/venv、data/python、data/bin/uv、data/packaged-kernels。
 * 因为我们的布局与它一致，覆盖安装后这些文件都还在，直接复用即可，用户不用重新下载 800 MB。
 *
 * 复用条件同时校验：
 *   - venv/bin/python 存在且可以运行
 *   - 能导入 hermes_cli / gateway
 *   - 存在可用的内核源码目录
 */
function reuseExistingRuntime() {
  const py = path.join(venvDir(), 'bin', 'python');
  if (!fs.existsSync(py)) return false;
  const kernel = kernelDir();
  if (!fs.existsSync(path.join(kernel, 'pyproject.toml'))) return false;
  try {
    const { execFileSync } = require('node:child_process');
    execFileSync(py, ['-c', 'import hermes_cli, gateway'], {
      cwd: kernel,
      timeout: 60_000,
      stdio: 'ignore',
      env: { ...process.env, HERMES_HOME: paths.dataDir, PYTHONPATH: kernel, PYTHONNOUSERSITE: '1' },
    });
    return true;
  } catch (err) {
    log(`复用的旧运行时不可用：${err.message.split('\n')[0]}`);
    return false;
  }
}

/** 旧运行时可用、但 WebApp 产物不在我们期望的位置时，找回可用的前端目录。 */
function locateWebapp() {
  if (fs.existsSync(path.join(webappDir(), 'index.html'))) return webappDir();
  // 旧版本可能把前端放在内核目录的 apps/desktop/dist-webapp
  const candidates = [
    path.join(kernelDir(), 'apps', 'desktop', 'dist-webapp'),
    path.join(paths.appDir, 'webapp'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      log(`使用已有的 WebApp 产物：${dir}`);
      return dir;
    }
  }
  return webappDir();
}

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('重定向过多'));
    let target;
    try {
      target = new URL(url);
    } catch (err) {
      return reject(new Error(`非法地址：${url}`));
    }
    const mod = target.protocol === 'http:' ? http : https;
    const req = mod.get(
      target,
      {
        timeout: 60_000,
        headers: {
          'User-Agent': `hermes-agent-fnos/${paths.appVersion}`,
          Accept: '*/*',
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return resolve(download(new URL(res.headers.location, target).toString(), dest, redirects + 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`下载失败 HTTP ${res.statusCode}：${url}`));
        }
        const total = Number.parseInt(res.headers['content-length'] || '0', 10);
        let received = 0;
        const tmp = `${dest}.part`;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const out = fs.createWriteStream(tmp);
        res.on('data', (chunk) => {
          received += chunk.length;
          if (total > 0) {
            const pct = Math.min(99, Math.floor((received / total) * 100));
            emit({ percent: pct, message: `${state.step} ${pct}%（${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB）` });
          }
        });
        res.pipe(out);
        out.on('finish', () => {
          out.close(() => {
            fs.renameSync(tmp, dest);
            resolve(dest);
          });
        });
        out.on('error', reject);
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('下载超时')));
    req.on('error', reject);
  });
}

/**
 * 用抗丢包下载器取一个资产：多源、分片、续传、校验。
 * @param {string[]} urls 候选地址
 * @param {string} dest 落地路径
 * @param {string} expectedSha 期望 SHA256（可为空）
 * @param {number} expectedSize 期望大小（可为空）
 * @param {string} label 展示名
 */
async function fetchAsset(urls, dest, expectedSha, expectedSize, label) {
  if (fs.existsSync(dest)) {
    const digest = await sha256(dest);
    if ((!expectedSha || digest === expectedSha) && (!expectedSize || fs.statSync(dest).size === expectedSize)) {
      return dest;
    }
    log(`${label} 本地文件校验不通过，重新下载`);
    fs.rmSync(dest, { force: true });
  }
  emit({ state: 'downloading', step: label, percent: 0, message: `${label} 开始下载` });
  await downloader.fetchRobust({
    urls,
    dest,
    sha256: expectedSha || undefined,
    size: expectedSize || undefined,
    label,
    cacheDir: path.join(runtimeRoot(), 'cache'),
    onProgress: (p) => {
      emit({
        state: 'downloading',
        step: label,
        percent: p.percent,
        message: `${label} ${p.percent}%（${(p.downloaded / 1048576).toFixed(1)} / ${(p.total / 1048576).toFixed(1)} MB，${(p.speed / 1048576).toFixed(2)} MB/s，${p.source}）`,
      });
    },
  });
  log(`${label} 下载完成`);
  return dest;
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (d) => hash.update(d));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd || runtimeRoot(),
      env: { ...process.env, ...(opts.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const onData = (buf) => {
      out += buf.toString('utf8');
      if (out.length > 200_000) out = out.slice(-100_000);
      const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
      if (lines.length) emit({ message: (opts.label ? `${opts.label}：` : '') + lines.slice(-1)[0].slice(0, 160) });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${path.basename(cmd)} 退出码 ${code}\n${out.slice(-1500)}`));
    });
  });
}

async function fetchChecked(url, dest, expectedSha, label) {
  if (fs.existsSync(dest)) {
    const digest = await sha256(dest);
    if (!expectedSha || digest === expectedSha) return dest;
    log(`${label} 校验失败，重新下载`);
    fs.rmSync(dest, { force: true });
  }
  emit({ state: 'downloading', step: label, percent: 0, message: `${label} 开始下载` });
  await download(url, dest);
  const digest = await sha256(dest);
  if (expectedSha && digest !== expectedSha) {
    fs.rmSync(dest, { force: true });
    throw new Error(`${label} SHA256 校验失败（期望 ${expectedSha.slice(0, 12)}…，实际 ${digest.slice(0, 12)}…）`);
  }
  log(`${label} 下载并校验完成`);
  return dest;
}

async function extractTarGz(archive, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  await run('tar', ['-xzf', archive, '-C', destDir], { label: '解压' });
}

async function ensurePython() {
  const pythonHome = pythonDir();
  const bin = path.join(pythonHome, 'bin', 'python3');
  if (fs.existsSync(bin)) return bin;

  const archiveName = env[`PYTHON_ARCHIVE_${hostArch}`];
  const archiveSha = env[`PYTHON_SHA256_${hostArch}`];
  const archiveSize = Number.parseInt(env[`PYTHON_SIZE_${hostArch}`] || '0', 10);
  if (!archiveName) throw new Error(`不支持的架构：${process.arch}`);

  const archive = path.join(runtimeRoot(), 'cache', archiveName);
  const urls = [
    `${env.PYTHON_URL_BASE_PRIMARY}/${archiveName}`,
    `${env.PYTHON_URL_BASE_FALLBACK}/${archiveName}`,
    `${env.PYTHON_URL_BASE_CN}/${archiveName}`,
  ].filter(Boolean);

  await fetchAsset(urls, archive, archiveSha, archiveSize, `Python ${env.PYTHON_VERSION}`);

  emit({ state: 'installing', step: '解压 Python', message: '解压 Python 运行时' });
  const tmpDir = `${pythonHome}.tmp`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  await extractTarGz(archive, tmpDir);
  const inner = path.join(tmpDir, 'python');
  fs.rmSync(pythonHome, { recursive: true, force: true });
  if (fs.existsSync(inner)) fs.renameSync(inner, pythonHome);
  else fs.renameSync(tmpDir, pythonHome);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(archive, { force: true });

  if (!fs.existsSync(bin)) throw new Error('解压后未找到 Python 可执行文件');
  await run(bin, ['-c', 'import ssl, sqlite3, ctypes; print("ok")'], { label: '自检' });
  log(`Python 就绪：${bin}`);
  return bin;
}

async function ensureUv() {
  const bin = uvBinary();
  if (fs.existsSync(bin)) return bin;

  const wheelName = env[`UV_WHEEL_${hostArch}`];
  const wheelSha = env[`UV_WHEEL_SHA256_${hostArch}`];
  const wheelPath = env[`UV_WHEEL_PATH_${hostArch}`];
  const wheelSize = Number.parseInt(env[`UV_WHEEL_SIZE_${hostArch}`] || '0', 10);
  if (!wheelName || !wheelPath) throw new Error(`不支持的架构：${process.arch}`);

  const wheel = path.join(runtimeRoot(), 'cache', wheelName);
  const hosts = [env.UV_WHEEL_HOST_PRIMARY, env.UV_WHEEL_HOST_FALLBACK, env.UV_WHEEL_HOST_LAST].filter(Boolean);
  const urls = hosts.map((h) => `${h}/${wheelPath}/${wheelName}`);

  await fetchAsset(urls, wheel, wheelSha, wheelSize, `uv ${env.UV_VERSION}`);

  emit({ state: 'installing', step: '安装 uv', message: '解压 uv' });
  const extractDir = path.join(runtimeRoot(), '.uvtmp');
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });
  await run('unzip', ['-q', wheel, '-d', extractDir], { label: 'uv' });
  const candidate = path.join(extractDir, `uv-${env.UV_VERSION}.data`, 'scripts', 'uv');
  const candidateAlt = path.join(extractDir, 'uv', 'uv');
  if (!fs.existsSync(candidate) && !fs.existsSync(candidateAlt)) {
    throw new Error('uv wheel 结构异常（找不到 uv 可执行文件）');
  }
  const source = fs.existsSync(candidate) ? candidate : candidateAlt;
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.copyFileSync(source, bin);
  fs.chmodSync(bin, 0o755);
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.rmSync(wheel, { force: true });
  await run(bin, ['--version'], { label: 'uv 自检' });
  log(`uv 就绪：${bin}`);
  return bin;
}

/**
 * 安装 Hermes 内核源码。
 * 源码来自 GitHub Release 资产 hermes-src.tar.gz（由本仓库 CI 打好的内核包）；
 * 如果没配资产名，则退回上游 tag 源码压缩包（只用于开发调试）。
 */
async function ensureKernel() {
  const dir = kernelDir();
  if (fs.existsSync(path.join(dir, 'pyproject.toml'))) return dir;

  const repo = env.HERMES_REPO || 'aaiuh/hermes-agent-fnos';
  const assetName = `hermes-${paths.hermesVersion}-kernel.tar.gz`;
  const base = `https://github.com/${repo}/releases/download/v${paths.appVersion}/${assetName}`;
  const archive = path.join(runtimeRoot(), 'cache', assetName);
  const expected = (env[`HERMES_KERNEL_SHA256_${hostArch}`] || env.HERMES_KERNEL_SHA256 || '').trim();
  const size = Number.parseInt(env[`HERMES_KERNEL_SIZE_${hostArch}`] || env.HERMES_KERNEL_SIZE || '0', 10);
  // 国内直连 GitHub Release 常常很慢，按顺序尝试直连与镜像；下载器会再按实测速度排序。
  const urls = [base, `https://ghproxy.net/${base}`, `https://gh-proxy.com/${base}`];

  await fetchAsset(urls, archive, expected || '', size || 0, `Hermes ${paths.hermesVersion} 内核`);

  emit({ state: 'installing', step: 'Hermes 内核', message: '解压 Hermes 内核' });
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await extractTarGz(archive, dir);
  if (!fs.existsSync(path.join(dir, 'pyproject.toml'))) {
    const entries = fs.readdirSync(dir);
    const inner = entries
      .map((e) => path.join(dir, e))
      .find((p) => fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, 'pyproject.toml')));
    if (!inner) throw new Error('内核归档中缺少 pyproject.toml');
    for (const entry of fs.readdirSync(inner)) {
      fs.renameSync(path.join(inner, entry), path.join(dir, entry));
    }
    fs.rmSync(inner, { recursive: true, force: true });
  }
  fs.rmSync(archive, { force: true });
  return dir;
}

/**
 * 下载并安装 Hermes 官方 WebApp 前端产物（纯静态文件，两架构通用）。
 * 上游支持 HERMES_WEBAPP_DIST 指定预构建目录，因此这里把 CI 构建好的包解压到
 * runtime/webapp，启动 Gateway 时通过环境变量指过去，用户设备无需 Node 与前端构建。
 */
async function ensureWebapp() {
  const dir = path.join(runtimeRoot(), 'webapp');
  if (fs.existsSync(path.join(dir, 'index.html'))) return dir;

  const repo = env.HERMES_REPO || 'aaiuh/hermes-agent-fnos';
  const assetName = `hermes-${paths.hermesVersion}-webapp.tar.gz`;
  const base = `https://github.com/${repo}/releases/download/v${paths.appVersion}/${assetName}`;
  const archive = path.join(runtimeRoot(), 'cache', assetName);
  const expected = (env.HERMES_WEBAPP_SHA256 || '').trim();
  const size = Number.parseInt(env.HERMES_WEBAPP_SIZE || '0', 10);
  const urls = [base, `https://ghproxy.net/${base}`, `https://gh-proxy.com/${base}`];

  await fetchAsset(urls, archive, expected || '', size || 0, 'WebApp 前端');
  emit({ state: 'installing', step: 'WebApp', message: '解压 WebApp 前端' });
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await extractTarGz(archive, dir);
  if (!fs.existsSync(path.join(dir, 'index.html'))) {
    const entries = fs.readdirSync(dir);
    const inner = entries
      .map((e) => path.join(dir, e))
      .find((p) => fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, 'index.html')));
    if (inner) {
      for (const entry of fs.readdirSync(inner)) fs.renameSync(path.join(inner, entry), path.join(dir, entry));
      fs.rmSync(inner, { recursive: true, force: true });
    }
  }
  if (!fs.existsSync(path.join(dir, 'index.html'))) throw new Error('WebApp 归档结构异常（缺少 index.html）');
  fs.rmSync(archive, { force: true });
  return dir;
}

function webappDir() {
  return path.join(runtimeRoot(), 'webapp');
}

function webappReady() {
  return fs.existsSync(path.join(locateWebapp(), 'index.html'));
}

async function ensureVenv(python, uv, kernel) {
  const venv = venvDir();
  const py = path.join(venv, 'bin', 'python');
  const envVars = {
    UV_CACHE_DIR: path.join(runtimeRoot(), 'cache', 'uv'),
    UV_PYTHON: python,
    UV_PYTHON_DOWNLOADS: 'never',
    UV_LINK_MODE: 'copy',
    // 关键：uv sync 默认把依赖装到项目目录下的 .venv，
    // 必须用 UV_PROJECT_ENVIRONMENT 指向我们的私有 venv，否则装错地方。
    UV_PROJECT_ENVIRONMENT: venv,
    VIRTUAL_ENV: venv,
    PATH: `${path.dirname(python)}:${process.env.PATH}`,
    HOME: paths.dataDir,
    TMPDIR: process.env.TMPDIR || '/tmp',
    PYTHONUNBUFFERED: '1',
  };

  if (!fs.existsSync(py)) {
    emit({ state: 'installing', step: '虚拟环境', message: '创建 Python 虚拟环境' });
    fs.rmSync(venv, { recursive: true, force: true });
    await run(uv, ['venv', '--python', python, venv], { env: envVars, label: 'venv' });
  }

  // 已装过且 lock 未变则跳过（以 uv.lock 的 sha256 作为指纹）。
  const lockFile = path.join(kernel, 'uv.lock');
  let lockSha = '';
  if (fs.existsSync(lockFile)) lockSha = (await sha256(lockFile)).slice(0, 32);
  const fingerprint = path.join(venv, '.fnos-lock-sha');
  try {
    if (fs.readFileSync(fingerprint, 'utf8').trim() === lockSha) {
      log('依赖已安装且 uv.lock 未变化，跳过');
      return venv;
    }
  } catch (err) {
    /* 没有指纹，继续安装 */
  }

  const indexArgs = env.PYPI_INDEX_PRIMARY
    ? [
        '--default-index', env.PYPI_INDEX_PRIMARY,
        '--index', env.PYPI_INDEX_FALLBACK || 'https://pypi.org/simple',
      ]
    : [];

  // 与上游 Dockerfile / pm/environment.py 的服务器安装方式保持一致：
  //   uv sync --frozen --all-packages --compile-bytecode --no-install-project --extra all --extra messaging ...
  // [all] 不含 messaging，消息网关适配器需要显式加 --extra messaging；extras 只增不删，
  // 某个 extra 在该版本不存在时 uv 会忽略。
  const EXTRAS = ['all', 'messaging', 'web', 'mcp', 'anthropic', 'google', 'otlp', 'documents'];
  const extraArgs = [];
  for (const extra of EXTRAS) extraArgs.push('--extra', extra);

  const args = fs.existsSync(lockFile)
    ? ['sync', '--frozen', '--all-packages', '--no-install-project', '--python', py, ...extraArgs, ...indexArgs]
    : ['pip', 'install', '--python', py, '--upgrade', '-e', '.[all,messaging,web,mcp]', ...indexArgs];

  emit({ state: 'installing', step: 'Hermes 依赖', percent: 50, message: '安装 Hermes 依赖包（可能需要数分钟）' });
  try {
    await run(uv, args, { cwd: kernel, env: envVars, label: 'uv' });
  } catch (err) {
    log(`主源安装失败，改用官方 PyPI：${err.message}`);
    emit({ message: '主镜像失败，改用官方 PyPI 重试' });
    const fallbackArgs = fs.existsSync(lockFile)
      ? ['sync', '--frozen', '--all-packages', '--no-install-project', '--python', py, ...extraArgs,
         '--default-index', env.PYPI_INDEX_LAST || env.PYPI_INDEX_FALLBACK || 'https://pypi.org/simple']
      : ['pip', 'install', '--python', py, '--upgrade', '-e', '.[all,messaging,web,mcp]'];
    await run(uv, fallbackArgs, { cwd: kernel, env: envVars, label: 'uv' });
  }

  fs.writeFileSync(fingerprint, lockSha, 'utf8');

  // 自检：hermes 入口可导入。
  emit({ state: 'installing', step: '自检', message: '校验 Hermes 入口' });
  await run(py, ['-c', 'import hermes_cli, gateway, ruamel.yaml, fastapi, uvicorn; print("ok")'], {
    cwd: kernel,
    env: envVars,
    label: '自检',
  });
  return venv;
}

async function install(force) {
  const started = Date.now();
  emit({ state: 'installing', step: '准备', percent: 0, message: '开始准备运行时', error: '', startedAt: started });

  if (!hostArch) throw new Error(`不支持的 CPU 架构：${process.arch}`);
  fs.mkdirSync(runtimeRoot(), { recursive: true });

  if (force) {
    for (const sub of ['venv', 'python', 'src', 'bin']) {
      fs.rmSync(path.join(runtimeRoot(), sub), { recursive: true, force: true });
    }
    fs.rmSync(markerFile(), { force: true });
  }

  const python = await ensurePython();
  const uv = await ensureUv();
  const kernel = await ensureKernel();
  await ensureVenv(python, uv, kernel);
  try {
    await ensureWebapp();
  } catch (err) {
    // WebApp 拉不到不影响面板使用，启动时 Gateway 会提示需要构建；
    // 面板「更新」页可以单独重试。
    log(`WebApp 前端准备失败（不影响面板）：${err.message}`);
  }

  writeMarker(kernel);
  emit({ state: 'ready', step: '完成', percent: 100, message: '运行时已就绪', finishedAt: Date.now() });
  log(`运行时准备完成，用时 ${((Date.now() - started) / 1000).toFixed(0)} 秒`);
}

function ensure(options = {}) {
  if (currentPromise) return currentPromise;

  // 已装好 Python/venv/内核、只缺对话界面时，单独补装 WebApp，不重跑整套。
  const baseReady =
    fs.existsSync(path.join(venvDir(), 'bin', 'python')) &&
    fs.existsSync(path.join(kernelDir(), 'pyproject.toml')) &&
    reuseExistingRuntime();
  if (baseReady && !webappReady() && !options.force) {
    currentPromise = ensureWebapp()
      .then(() => {
        emit({ state: 'ready', percent: 100, message: '运行时已就绪' });
        readyResolve({ venv: venvDir(), kernel: kernelDir() });
      })
      .catch((err) => {
        currentPromise = null;
        emit({ state: 'ready', percent: 100, message: `面板可用，对话界面待安装：${err.message}` });
        log(`WebApp 补装失败：${err.message}`);
        readyResolve({ venv: venvDir(), kernel: kernelDir() });
      });
    return currentPromise;
  }

  if (isReady() && !options.force) {
    const reused = reuseExistingRuntime();
    emit({
      state: 'ready',
      percent: 100,
      message: reused ? '已复用原有运行时' : '运行时已就绪',
    });
    if (reused) log(`复用已有运行时：${venvDir()}`);
    writeMarker();
    readyResolve({ venv: venvDir(), kernel: kernelDir() });
    return Promise.resolve();
  }
  currentPromise = install(Boolean(options.force))
    .then(() => {
      readyResolve({ venv: venvDir(), kernel: kernelDir() });
    })
    .catch((err) => {
      currentPromise = null;
      emit({ state: 'error', error: err.message, message: `准备失败：${err.message}` });
      log(`运行时准备失败：${err.stack || err.message}`);
      // 用 pending Promise 让面板在用户点重试前保持等待，而不是反复失败重试。
      return new Promise(() => {});
    });
  return currentPromise;
}

function whenReady() {
  return readyPromise;
}

module.exports = {
  ensure,
  kernelDirForRun,
  whenReady,
  status,
  onProgress,
  isReady,
  venvDir,
  pythonDir,
  webappDir,
  webappPath: locateWebapp,
  webappReady,
  ensureWebapp,
  runtimeRoot,
  readyPromise,
};
