/*
 * api.js · 浏览器端 HTTP 接口客户端（给操作台的商城/广告位页签用）
 *
 * 与 lib/httpapi.js 的鉴权约定逐字节一致：
 *   sign = HMAC-SHA256( secret, `${METHOD}\n${pathname}\n${sha256hex(rawBody)}\n${ts}\n${nonce}` )
 *   ts 为秒级时间戳（±300s），nonce 每次请求随机 16 位十六进制（600s 内不可重用）
 *
 * 注意：这是「本地演示」用法 —— secret 由浏览器直接持有。
 *      真实接入应由游戏服务端持钥代签（见 README「接入与鉴权」）。
 */
(function (global) {
  'use strict';

  function toHex(buf) {
    var out = '';
    var u8 = new Uint8Array(buf);
    for (var i = 0; i < u8.length; i++) out += u8[i].toString(16).padStart(2, '0');
    return out;
  }

  async function sha256Hex(str) {
    var d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str || '')));
    return toHex(d);
  }

  var keyCache = new Map();
  async function hmacHex(secret, str) {
    var key = keyCache.get(secret);
    if (!key) {
      key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(secret)),
        { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      keyCache.set(secret, key);
    }
    var sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(String(str)));
    return toHex(sig);
  }

  function randHex(nBytes) {
    var b = new Uint8Array(nBytes);
    crypto.getRandomValues(b);
    return toHex(b);
  }

  /**
   * 发一次签名请求。
   * @param {string} method GET | POST
   * @param {string} path   形如 /api/v1/orders（签名用 pathname，不含 query）
   * @param {object} body   POST 体；GET 传 null
   * @param {object} opts   { device, secret, query }
   * @returns {Promise<{status:number, ok:boolean, code:string, msg:string, data:any}>}
   */
  async function call(method, path, body, opts) {
    var o = opts || {};
    if (!o.device || !o.secret) throw new Error('缺少 device / secret');
    var raw = method === 'POST' ? JSON.stringify(body || {}) : '';
    var ts = Math.floor(Date.now() / 1000);
    var nonce = randHex(8);
    var input = method + '\n' + path + '\n' + (await sha256Hex(raw)) + '\n' + ts + '\n' + nonce;
    var sign = await hmacHex(o.secret, input);
    var url = path + (o.query ? '?' + o.query : '');
    var res = await fetch(url, {
      method: method,
      headers: {
        'content-type': 'application/json',
        'x-device': o.device,
        'x-ts': String(ts),
        'x-nonce': nonce,
        'x-sign': sign,
      },
      body: method === 'POST' ? raw : undefined,
      cache: 'no-store',
    });
    var json = null;
    try { json = await res.json(); } catch (_) { json = null; }
    return {
      status: res.status,
      ok: !!(json && json.ok),
      code: (json && json.code) || (json ? (json.ok ? 'OK' : 'ERR') : 'BAD_RESPONSE'),
      msg: (json && json.msg) || '',
      data: json && json.data,
      raw: json,
      reqId: nonce.slice(0, 8),
    };
  }

  global.BizApi = { call: call, sha256Hex: sha256Hex, hmacHex: hmacHex, randHex: randHex };
})(window);