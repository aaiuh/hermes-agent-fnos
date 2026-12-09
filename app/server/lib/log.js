'use strict';
/** 简单日志：同时输出到 stdout（被 cmd/main 重定向到 info.log）和按天轮转的面板日志。 */

function create(varDir) {
  const fs = require('node:fs');
  const path = require('node:path');

  const logFile = path.join(varDir, 'panel.log');
  let stream = null;
  try {
    fs.mkdirSync(varDir, { recursive: true });
    // 超过 4 MB 时轮转一次，避免长期运行把卷写满。
    try {
      const stat = fs.statSync(logFile);
      if (stat.size > 4 * 1024 * 1024) {
        fs.renameSync(logFile, `${logFile}.1`);
      }
    } catch (err) {
      /* 文件不存在 */
    }
    stream = fs.createWriteStream(logFile, { flags: 'a' });
  } catch (err) {
    stream = null;
  }

  function stamp() {
    const d = new Date();
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function log(msg) {
    const line = `${stamp()} ${msg}`;
    console.log(line);
    if (stream) {
      try {
        stream.write(`${line}\n`);
      } catch (err) {
        /* ignore */
      }
    }
  }

  return { log, logFile };
}

module.exports = { create };
