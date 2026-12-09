'use strict';
/**
 * 服务端口选择。
 *
 * 与已装版本保持完全一致的约定：
 *   默认 gateway=8642、dashboard=9119、webapp=9120
 *   被占用时回退到 28642 / 29119 / 29120
 *   选择结果持久化到 ${TRIM_PKGVAR}/service-ports.json，重启沿用上次成功的端口。
 *
 * 这样覆盖安装后，原有反向代理、防火墙规则、外部访问地址都不用改。
 */

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

const SERVICE_PORTS = { gateway: 8642, dashboard: 9119, webapp: 9120 };
const ALTERNATIVES = { gateway: 28642, dashboard: 29119, webapp: 29120 };
const NAMES = Object.keys(SERVICE_PORTS);
const RECORD_VERSION = 1;

function validPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function portAvailable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') resolve(false);
      else if (err.code === 'EADDRNOTAVAIL') resolve(true);
      else resolve(true);
    });
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

function createServicePorts({ varDir, log = () => {} }) {
  const file = path.join(varDir, 'service-ports.json');
  const env = process.env;

  // 1. 环境变量显式指定（与已装版本同名）
  const requested = {};
  for (const name of NAMES) {
    const raw = env[`${name.toUpperCase()}_PORT`];
    if (raw === undefined || raw === '') continue;
    const num = Number(raw);
    if (!/^[1-9]\d{0,4}$/.test(String(raw)) || !validPort(num)) {
      throw new Error(`Invalid ${name.toUpperCase()}_PORT`);
    }
    requested[name] = num;
  }

  // 2. 上次成功的记录优先
  const selected = {};
  let saved = null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && data.version === RECORD_VERSION && data.ports && typeof data.ports === 'object') {
      saved = data.ports;
    } else {
      throw new Error('Invalid service port record');
    }
  } catch (err) {
    if (err.code !== 'ENOENT') log(`服务端口记录不可读，按默认值处理：${err.message}`);
  }

  for (const name of NAMES) {
    const record = saved && saved[name];
    if (record && validPort(record.port)) {
      // 用户显式指定了不同端口时尊重用户
      if (!requested[name] || requested[name] === record.preferred) selected[name] = record.port;
      else selected[name] = requested[name];
    } else {
      selected[name] = requested[name] || SERVICE_PORTS[name];
    }
    // 用户指定的端口若与记录不同，视为换端口
    if (requested[name] && requested[name] !== selected[name]) selected[name] = requested[name];
  }

  /** 确认端口可用；被占用则回退到备选端口。 */
  async function confirm(name) {
    const wanted = selected[name];
    const preferred = requested[name] || SERVICE_PORTS[name];
    if (await portAvailable(wanted)) {
      persist(name, wanted, preferred);
      return wanted;
    }
    const alt = ALTERNATIVES[name];
    if (validPort(alt) && (await portAvailable(alt))) {
      log(`${name} 端口 ${wanted} 被占用，改用 ${alt}`);
      selected[name] = alt;
      persist(name, alt, preferred, wanted);
      return alt;
    }
    // 备选也被占用：顺延寻找空闲端口
    for (let p = alt + 1; p <= Math.min(alt + 100, 65535); p += 1) {
      if (await portAvailable(p)) {
        log(`${name} 端口 ${wanted}/${alt} 均被占用，改用 ${p}`);
        selected[name] = p;
        persist(name, p, preferred, wanted);
        return p;
      }
    }
    throw new Error(`${name} 端口 ${wanted} 不可用`);
  }

  function persist(name, port, preferred, previous) {
    try {
      const current = readRecord(file);
      current[name] = previous !== undefined ? { port, preferred, previous } : { port, preferred };
      fs.mkdirSync(varDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ version: RECORD_VERSION, ports: current }, null, 2), { mode: 0o600 });
    } catch (err) {
      log(`写服务端口记录失败：${err.message}`);
    }
  }

  function readRecord(file) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && data.version === RECORD_VERSION && data.ports) return data.ports;
    } catch (err) {
      /* 忽略 */
    }
    return {};
  }

  return { get: (name) => selected[name], confirm, SERVICE_PORTS };
}

module.exports = { createServicePorts, portAvailable, SERVICE_PORTS, ALTERNATIVES };
