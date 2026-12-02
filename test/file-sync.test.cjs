'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { extractArtifacts, sanitizeFileName } = require('../src/file-artifacts.cjs');
const { signedHeaders } = require('../src/cloud-file-resolver.cjs');
const { downloadToFile } = require('../src/file-downloader.cjs');
const { FileSyncManager } = require('../src/file-sync-manager.cjs');
const { createServer } = require('../src/server.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amoo-file-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve));
}

test('artifact extraction finds attachments, task files and image tool output', () => {
  const message = {
    role: 'assistant',
    content: '{"artifacts":[{"fileId":"f1","cloudPath":"cloud://x","fileName":"report.pdf","mimeType":"application/pdf","size":12}]}',
    attachments: [{ url: 'https://example.test/a.txt', filename: 'a.txt', mime: 'text/plain', size: 3 }],
    toolCalls: [{
      name: 'text_to_image',
      result: JSON.stringify({ ok: true, url: 'https://example.test/i.png', bytes: 4, artifacts: [{ ok: true, type: 'image', title: 'pic.png' }] }),
    }],
  };
  const items = extractArtifacts(message, 'sess');
  assert.equal(items.length, 3);
  assert.ok(items.some((item) => item.fileId === 'f1' && item.fileName === 'report.pdf'));
  assert.ok(items.some((item) => item.url === 'https://example.test/a.txt'));
  assert.ok(items.some((item) => item.fileName === 'pic.png' && item.mime === 'image/png'));
});

test('inline write tool artifacts are extracted without artifactId resolution', () => {
  const message = {
    role: 'assistant',
    toolCalls: [
      { name: 'write', arguments: { file_path: '/root/.openclaw/workspace/a.txt', content: 'FILE_SYNC_OK' } },
      { name: 'task_result_submit', result: { artifacts: [{ artifactId: 'a1', type: 'file', title: 'a.txt', contentType: 'text/plain', ok: true }] } },
    ],
  };
  const items = extractArtifacts(message, 'sess');
  assert.equal(items.length, 1);
  assert.equal(items[0].inlineContent, 'FILE_SYNC_OK');
  assert.equal(items[0].fileName, 'a.txt');
});

test('filename sanitization blocks traversal and invalid Windows characters', () => {
  assert.equal(sanitizeFileName('../../a:b?.txt', 'x'), '.._.._a_b_.txt');
  assert.equal(sanitizeFileName('', 'artifact'), 'artifact');
});

test('Amoo file resolver signs headers with the documented HMAC', () => {
  const appId = '123';
  const appSecret = 'a'.repeat(32);
  const headers = signedHeaders(appId, appSecret, 'bearer');
  const expected = crypto.createHmac('sha256', appSecret)
    .update(`${appId}${headers['zy-nonce']}${headers['zy-timestamp']}${appSecret}`)
    .digest('hex');
  assert.equal(headers['zy-sign'], expected);
  assert.equal(headers.authorization, 'Bearer bearer');
});

test('downloader streams atomically and verifies size/hash', async (t) => {
  const dir = tempDir(t);
  const content = Buffer.from('FILE_SYNC_OK');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': content.length });
    res.end(content);
  });
  const port = await listen(server);
  t.after(() => close(server));
  const dest = path.join(dir, 'nested', 'ok.txt');
  const result = await downloadToFile(`http://127.0.0.1:${port}/ok.txt`, dest, {
    allowHttpLoopback: true,
    expectedSize: content.length,
    expectedSha256: crypto.createHash('sha256').update(content).digest('hex'),
  });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'FILE_SYNC_OK');
  assert.equal(result.size, content.length);
  assert.equal(fs.readdirSync(path.dirname(dest)).some((name) => name.includes('.part-')), false);
  await assert.rejects(() => downloadToFile(`http://127.0.0.1:${port}/ok.txt`, path.join(dir, 'bad.txt'), {
    allowHttpLoopback: true, expectedSize: content.length + 1,
  }), /download_size_mismatch/);
});

test('FileSyncManager scans, resolves, downloads and deduplicates', async (t) => {
  const dir = tempDir(t);
  const output = path.join(dir, 'out');
  const stateFile = path.join(dir, 'state.json');
  const client = {
    async request(method) {
      if (method === 'sessions.list') return { ok: true, payload: { sessions: [{ key: 'sess1', updatedAtMs: 1 }] } };
      if (method === 'chat.history') return { ok: true, payload: { messages: [{
        role: 'assistant', content: '{"files":[{"fileId":"f1","fileName":"a.txt","mime":"text/plain","size":3}]}',
      }] } };
      throw new Error('unexpected_method');
    },
    close() {},
  };
  const manager = new FileSyncManager({
    port: 1,
    outputDir: output,
    stateFile,
    scanIntervalMs: 100000,
    queueIntervalMs: 100000,
    connect: async () => client,
    resolver: async () => ({ url: 'https://example.test/a.txt', cleanup: null }),
    downloader: async (url, destination) => {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, 'abc');
      return { path: destination, size: 3, sha256: crypto.createHash('sha256').update('abc').digest('hex') };
    },
    logger: { info() {} },
  });
  await manager.scanRecent();
  await manager.processQueue();
  const rows = manager.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'synced');
  assert.equal(fs.readFileSync(rows[0].localPath, 'utf8'), 'abc');
  await manager.scanRecent();
  await manager.processQueue();
  assert.equal(manager.list().length, 1);
  assert.equal(manager.retry().retried, 0);
  await manager.stop();
});

test('file management routes require the LAN key', async (t) => {
  const fileSync = { list: () => [], retry: () => ({ ok: true, retried: 0 }), scanRecent: () => {} };
  const server = createServer({ lanKey: 'k', chatHandler: async () => ({ text: '' }), fileSync, logger: { info() {} } });
  const port = await listen(server);
  t.after(() => close(server));
  let response = await fetch(`http://127.0.0.1:${port}/v1/files`);
  assert.equal(response.status, 401);
  response = await fetch(`http://127.0.0.1:${port}/v1/files`, { headers: { authorization: 'Bearer k' } });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, []);
});
