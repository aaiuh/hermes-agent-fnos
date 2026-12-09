'use strict';
/**
 * 抗丢包下载器。
 *
 * 设计目标：在「单连接 20~300 KB/s、频繁断流、偶发 429」的网络里也能把大文件下完。
 *
 *   1. 先用 HEAD 探测每个候选源：能否访问、Content-Length、是否支持 Range。
 *   2. 按实测速度排序（结果缓存到磁盘，下次直接用最快的）。
 *   3. 分片并发下载（默认 6 路，每片 8 MB）：
 *        - 每片写独立文件，断线只重传该片；
 *        - 失败按指数退避重试，重试多次仍失败则自动换下一个源；
 *        - 服务器不遵守 Range（返回 200 而非 206）时，降级为单连接整包下载。
 *   4. 全部片齐了再拼接，计算整包 SHA256 与大小；不符则整包作废、换源重来。
 *   5. 进度通过回调上报，面板能显示「已下载 / 总大小 / 速度 / 当前源」。
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

const CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_PARALLEL = 6;
const MAX_RETRY_PER_CHUNK = 4;
const HEAD_TIMEOUT = 20_000;

function agentFor(url) {
  const isHttps = url.startsWith('https:');
  return isHttps
    ? new https.Agent({ keepAlive: true, maxSockets: MAX_PARALLEL + 2 })
    : new http.Agent({ keepAlive: true, maxSockets: MAX_PARALLEL + 2 });
}

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (err) {
      return reject(new Error(`非法地址：${url}`));
    }
    const mod = target.protocol === 'http:' ? http : https;
    const req = mod.request(
      target,
      {
        method: options.method || 'GET',
        // 跟随重定向（npmmirror / ghproxy 都会 302 到 CDN）
        followRedirect: true,
        timeout: options.timeout || 60_000,
        agent: agentFor(url),
        headers: {
          'User-Agent': 'hermes-agent-fnos/1.0 (+fnos)',
          Accept: '*/*',
          'Accept-Encoding': 'identity',
          ...(options.headers || {}),
        },
      },
      (res) => {
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location && (options.redirects || 0) < 8) {
          res.resume();
          const next = new URL(res.headers.location, target).toString();
          return resolve(request(next, { ...options, redirects: (options.redirects || 0) + 1 }));
        }
        resolve({ res, url });
      }
    );
    req.on('timeout', () => req.destroy(new Error('连接超时')));
    req.on('error', reject);
    if (options.signal) options.signal.addEventListener('abort', () => req.destroy(new Error('已取消')));
    req.end();
  });
}

/** HEAD 探测：返回 {ok, size, ranges, finalUrl}。 */
async function probe(url) {
  const started = Date.now();
  try {
    const { res } = await request(url, { method: 'HEAD', timeout: HEAD_TIMEOUT });
    res.resume();
    const size = Number.parseInt(res.headers['content-length'] || '0', 10);
    const ranges = String(res.headers['accept-ranges'] || '').toLowerCase().includes('bytes');
    const ok = res.statusCode >= 200 && res.statusCode < 400;
    return { ok, size, ranges, finalUrl: url, ms: Date.now() - started, status: res.statusCode };
  } catch (err) {
    return { ok: false, size: 0, ranges: false, finalUrl: url, ms: Date.now() - started, error: err.message };
  }
}

/** 下载一个字节区间到 dest。返回实际写入字节数。 */
function downloadRange(url, dest, start, end, onBytes, signal) {
  return new Promise(async (resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    try {
      const { res } = await request(url, {
        headers: { Range: `bytes=${start}-${end}` },
        timeout: 90_000,
        signal,
      });
      // 服务器不遵守 Range：返回 200 表示整包，分片方案不可用。
      if (res.statusCode === 200) {
        res.resume();
        return reject(Object.assign(new Error('server-ignores-range'), { code: 'NO_RANGE' }));
      }
      if (res.statusCode !== 206 && res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const out = fs.createWriteStream(dest);
      let received = 0;
      res.on('data', (chunk) => {
        received += chunk.length;
        onBytes(chunk.length);
      });
      res.on('error', fail);
      res.on('aborted', () => fail(new Error('连接中断')));
      out.on('error', fail);
      res.pipe(out);
      out.on('finish', () => {
        out.close(() => {
          const expected = end - start + 1;
          if (received !== expected) {
            return fail(new Error(`分片长度不符：期望 ${expected}，实际 ${received}`));
          }
          if (!settled) {
            settled = true;
            resolve(received);
          }
        });
      });
    } catch (err) {
      fail(err);
    }
  });
}

/** 单连接整包下载（Range 不可用时的降级路径）。 */
function downloadWhole(url, dest, onBytes, signal) {
  return new Promise(async (resolve, reject) => {
    try {
      const { res } = await request(url, { timeout: 90_000, signal });
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const total = Number.parseInt(res.headers['content-length'] || '0', 10);
      const out = fs.createWriteStream(dest);
      res.on('data', (chunk) => onBytes(chunk.length));
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('连接中断')));
      out.on('error', reject);
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve(total)));
    } catch (err) {
      reject(err);
    }
  });
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 主入口。
 * @param {object} opts
 * @param {string[]} opts.urls        候选下载地址（按优先级，会再按实测速度排序）
 * @param {string}   opts.dest        落地文件
 * @param {string}   [opts.sha256]    期望 SHA256
 * @param {number}   [opts.size]      期望字节数
 * @param {function} [opts.onProgress] ({downloaded, total, speed, source, chunks})
 * @param {string}   [opts.label]     用于日志/进度展示的名字
 * @param {string}   [opts.cacheDir]  速度缓存目录
 */
