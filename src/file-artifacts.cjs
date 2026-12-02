'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function hash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function parseJson(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

function firstString(rec, keys) {
  for (const key of keys) {
    if (typeof rec[key] === 'string' && rec[key].trim()) return rec[key].trim();
  }
  return '';
}

function firstNumber(rec, keys) {
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  }
  return null;
}

function normalizeArtifact(rec, sessionKey, source) {
  const fileId = firstString(rec, ['fileId', 'file_id', 'objectId', 'object_id']);
  const artifactId = firstString(rec, ['artifactId', 'artifact_id']);
  const inlineContent = typeof rec.inlineContent === 'string' ? rec.inlineContent
    : typeof rec.content === 'string' && artifactId && (rec.type === 'file' || rec.type === 'text') ? rec.content : null;
  const url = firstString(rec, ['url', 'fileUrl', 'file_url', 'downloadUrl', 'cloudPath', 'cloud_path']);
  const blob = firstString(rec, ['blob']);
  const path = firstString(rec, ['devicePath', 'device_path', 'path']);
  const fileName = firstString(rec, ['filename', 'fileName', 'file_name', 'name', 'title']);
  const mime = firstString(rec, ['mime', 'mimeType', 'mime_type', 'contentType', 'content_type']);
  const size = firstNumber(rec, ['size', 'bytes', 'fileSize', 'file_size']);
  const sha256 = firstString(rec, ['sha256', 'hash']).toLowerCase();
  const type = firstString(rec, ['type', 'kind']);
  const hasFileMetadata = Boolean(fileName || mime || size !== null || sha256 || type);
  const hasSpecificSource = Boolean(fileId || artifactId || inlineContent || url || blob || path);
  if (!hasSpecificSource || (!fileId && !artifactId && !inlineContent && !hasFileMetadata && !rec.cloudPath && !rec.fileUrl && !rec.blob)) return null;
  const dedupSource = url || blob || fileId || artifactId || inlineContent || sha256 || path || `${fileName}:${mime}:${size}`;
  const keyKind = url || blob ? 'url' : fileId ? 'id' : artifactId ? 'artifact' : inlineContent ? 'inline' : sha256 ? 'sha' : path ? 'path' : 'meta';
  const keyValue = url || blob ? hash(dedupSource) : fileId || artifactId || (inlineContent ? hash(dedupSource) : sha256 || hash(dedupSource));
  return {
    key: `${keyKind}:${keyValue}`,
    fileId,
    artifactId,
    inlineContent,
    url,
    cloudPath: firstString(rec, ['cloudPath', 'cloud_path']),
    blob,
    path,
    fileName,
    mime,
    size,
    sha256: /^[a-f0-9]{64}$/.test(sha256) ? sha256 : '',
    type,
    sessionKey: String(sessionKey || ''),
    source: String(source || 'message'),
  };
}

function unwrapResult(value) {
  let current = value;
  for (let i = 0; i < 4; i += 1) {
    const parsed = parseJson(current);
    if (parsed !== null) current = parsed;
    const rec = asRecord(current);
    if (!rec) break;
    if (rec.result !== undefined) current = rec.result;
    else break;
  }
  return current;
}

function extractImageToolArtifacts(message, sessionKey) {
  const out = [];
  const rec = asRecord(message);
  if (!rec || !Array.isArray(rec.toolCalls)) return out;
  for (const tool of rec.toolCalls) {
    const call = asRecord(tool);
    const name = firstString(call || {}, ['name', 'tool', 'toolName', 'tool_name']);
    if (name !== 'text_to_image' && name !== 'image_to_image') continue;
    const result = unwrapResult(call && call.result);
    const resultRec = asRecord(result);
    if (!resultRec || resultRec.ok !== true) continue;
    const artifacts = Array.isArray(resultRec.artifacts) ? resultRec.artifacts : [];
    const image = artifacts.map(asRecord).find((item) => item && item.ok === true && item.type === 'image');
    if (!image) continue;
    const url = firstString(resultRec, ['url', 'fileUrl', 'file_url']);
    const path = firstString(resultRec, ['path']);
    if (!url && !path) continue;
    out.push(normalizeArtifact({
      type: 'image',
      mime: 'image/png',
      filename: firstString(image, ['title', 'name', 'filename']) || '生成图片.png',
      url,
      path,
      size: firstNumber(resultRec, ['bytes', 'size']),
      blob: firstString(resultRec, ['fileId', 'file_id']),
    }, sessionKey, `tool:${name}`));
  }
  return out.filter(Boolean);
}

function extractChildSessions(message) {
  const rec = asRecord(message);
  if (!rec || !Array.isArray(rec.toolCalls)) return [];
  const out = [];
  for (const tool of rec.toolCalls) {
    const call = asRecord(tool);
    const name = firstString(call || {}, ['name', 'tool', 'toolName', 'tool_name']);
    if (name !== 'task_create' && name !== 'sessions_spawn') continue;
    const result = asRecord(unwrapResult(call && call.result));
    const key = firstString(result || {}, ['childSessionKey', 'child_session_key', 'sessionKey']);
    if (key) out.push(key);
  }
  return out;
}

