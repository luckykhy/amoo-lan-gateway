'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const { createForward, adbExec } = require('./adb-tunnel.cjs');

const DEFAULT_MITM_CLIENT = 'D:/Portable/openclaw-server/tools/amoo-mitm/amoo-api.js';
const DEFAULT_TOKENS = 'D:/Portable/openclaw-server/tools/amoo-mitm/certs/tokens.json';
const FILE_STORAGE_BASE = 'https://biz-gw-in.zyql.com';

function loadCredentials(env = process.env) {
  let appId = String(env.AMOO_ZY_APP_ID || '').trim();
  let appSecret = String(env.AMOO_ZY_APP_SECRET || '').trim();
  if (!appId || !appSecret) {
    try {
      const source = fs.readFileSync(env.AMOO_MITM_CLIENT_FILE || DEFAULT_MITM_CLIENT, 'utf8');
      appId = appId || (source.match(/zy-app-id:\s*(\d+)/) || [])[1] || '';
      appSecret = appSecret || (source.match(/appSecret\s*=\s*([a-z0-9]{32})/i) || [])[1] || '';
    } catch {
      // Report a generic configuration error below.
    }
  }
  if (!appId || !appSecret) return { ok: false, code: 'amoo_file_resolver_unconfigured' };
  return { ok: true, appId, appSecret };
}

function latestBearer(env = process.env) {
  const explicit = String(env.AMOO_CLOUD_TOKEN || '').trim();
  if (explicit) return explicit;
  try {
    const doc = JSON.parse(fs.readFileSync(env.AMOO_MITM_TOKENS_FILE || DEFAULT_TOKENS, 'utf8'));
    let best = null;
    for (const [token, info] of Object.entries(doc)) {
      const lastSeen = Date.parse(info && info.lastSeen || '') || 0;
      if (!best || lastSeen > best.lastSeen) best = { token, lastSeen };
    }
    return best ? best.token : '';
  } catch {
    return '';
  }
}

function signedHeaders(appId, appSecret, bearer = '') {
  const nonce = crypto.randomUUID().replace(/-/g, '');
  const timestamp = String(Date.now());
  const signature = crypto.createHmac('sha256', appSecret)
    .update(`${appId}${nonce}${timestamp}${appSecret}`)
    .digest('hex');
  return {
    'zy-app-id': appId,
    'zy-nonce': nonce,
    'zy-timestamp': timestamp,
    'zy-sign': signature,
    ...(bearer ? { authorization: /^Bearer\s+/i.test(bearer) ? bearer : `Bearer ${bearer}` } : {}),
  };
}

let deviceHeadersCache = null;
function deviceHeaders(env = process.env) {
  if (deviceHeadersCache) return deviceHeadersCache;
  const serial = env.AMOO_ADB_SERIAL || '192.168.2.56:33865';
  const get = (args, fallback = '') => {
    try { return adbExec(['-s', serial, 'shell', ...args], { timeoutMs: 5000 }) || fallback; }
    catch { return fallback; }
  };
  const packageDump = get(['dumpsys', 'package', 'com.stepos.ailauncher'], '');
  deviceHeadersCache = {
    'zy-client-type': 'Android',
    'zy-client-lang': 'zh-CN',
    'zy-client-lang-tag': 'zh-CN',
    'zy-device-model': get(['getprop', 'ro.product.model'], 'PZ261A'),
    'zy-device-brand': get(['getprop', 'ro.product.brand'], 'StepX'),
    'zy-system-ver': get(['getprop', 'ro.build.version.release'], '16'),
    'zy-app-ver-name': packageDump.match(/versionName=([^\s]+)/)?.[1] || '1.0.3_20261124_232837',
    'zy-app-ver-code': packageDump.match(/versionCode=(\d+)/)?.[1] || '100031',
    'zy-device-id': get(['settings', 'get', 'secure', 'android_id'], ''),
  };
  return deviceHeadersCache;
}

