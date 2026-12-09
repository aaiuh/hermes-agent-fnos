'use strict';
/**
 * 反向代理：把 /app/hermes-agent/ 下除面板 API 之外的请求转发到本机 Gateway（HTTP + WebSocket）。
 *
 * 统一网关已经校验过飞牛登录态并通过 X-Trim-User* Header 提供身份；
 * 这里保留这些 Header 原样转给 Gateway，并补上 X-Forwarded-Prefix，方便上游生成子路径链接。
 */

const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');

function injectUser(req, headers) {
  const uid = req.headers['x-trim-userid'];
  const name = req.headers['x-trim-username'];
  const isAdmin = req.headers['x-trim-isadmin'];
  if (uid) headers['x-trim-userid'] = String(uid);
  if (name) headers['x-trim-username'] = String(name);
  if (isAdmin) headers['x-trim-isadmin'] = String(isAdmin);
  return headers;
}

function proxyHttp(req, res, target) {
  const headers = injectUser(req, {
    ...req.headers,
    host: `127.0.0.1:${target.port}`,
    'x-forwarded-host': req.headers.host || '',
    'x-forwarded-proto': 'http',
    'x-forwarded-prefix': target.prefix,
  });

  const options = {
    host: '127.0.0.1',
    port: target.port,
    method: req.method,
    path: target.path,
    headers,
  };

  const upstream = http.request(options, (up) => {
    res.writeHead(up.statusCode || 502, up.headers);
    up.pipe(res);
  });
  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    }
    res.end(JSON.stringify({ error: 'gateway_unavailable', detail: err.message }));
  });
  req.pipe(upstream);
}

/** 最小 WebSocket 隧道：握手后纯 TCP 双向转发，不解析帧。 */
function proxyUpgrade(req, socket, head, target) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const upstream = net.connect(target.port, '127.0.0.1', () => {
    const headerLines = [
      `GET ${target.path} HTTP/1.1`,
      `Host: 127.0.0.1:${target.port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      `Sec-WebSocket-Version: ${req.headers['sec-websocket-version'] || '13'}`,
    ];
    for (const name of ['x-trim-userid', 'x-trim-username', 'x-trim-isadmin']) {
      if (req.headers[name]) headerLines.push(`${name}: ${req.headers[name]}`);
    }
    if (req.headers['sec-websocket-protocol']) {
      headerLines.push(`Sec-WebSocket-Protocol: ${req.headers['sec-websocket-protocol']}`);
    }
    upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`);
    if (head && head.length) upstream.write(head);
  });

  const accept = crypto
    .createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');

  upstream.once('data', (chunk) => {
    const text = chunk.toString('latin1');
    const is101 = /^HTTP\/1\.[01] 101/.test(text);
    if (!is101) {
      socket.destroy();
      upstream.destroy();
      return;
    }
    const protoMatch = text.match(/sec-websocket-protocol:\s*([^\r\n]+)/i);
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
    ];
    if (protoMatch) lines.push(`Sec-WebSocket-Protocol: ${protoMatch[1].trim()}`);
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });

  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
}

module.exports = { proxyHttp, proxyUpgrade };
