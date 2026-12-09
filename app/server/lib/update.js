'use strict';
/**
 * 应用内自更新。
 *
 * 两件事：
 *   1. 检查本应用（aaiuh/hermes-agent-fnos）是否有新版本，以及 Hermes 内核是否有新版本。
 *   2. 下载并落地新内核：下载 → 校验 → 解压到 runtime/src 的版本目录 → 原子切换。
 *
 * 注意：应用本体（.fpk）的替换由飞牛应用中心完成，面板只负责「发现 + 引导」；
 * 内核更新由面板自己完成，不需要重装应用，用户配置/会话/技能全部保留。
 */

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

const paths = require('./paths');
const runtime = require('./runtime');
const { log } = require('./log').create(paths.varDir);

const APP_REPO = process.env.HERMES_APP_REPO || 'aaiuh/hermes-agent-fnos';
const UPSTREAM_REPO = 'NousResearch/hermes-agent';

const state = {
  checking: false,
  checkedAt: 0,
  app: { current: paths.appVersion, latest: '', hasUpdate: false, url: '', notes: '' },
  kernel: { current: paths.hermesVersion, latest: '', hasUpdate: false, url: '', notes: '' },
  updating: false,
  updateProgress: null,
  error: '',
};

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
  return JSON.parse(JSON.stringify(state));
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        timeout: 20_000,
        headers: {
          'User-Agent': `hermes-agent-fnos/${paths.appVersion}`,
          Accept: 'application/vnd.github+json',
          ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return resolve(getJson(new URL(res.headers.location, url).toString()));
        }
        if (res.statusCode === 404) {
          res.resume();
          return resolve(null);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} ${url}`));
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          body += d;
          if (body.length > 4_000_000) req.destroy(new Error('响应过大'));
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

/** 版本比较：只比较数字段，忽略前缀 v。 */
function newer(latest, current) {
  const a = String(latest).replace(/^v/i, '').split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const b = String(current).replace(/^v/i, '').split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

async function check() {
  if (state.checking) return status();
  emit({ checking: true, error: '' });
  try {
    // 本应用新版本
    let appLatest = state.app;
    try {
      const rel = await getJson(`https://api.github.com/repos/${APP_REPO}/releases/latest`);
      if (rel && rel.tag_name) {
        const ver = String(rel.tag_name).replace(/^v/i, '');
        appLatest = {
          current: paths.appVersion,
          latest: ver,
          hasUpdate: newer(ver, paths.appVersion),
          url: rel.html_url || '',
          notes: (rel.body || '').slice(0, 2000),
        };
      }
    } catch (err) {
      log(`检查应用新版本失败：${err.message}`);
    }

    // 内核新版本（只跟正式版）
    let kernelLatest = state.kernel;
    try {
      const rel = await getJson(`https://api.github.com/repos/${UPSTREAM_REPO}/releases/latest`);
      if (rel && rel.tag_name && !rel.prerelease && !rel.draft) {
        const ver = String(rel.tag_name).replace(/^v/i, '');
        kernelLatest = {
          current: paths.hermesVersion,
          latest: ver,
          hasUpdate: newer(ver, paths.hermesVersion),
          url: rel.html_url || '',
          notes: (rel.body || '').slice(0, 2000),
        };
      }
    } catch (err) {
      log(`检查内核新版本失败：${err.message}`);
    }

    emit({ checking: false, checkedAt: Date.now(), app: appLatest, kernel: kernelLatest });
    log(`检查更新完成：应用 ${appLatest.latest || '未知'}（当前 ${paths.appVersion}），内核 ${kernelLatest.latest || '未知'}（当前 ${paths.hermesVersion}）`);
  } catch (err) {
    emit({ checking: false, error: err.message });
  }
  return status();
}

/**
 * 更新内核到指定版本。
 * 下载 <repo>/releases/download/v<应用版本>/hermes-<ver>-kernel.tar.gz，
 * 解压到 runtime/kernels/<ver>/，成功后原子切换 runtime/src。
 */
async function updateKernel(version) {
  const ver = String(version || state.kernel.latest || '').replace(/^v/i, '');
  if (!ver) throw new Error('没有可更新的内核版本');
  if (state.updating) return status();

  emit({ updating: true, error: '', updateProgress: { percent: 0, message: '准备下载内核' } });
  const downloader = require('./download');
  const cacheDir = path.join(runtime.runtimeRoot(), 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const assetName = `hermes-${ver}-kernel.tar.gz`;
  const base = `https://github.com/${APP_REPO}/releases/download/v${ver}/${assetName}`;
  const archive = path.join(cacheDir, assetName);

  try {
    await downloader.fetchRobust({
      urls: [base, `https://ghproxy.net/${base}`, `https://gh-proxy.com/${base}`],
      dest: archive,
      label: `Hermes ${ver} 内核`,
      cacheDir,
      onProgress: (p) => {
        emit({
          updateProgress: {
            percent: p.percent,
            message: `${p.percent}%（${(p.downloaded / 1048576).toFixed(1)} / ${(p.total / 1048576).toFixed(1)} MB，${(p.speed / 1048576).toFixed(2)} MB/s）`,
          },
        });
      },
    });

    emit({ updateProgress: { percent: 100, message: '解压内核' } });
    const target = path.join(runtime.runtimeRoot(), 'kernels', ver);
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });
    await new Promise((resolve, reject) => {
      const { spawn } = require('node:child_process');
      const child = spawn('tar', ['-xzf', archive, '-C', target], { stdio: 'inherit' });
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`解压失败 code=${code}`))));
      child.on('error', reject);
    });
    // 归档内可能多一层目录
    if (!fs.existsSync(path.join(target, 'pyproject.toml'))) {
      const inner = fs
        .readdirSync(target)
        .map((e) => path.join(target, e))
        .find((p) => fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, 'pyproject.toml')));
      if (inner) {
        for (const entry of fs.readdirSync(inner)) fs.renameSync(path.join(inner, entry), path.join(target, entry));
        fs.rmSync(inner, { recursive: true, force: true });
      }
    }
    if (!fs.existsSync(path.join(target, 'pyproject.toml'))) throw new Error('内核归档结构异常');

    // 原子切换：先删旧 src，再把新目录改名过去
    const src = runtime.kernelDirForRun();
    fs.rmSync(src, { recursive: true, force: true });
    fs.renameSync(target, src);
    fs.rmSync(archive, { force: true });

    // 记录新版本，供面板显示（真正的版本号在下一次应用升级时由 runtime.env 更新）
    fs.writeFileSync(
      path.join(runtime.runtimeRoot(), 'kernel-version.json'),
      JSON.stringify({ version: ver, updatedAt: new Date().toISOString() }, null, 2)
    );

    emit({ updating: false, updateProgress: { percent: 100, message: `内核已更新到 ${ver}，请重启服务生效` } });
    log(`内核已更新到 ${ver}`);
    return status();
  } catch (err) {
    emit({ updating: false, error: err.message, updateProgress: { percent: 0, message: `更新失败：${err.message}` } });
    log(`内核更新失败：${err.stack || err.message}`);
    return status();
  }
}

module.exports = { check, updateKernel, status, onChange, newer };
