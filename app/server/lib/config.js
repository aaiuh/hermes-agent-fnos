'use strict';
/** 面板配置持久化（与 Hermes 自身的 config.yaml 分开，避免冲突）。 */

const fs = require('node:fs');
const path = require('node:path');

const paths = require('./paths');

const DEFAULTS = {
  // 网关端口（仅本机回环，不对外暴露，统一网关通过 socket 反向代理）。
  gatewayPort: 8642,
  // Dashboard 端口，按需在面板里启动。
  dashboardPort: 9119,
  // 是否允许从外部直接访问面板端口（默认关闭，仅统一网关可用）。
  externalAccess: false,
  // 时区，用于 Hermes 定时任务。
  timezone: process.env.TZ || 'Asia/Shanghai',
  // 语言：auto 跟随飞牛系统语言。
  language: 'zh-CN',
  // 首次启动自动准备运行时。
  autoInstallRuntime: true,
};

let cache = null;

function loadConfig() {
  if (cache) return cache;
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(paths.configFile, 'utf8'));
  } catch (err) {
    stored = {};
  }
  if (process.env.HERMES_FNOS_GATEWAY_PORT) {
    const port = Number.parseInt(process.env.HERMES_FNOS_GATEWAY_PORT, 10);
    if (Number.isInteger(port) && port > 0 && port < 65536) stored.gatewayPort = port;
  }
  cache = { ...DEFAULTS, ...stored };
  return cache;
}

function saveConfig(patch) {
  const current = loadConfig();
  const next = { ...current };
  for (const [key, value] of Object.entries(patch || {})) {
    if (!(key in DEFAULTS)) continue;
    if (typeof DEFAULTS[key] === 'number') {
      const num = Number(value);
      if (!Number.isFinite(num)) continue;
      next[key] = num;
    } else if (typeof DEFAULTS[key] === 'boolean') {
      next[key] = Boolean(value);
    } else {
      next[key] = String(value).slice(0, 200);
    }
  }
  try {
    fs.mkdirSync(path.dirname(paths.configFile), { recursive: true });
    fs.writeFileSync(paths.configFile, JSON.stringify(next, null, 2), { mode: 0o600 });
  } catch (err) {
    /* ignore */
  }
  cache = next;
  return next;
}

module.exports = { loadConfig, saveConfig, DEFAULTS };