function extractInlineToolArtifacts(message, sessionKey) {
  const rec = asRecord(message);
  if (!rec || !Array.isArray(rec.toolCalls)) return [];
  const out = [];
  for (const tool of rec.toolCalls) {
    const call = asRecord(tool);
    const name = firstString(call || {}, ['name', 'tool', 'toolName', 'tool_name']);
    const args = asRecord(unwrapResult(call && call.arguments)) || {};
    if (name === 'write') {
      const filePath = firstString(args, ['file_path', 'path', 'filePath']);
      const content = typeof args.content === 'string' ? args.content : '';
      if (filePath && content) {
        out.push(normalizeArtifact({
          type: 'file',
          filename: path.basename(filePath),
          mime: 'text/plain',
          inlineContent: content,
        }, sessionKey, 'tool:write'));
      }
    } else if (name === 'exec') {
      const command = String(args.command || '');
      const patterns = [
        /printf\s+'([^']*)'\s*>\s*([^\s;]+)/g,
        /echo\s+'([^']*)'\s*>\s*([^\s;]+)/g,
      ];
      for (const pattern of patterns) {
        let match;
        while ((match = pattern.exec(command))) {
          const content = match[1].replace(/\\n/g, '\n');
          const filePath = match[2];
          if (!content || !filePath) continue;
          out.push(normalizeArtifact({
            type: 'file',
            filename: path.basename(filePath),
            mime: 'text/plain',
            inlineContent: content,
          }, sessionKey, 'tool:exec'));
        }
      }
    }
  }
  return out.filter(Boolean);
}

function extractArtifacts(message, sessionKey = '') {
  const found = [];
  const seenObjects = new Set();
  const walk = (value, source, depth) => {
    if (depth > 16 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      const parsed = parseJson(value);
      if (parsed !== null) walk(parsed, source, depth + 1);
      const extraRe = /<extra>([\s\S]*?)<\/extra>/gi;
      let match;
      while ((match = extraRe.exec(value))) {
        try { walk(JSON.parse(match[1]), `${source}:extra`, depth + 1); } catch { /* ignore malformed extra */ }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, source, depth + 1);
      return;
    }
    const rec = asRecord(value);
    if (!rec || seenObjects.has(rec)) return;
    seenObjects.add(rec);
    const artifact = normalizeArtifact(rec, sessionKey, source);
    if (artifact) found.push(artifact);
    for (const [key, item] of Object.entries(rec)) {
      if (key === 'attachments' || key === 'artifacts' || key === 'files' || key === 'result'
        || key === 'content' || key === 'a2ui' || key === 'metadata' || key === 'toolCalls') {
        walk(item, `${source}.${key}`, depth + 1);
      }
    }
  };
  walk(message, 'message', 0);
  found.push(...extractImageToolArtifacts(message, sessionKey));
  found.push(...extractInlineToolArtifacts(message, sessionKey));
  const inlineNames = new Set(found.filter((item) => item && item.inlineContent).map((item) => String(item.fileName || '').toLowerCase()));
  const deduped = new Map();
  for (const artifact of found) {
    if (!artifact) continue;
    if (artifact.artifactId && !artifact.inlineContent && inlineNames.has(String(artifact.fileName || '').toLowerCase())) continue;
    const dedupKey = artifact.key;
    const existing = deduped.get(dedupKey);
    if (!existing) {
      deduped.set(dedupKey, artifact);
      continue;
    }
    for (const field of ['fileId', 'artifactId', 'inlineContent', 'fileName', 'mime', 'size', 'sha256', 'type', 'path', 'cloudPath', 'blob']) {
      if ((existing[field] === '' || existing[field] === null || existing[field] === undefined) && artifact[field]) {
        existing[field] = artifact[field];
      }
    }
  }
  return [...deduped.values()];
}

function sanitizeFileName(name, fallback = 'artifact') {
  let value = String(name || '').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').trim();
  value = value.replace(/[. ]+$/g, '');
  if (!value || value === '.' || value === '..') value = fallback;
  if (value.length > 120) {
    const ext = pathExt(value);
    value = value.slice(0, 120 - ext.length) + ext;
  }
  return value;
}

function pathExt(name) {
  const value = String(name || '');
  const index = value.lastIndexOf('.');
  return index > 0 && value.length - index <= 12 ? value.slice(index) : '';
}

function extensionFor(artifact) {
  const fromName = pathExt(artifact.fileName || '');
  if (fromName) return fromName;
  const mime = String(artifact.mime || '').split(';')[0].trim().toLowerCase();
  const map = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
    'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md',
    'application/json': '.json', 'application/zip': '.zip',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  };
  return map[mime] || '';
}

module.exports = {
  extractArtifacts,
  extractChildSessions,
  extensionFor,
  hash,
  normalizeArtifact,
  parseJson,
  sanitizeFileName,
};
