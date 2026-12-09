'use strict';
/**
 * 路径与运行环境解析。
 *
 * 飞牛在生命周期脚本里提供 TRIM_* 变量，cmd/main 把它们映射成 HERMES_FNOS_* 传给面板；
 * 面板在开发环境下也用默认值兜底，方便本地调试。
 */

const path = require('node:path');
const fs = require('node:fs');

const env = process.env;

const appDir = path.resolve(env.HERMES_FNOS_APP || path.join(__dirname, '..', '..'));
const varDir = path.resolve(env.HERMES_FNOS_VAR || path.join(appDir, '..', 'var'));
const dataDir = path.resolve(env.HERMES_FNOS_DATA || path.join(env.HERMES_HOME || appDir, 'data'));

function readManifestVersion() {
  try {
    const text = fs.readFileSync(path.join(appDir, 'manifest'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^version\s*=\s*(.+)$/);
      if (m) return m[1].trim().replace(/^"|"$/g, '');
    }
  } catch (err) {
    /* ignore */
  }
  return env.HERMES_FNOS_APP_VERSION || '0.0.0';
}

function readRuntimeEnv() {
  const file = env.HERMES_RUNTIME_ENV || path.join(appDir, 'config', 'runtime.env');
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx <= 0) continue;
      out[trimmed.slice(0, idx)] = trimmed.slice(idx + 1);
    }
  } catch (err) {
    /* ignore */
  }
  return out;
}

const runtimeEnv = readRuntimeEnv();

module.exports = {
  appDir,
  varDir,
  dataDir,
  socketPath: env.HERMES_FNOS_SOCKET || path.join(appDir, 'hermes-agent.sock'),
  gatewayPrefix: env.HERMES_GATEWAY_PREFIX || '/app/hermes-agent',
  monitorTokenFile: env.HERMES_MONITOR_TOKEN_FILE || path.join(varDir, 'monitor.token'),
  appVersion: readManifestVersion(),
  hermesVersion: runtimeEnv.HERMES_VERSION || '1.0.0',
  runtimeEnv,
  runtimeEnvFile: env.HERMES_RUNTIME_ENV || path.join(appDir, 'config', 'runtime.env'),
  configFile: path.join(dataDir, 'fnos-panel.json'),
  logFile: env.HERMES_FNOS_LOG || path.join(varDir, 'info.log'),
};