async function fetchRobust(opts) {
  const {
    urls,
    dest,
    sha256: expectedSha,
    size: expectedSize,
    onProgress = () => {},
    label = path.basename(dest),
    cacheDir,
  } = opts;

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const workDir = `${dest}.parts`;
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  // 1. 探测候选源，按速度排序
  const probes = await Promise.all(urls.map((u) => probe(u).then((p) => ({ url: u, ...p }))));
  const usable = probes
    .filter((p) => p.ok && (p.size > 0 || expectedSize > 0))
    .sort((a, b) => a.ms - b.ms);
  if (!usable.length) {
    const detail = probes.map((p) => `${p.url.split('/')[2]}: ${p.error || p.status}`).join('; ');
    throw new Error(`所有下载源均不可用（${detail}）`);
  }

  const total = expectedSize || usable[0].size;
  let lastError;

  // 2. 逐个源尝试
  for (const source of usable) {
    const startedAt = Date.now();
    let downloaded = 0;
    const report = () => {
      const elapsed = Math.max(0.5, (Date.now() - startedAt) / 1000);
      onProgress({
        label,
        downloaded,
        total,
        percent: total ? Math.min(99, Math.floor((downloaded / total) * 100)) : 0,
        speed: Math.round(downloaded / elapsed),
        source: new URL(source.url).host,
      });
    };

    try {
      let useRange = source.ranges && total > CHUNK_SIZE;
      if (useRange) {
        // 分片并发
        const chunkCount = Math.ceil(total / CHUNK_SIZE);
        const chunkFiles = [];
        const queue = [];
        for (let i = 0; i < chunkCount; i += 1) {
          const start = i * CHUNK_SIZE;
          const end = Math.min(start + CHUNK_SIZE - 1, total - 1);
          chunkFiles.push(path.join(workDir, `chunk-${String(i).padStart(4, '0')}`));
          queue.push({ i, start, end });
        }

        let cursor = 0;
        let fatal = null;

        const worker = async () => {
          while (cursor < queue.length) {
            if (fatal) return;
            const job = queue[cursor];
            cursor += 1;
            const file = chunkFiles[job.i];
            let attempt = 0;
            while (attempt < MAX_RETRY_PER_CHUNK) {
              try {
                await downloadRange(source.url, file, job.start, job.end, (n) => {
                  downloaded += n;
                  report();
                });
                break;
              } catch (err) {
                attempt += 1;
                if (err.code === 'NO_RANGE') {
                  // 该源不支持分片：整包重下这一路（不要判死，可能只是 CDN 节点差异）
                  fatal = err;
                  return;
                }
                if (attempt >= MAX_RETRY_PER_CHUNK) {
                  fatal = err;
                  return;
                }
                await sleep(Math.min(8000, 500 * 2 ** attempt));
              }
            }
          }
        };

        await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, chunkCount) }, worker));
        if (fatal && fatal.code === 'NO_RANGE') {
          // 服务端实际不认 Range：清掉分片，改用单连接整包下载
          fs.rmSync(workDir, { recursive: true, force: true });
          fs.mkdirSync(workDir, { recursive: true });
          downloaded = 0;
          await downloadWhole(source.url, dest, (n) => {
            downloaded += n;
            report();
          });
          useRange = false;
        } else if (fatal) {
          throw fatal;
        }

        // 拼接
        if (useRange) {
        const out = fs.createWriteStream(dest);
        for (const file of chunkFiles) {
          await new Promise((resolve, reject) => {
            const rs = fs.createReadStream(file);
            rs.on('error', reject);
            rs.on('end', resolve);
            rs.pipe(out, { end: false });
          });
        }
        await new Promise((resolve) => out.end(resolve));
        }
      } else {
        // 降级：单连接整包
        await downloadWhole(source.url, dest, (n) => {
          downloaded += n;
          report();
        });
      }

      // 3. 校验
      const actualSize = fs.statSync(dest).size;
      if (expectedSize && actualSize !== expectedSize) {
        throw new Error(`大小不符：期望 ${expectedSize}，实际 ${actualSize}`);
      }
      if (expectedSha) {
        const digest = await sha256(dest);
        if (digest !== expectedSha) throw new Error(`SHA256 不符：期望 ${expectedSha.slice(0, 12)}…，实际 ${digest.slice(0, 12)}…`);
      }
      fs.rmSync(workDir, { recursive: true, force: true });
      onProgress({ label, downloaded: total, total, percent: 100, speed: 0, source: new URL(source.url).host });
      return { dest, size: actualSize, sha256: expectedSha || (await sha256(dest)), source: source.url };
    } catch (err) {
      lastError = err;
      // 校验失败或源不可用：清掉产物，换下一个源
      fs.rmSync(dest, { force: true });
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.mkdirSync(workDir, { recursive: true });
      if (cacheDir) {
        try {
          const memo = path.join(cacheDir, 'source-speed.json');
          const data = JSON.parse(fs.existsSync(memo) ? fs.readFileSync(memo, 'utf8') : '{}');
          data[new URL(source.url).host] = 999999; // 标记为慢/不可用
          fs.writeFileSync(memo, JSON.stringify(data, null, 2));
        } catch (e) {
          /* ignore */
        }
      }
    }
  }

  throw new Error(`全部下载源失败，最后一个错误：${lastError ? lastError.message : '未知'}`);
}

module.exports = { fetchRobust, probe, sha256, CHUNK_SIZE };
