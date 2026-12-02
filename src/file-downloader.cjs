'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

function allowedUrl(value, options = {}) {
  const url = new URL(value);
  if (url.protocol === 'https:') return true;
  if (options.allowHttpLoopback && url.protocol === 'http:' && url.hostname === '127.0.0.1') return true;
  throw new Error('unsupported_download_protocol');
}

function imageSignature(buffer) {
  if (!buffer || buffer.length < 12) return false;
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
  if (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' || buffer.subarray(0, 6).toString('ascii') === 'GIF89a') return true;
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return true;
  return false;
}

function requestOnce(url, options, redirectCount) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.get(parsed, {
      headers: {
        'user-agent': options.userAgent || 'StepX Desktop',
        accept: '*/*',
      },
      timeout: options.timeoutMs || 60000,
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirectCount >= (options.maxRedirects || 3)) {
          reject(new Error('too_many_redirects'));
          return;
        }
        const next = new URL(res.headers.location, parsed).toString();
        try { allowedUrl(next, options); } catch (error) { reject(error); return; }
        resolve(requestOnce(next, options, redirectCount + 1));
        return;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`download_http_${res.statusCode}`));
        return;
      }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('download_timeout')));
    req.on('error', reject);
  });
}

async function downloadToFile(url, destination, options = {}) {
  allowedUrl(url, options);
  const dest = path.resolve(destination);
  const part = options.partPath || `${dest}.part-${crypto.randomUUID()}`;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const maxBytes = Number(options.maxBytes || 100 * 1024 * 1024);
  const expectedSize = options.expectedSize === null || options.expectedSize === undefined ? null : Number(options.expectedSize);
  const expectedSha = String(options.expectedSha256 || '').toLowerCase();
  const response = await requestOnce(url, options, 0);
  const declared = Number(response.headers['content-length'] || 0);
  if (declared > maxBytes || (expectedSize !== null && declared && declared !== expectedSize)) {
    response.destroy();
    throw new Error(declared > maxBytes ? 'download_too_large' : 'download_size_mismatch');
  }
  const hashResult = await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(part);
    const sha = crypto.createHash('sha256');
    let size = 0;
    let first = Buffer.alloc(0);
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      output.destroy();
      response.destroy();
      try { fs.unlinkSync(part); } catch { /* best effort */ }
      reject(error);
    };
    output.on('finish', () => {
      if (settled) return;
      settled = true;
      try {
        if (expectedSize !== null && size !== expectedSize) throw new Error('download_size_mismatch');
        const digest = sha.digest('hex');
        if (expectedSha && digest !== expectedSha) throw new Error('download_sha256_mismatch');
        if (options.mime && String(options.mime).startsWith('image/') && !imageSignature(first)) throw new Error('invalid_image');
        fs.renameSync(part, dest);
        resolve({ sha256: digest });
      } catch (error) {
        try { fs.unlinkSync(part); } catch { /* best effort */ }
        reject(error);
      }
    });
    output.on('error', fail);
    response.on('error', fail);
    response.on('aborted', () => fail(new Error('download_aborted')));
    response.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        fail(new Error('download_too_large'));
        return;
      }
      if (first.length < 32) first = Buffer.concat([first, chunk.subarray(0, 32 - first.length)]);
      sha.update(chunk);
      if (!output.write(chunk)) response.pause();
    });
    output.on('drain', () => response.resume());
    response.on('end', () => output.end());
  });
  const stat = fs.statSync(dest);
  return { path: dest, size: stat.size, sha256: hashResult.sha256 };
}

async function writeContentToFile(content, destination, options = {}) {
  const dest = path.resolve(destination);
  const part = `${dest}.part-${crypto.randomUUID()}`;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), options.encoding || 'utf8');
  try {
    fs.writeFileSync(part, data, { mode: 0o600 });
    if (options.expectedSize !== null && options.expectedSize !== undefined && data.length !== Number(options.expectedSize)) {
      throw new Error('download_size_mismatch');
    }
    const digest = crypto.createHash('sha256').update(data).digest('hex');
    if (options.expectedSha256 && digest !== options.expectedSha256) throw new Error('download_sha256_mismatch');
    fs.renameSync(part, dest);
    return { path: dest, size: data.length, sha256: digest };
  } catch (error) {
    try { fs.unlinkSync(part); } catch { /* best effort */ }
    throw error;
  }
}

module.exports = { allowedUrl, downloadToFile, imageSignature, writeContentToFile };