function requestJson(url, headers, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'user-agent': 'okhttp/4.12.0', accept: 'application/json', ...headers },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          req.destroy(new Error('response_too_large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* non-JSON response */ }
        resolve({ status: res.statusCode || 0, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('resolver_timeout')));
    req.on('error', reject);
  });
}

async function resolveFileId(fileId, options = {}) {
  const id = String(fileId || '').trim();
  if (!id) throw new Error('file_id_required');
  const credentials = options.credentials || loadCredentials(options.env || process.env);
  if (!credentials.ok) {
    const error = new Error(credentials.code);
    error.code = credentials.code;
    throw error;
  }
  const bearer = options.bearer !== undefined ? options.bearer : latestBearer(options.env || process.env);
  const extraHeaders = deviceHeaders(options.env || process.env);
  const bases = [options.baseUrl, FILE_STORAGE_BASE, 'https://biz-gw.stepaos.com']
    .filter((value, index, list) => value && list.indexOf(value) === index);
  let response = null;
  for (const base of bases) {
    const url = `${base}/file-storage/storage/objects/${encodeURIComponent(id)}/download-url?expiresSeconds=600`;
    response = await requestJson(url, { ...extraHeaders, ...signedHeaders(credentials.appId, credentials.appSecret, bearer) }, options.timeoutMs);
    if (response.status !== 401 && response.status !== 403 && response.status !== 404) break;
  }
  if (!response || response.status < 200 || response.status >= 300) {
    const error = new Error(`file_resolve_http_${response ? response.status : 0}`);
    error.code = `file_resolve_http_${response ? response.status : 0}`;
    throw error;
  }
  const body = response.json || {};
  let data = body;
  for (let i = 0; i < 6; i += 1) {
    if (!data || typeof data !== 'object') break;
    if (data.downloadUrl || data.download_url) break;
    let nested = data.data;
    if (typeof nested === 'string') {
      try { nested = JSON.parse(nested); } catch { break; }
    }
    if (nested && typeof nested === 'object') data = nested;
    else break;
  }
  const downloadUrl = String(data.downloadUrl || data.download_url || '').replace(/\\u0026/gi, '&');
  if (!downloadUrl.startsWith('https://')) {
    const error = new Error('file_resolve_invalid_url');
    error.code = 'file_resolve_invalid_url';
    error.details = { topKeys: Object.keys(body), dataKeys: Object.keys(data), code: body.code, msg: body.msg, nestedCode: data.code, nestedMsg: data.msg };
    throw error;
  }
  return {
    url: downloadUrl,
    mime: String(data.contentType || data.content_type || ''),
    size: Number(data.fileSize || data.file_size || 0) || null,
    expiresAt: data.expiresAt || data.expires_at || null,
  };
}

function cleanUrl(value) {
  return String(value || '').replace(/\\u0026/gi, '&').trim();
}

function isPhoneBlobUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && /^\/blob\/[a-f0-9]{64}$/i.test(url.pathname);
  } catch {
    return false;
  }
}

async function resolveArtifact(artifact, options = {}) {
  const direct = cleanUrl(artifact.url || artifact.cloudPath || artifact.blob);
  if (direct.startsWith('https://')) return { url: direct, cleanup: null };
  if (isPhoneBlobUrl(direct)) {
    const phonePort = Number(new URL(direct).port);
    if (!phonePort) throw new Error('phone_blob_port_missing');
    const forward = createForward({ target: `tcp:${phonePort}`, serial: options.serial });
    const local = new URL(direct);
    local.port = String(forward.port);
    return { url: local.toString(), cleanup: () => forward.remove() };
  }
  if (artifact.fileId || artifact.artifactId) return { ...(await resolveFileId(artifact.fileId || artifact.artifactId, options)), cleanup: null };
  const error = new Error('artifact_source_not_downloadable');
  error.code = 'artifact_source_not_downloadable';
  throw error;
}

module.exports = {
  FILE_STORAGE_BASE,
  isPhoneBlobUrl,
  loadCredentials,
  latestBearer,
  resolveArtifact,
  resolveFileId,
  signedHeaders,
};
