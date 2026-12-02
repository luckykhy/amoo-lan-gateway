'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { connectAgentBus } = require('./agentbus.cjs');
const { extractArtifacts, extractChildSessions, extensionFor, hash, sanitizeFileName } = require('./file-artifacts.cjs');
const { resolveArtifact } = require('./cloud-file-resolver.cjs');
const { downloadToFile, writeContentToFile } = require('./file-downloader.cjs');

function safeErrorCode(error) {
  const value = String(error && (error.code || error.message) || 'download_failed');
  return /^[a-z0-9_]{1,80}$/i.test(value) ? value : 'download_failed';
}

function emptyState() {
  return { version: 1, artifacts: {}, scans: {}, children: {} };
}

function loadState(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object' || !doc.artifacts || typeof doc.artifacts !== 'object') return emptyState();
    return { version: 1, artifacts: doc.artifacts, scans: doc.scans && typeof doc.scans === 'object' ? doc.scans : {}, children: doc.children && typeof doc.children === 'object' ? doc.children : {} };
  } catch {
    return emptyState();
  }
}

function sessionDirName(sessionKey) {
  const value = String(sessionKey || 'general').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return value ? value.slice(0, 60) : 'general';
}

function dateDir(timestamp) {
  const date = new Date(timestamp || Date.now());
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

class FileSyncManager {
  constructor(options = {}) {
    this.port = Number(options.port || 18793);
    this.outputDir = path.resolve(options.outputDir || 'D:\\Portable\\AmooFiles');
    this.stateFile = options.stateFile || path.join(process.env.LOCALAPPDATA || process.env.USERPROFILE || '.', 'AmooLanGateway', 'file-sync-state.json');
    this.scanIntervalMs = Number(options.scanIntervalMs || 15000);
    this.queueIntervalMs = Number(options.queueIntervalMs || 2000);
    this.maxAttempts = Number(options.maxAttempts || 5);
    this.maxConcurrent = Number(options.maxConcurrent || 2);
    this.connect = options.connect || ((port) => connectAgentBus(port));
    this.resolver = options.resolver || resolveArtifact;
    this.downloader = options.downloader || downloadToFile;
    this.logger = options.logger || console;
    this.state = loadState(this.stateFile);
    this.live = new Map();
    this.scanTimer = null;
    this.queueTimer = null;
    this.scanning = null;
    this.processing = false;
    this.activeDownloads = new Set();
    this.stopping = false;
    fs.mkdirSync(this.outputDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
  }

  save() {
    const tmp = `${this.stateFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.stateFile);
  }

  log(event, fields = {}) {
    this.logger.info(JSON.stringify({ event, ...fields }));
  }

  enqueue(artifacts, sessionKey) {
    let changed = false;
    for (const artifact of artifacts) {
      if (!artifact || (!artifact.fileId && !artifact.artifactId && !artifact.inlineContent && !artifact.url && !artifact.cloudPath && !artifact.blob && !artifact.path)) continue;
      if (!artifact.artifactId && (artifact.inlineContent || artifact.url || artifact.cloudPath || artifact.blob || artifact.fileId)) {
        const name = String(artifact.fileName || '').toLowerCase();
        const session = sessionKey || artifact.sessionKey || '';
        for (const [existingKey, existing] of Object.entries(this.state.artifacts)) {
          if (existing.artifactId && existing.status !== 'synced'
            && String(existing.fileName || '').toLowerCase() === name
            && String(existing.sessionKey || '') === session) {
            delete this.state.artifacts[existingKey];
            changed = true;
          }
        }
      }
      const key = artifact.key || hash(artifact.fileId || artifact.url || artifact.cloudPath || artifact.blob || artifact.path);
      const existing = this.state.artifacts[key];
      if (existing && existing.status === 'synced') {
        this.live.set(key, { ...artifact, sessionKey: sessionKey || artifact.sessionKey });
        continue;
      }
      const now = Date.now();
      const previousStatus = existing ? existing.status : '';
      this.state.artifacts[key] = {
        ...(existing || {}),
        key,
        fileId: artifact.fileId || existing && existing.fileId || '',
        artifactId: artifact.artifactId || existing && existing.artifactId || '',
        fileName: artifact.fileName || existing && existing.fileName || '',
        mime: artifact.mime || existing && existing.mime || '',
        size: artifact.size !== null && artifact.size !== undefined ? artifact.size : existing && existing.size || null,
        sha256: artifact.sha256 || existing && existing.sha256 || '',
        sessionKey: sessionKey || artifact.sessionKey || existing && existing.sessionKey || '',
        source: artifact.source || existing && existing.source || 'message',
        status: existing && ['pending', 'downloading'].includes(existing.status) ? existing.status : 'pending',
        attempts: existing && previousStatus !== 'failed' ? existing.attempts || 0 : 0,
        nextAttemptAt: existing && previousStatus === 'failed' ? existing.nextAttemptAt || 0 : 0,
        localPath: existing && existing.localPath || '',
        downloadSha256: existing && existing.downloadSha256 || '',
        error: existing && existing.error || '',
        createdAt: existing && existing.createdAt || now,
        updatedAt: now,
      };
      this.live.set(key, { ...artifact, sessionKey: sessionKey || artifact.sessionKey });
      changed = true;
    }
    if (changed) this.save();
  }

  trackChildren(rows, parentKey, depth = 0) {
    if (depth >= 3) return [];
    const added = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      for (const child of extractChildSessions(row)) {
        if (this.state.children[child]) continue;
        this.state.children[child] = { parent: parentKey, depth: depth + 1, lastScanAt: 0 };
        added.push(child);
      }
    }
    if (added.length) this.save();
    return added;
  }

  extractFromHistory(payload, sessionKey) {
    const rows = payload && (Array.isArray(payload.messages) ? payload.messages : Array.isArray(payload.items) ? payload.items : []);
    const artifacts = [];
    for (const row of rows) artifacts.push(...extractArtifacts(row, sessionKey));
    const resolvedNames = new Set(artifacts
      .filter((item) => !item.artifactId && (item.inlineContent || item.url || item.cloudPath || item.blob || item.fileId))
      .map((item) => `${sessionKey}:${String(item.fileName || '').toLowerCase()}`));
    return artifacts.filter((item) => !(item.artifactId && resolvedNames.has(`${sessionKey}:${String(item.fileName || '').toLowerCase()}`)));
  }

  async syncSession(sessionKey) {
    if (!sessionKey || this.stopping) return { ok: false, code: 'session_required' };
    let client;
    try {
      client = await this.connect(this.port);
      const history = await client.request('chat.history', { sessionId: sessionKey, limit: 50 }, 20000);
      const rows = history.payload && (Array.isArray(history.payload.messages) ? history.payload.messages : Array.isArray(history.payload.items) ? history.payload.items : []);
      const artifacts = this.extractFromHistory(history.payload, sessionKey);
      this.enqueue(artifacts, sessionKey);
      const children = this.trackChildren(rows, sessionKey);
      this.log('file_session_synced', { sessionKey, artifacts: artifacts.length, children: children.length });
      for (const child of children) this.syncSession(child);
      return { ok: true, artifacts: artifacts.length, children: children.length };
    } catch (error) {
      this.log('file_session_scan_failed', { sessionKey, code: safeErrorCode(error) });
      return { ok: false, code: safeErrorCode(error) };
    } finally {
      if (client) client.close();
    }
  }

  async scanRecent() {
    if (this.scanning) return this.scanning;
    this.scanning = this._scanRecent().finally(() => { this.scanning = null; });
    return this.scanning;
  }

  async _scanRecent() {
    let client;
    try {
      client = await this.connect(this.port);
      const listed = await client.request('sessions.list', { limit: 30 }, 20000);
      const payload = listed.payload || {};
      const sessions = Array.isArray(payload.sessions) ? payload.sessions : Array.isArray(payload.items) ? payload.items : [];
      sessions.sort((a, b) => Number(b.updatedAtMs || b.updated_at || 0) - Number(a.updatedAtMs || a.updated_at || 0));
      const targets = sessions.slice(0, 20).map((session) => ({
        key: String(session.key || session.id || ''),
        updatedAtMs: Number(session.updatedAtMs || session.updated_at || 0),
        child: false,
        depth: 0,
      }));
      const listedKeys = new Set(targets.map((target) => target.key));
      for (const [key, info] of Object.entries(this.state.children)) {
        if (listedKeys.has(key)) continue;
        if (Date.now() - Number(info.lastScanAt || 0) < 30000) continue;
        targets.push({ key, updatedAtMs: 0, child: true, depth: Number(info.depth || 1) });
      }
      let scanned = 0;
      for (const target of targets) {
        const key = target.key;
        if (!key) continue;
        const previous = this.state.scans[key];
        if (!target.child && previous && previous.updatedAtMs === target.updatedAtMs) continue;
        if (target.child && previous && Date.now() - Number(previous.lastScanAt || 0) < 30000) continue;
        const history = await client.request('chat.history', { sessionId: key, limit: 50 }, 20000);
        const rows = history.payload && (Array.isArray(history.payload.messages) ? history.payload.messages : Array.isArray(history.payload.items) ? history.payload.items : []);
        const artifacts = this.extractFromHistory(history.payload, key);
        this.enqueue(artifacts, key);
        this.trackChildren(rows, key, target.depth);
        this.state.scans[key] = { updatedAtMs: target.updatedAtMs, lastScanAt: Date.now() };
        if (target.child && this.state.children[key]) this.state.children[key].lastScanAt = Date.now();
        scanned += 1;
      }
      this.save();
      this.log('file_recent_scan', { sessions: sessions.length, scanned });
      return { ok: true, sessions: sessions.length, scanned };
    } catch (error) {
      this.log('file_recent_scan_failed', { code: safeErrorCode(error) });
      return { ok: false, code: safeErrorCode(error) };
    } finally {
      if (client) client.close();
    }
  }

  destinationFor(entry) {
    const created = entry.createdAt || Date.now();
    const directory = path.join(this.outputDir, dateDir(created), sessionDirName(entry.sessionKey));
    let name = sanitizeFileName(entry.fileName, `artifact-${String(entry.key).slice(-12)}`);
    if (!path.extname(name)) name += extensionFor(entry);
    let destination = path.join(directory, name);
    let index = 1;
    while (fs.existsSync(destination)) {
      const ext = path.extname(name);
      const stem = ext ? name.slice(0, -ext.length) : name;
      destination = path.join(directory, `${stem} (${index})${ext}`);
      index += 1;
    }
    return destination;
  }

  async processOne(key) {
    const entry = this.state.artifacts[key];
    if (!entry || entry.status === 'synced' || entry.status === 'downloading') return;
    const live = this.live.get(key);
    const source = live || entry;
    if (!source.fileId && !source.artifactId && !source.inlineContent && !(live && (live.url || live.cloudPath || live.blob))) {
      entry.status = 'needs_rescan';
      entry.error = 'source_not_cached';
      entry.updatedAt = Date.now();
      this.save();
      return;
    }
    entry.status = 'downloading';
    entry.error = '';
    entry.updatedAt = Date.now();
    this.save();
    let resolved = null;
    try {
      const destination = this.destinationFor(entry);
      let result;
      if (typeof source.inlineContent === 'string') {
        result = await writeContentToFile(source.inlineContent, destination, {
          expectedSize: entry.size,
          expectedSha256: entry.sha256,
        });
      } else {
        resolved = await this.resolver(source, { serial: process.env.AMOO_ADB_SERIAL });
        const expectedSize = entry.size !== null && entry.size !== undefined ? entry.size : resolved.size;
        result = await this.downloader(resolved.url, destination, {
          expectedSize,
          expectedSha256: entry.sha256,
          mime: entry.mime || resolved.mime,
          allowHttpLoopback: resolved.url.startsWith('http://127.0.0.1:'),
        });
      }
      entry.status = 'synced';
      entry.localPath = result.path;
      entry.downloadSha256 = result.sha256;
      entry.error = '';
      entry.updatedAt = Date.now();
      this.log('file_synced', { key, fileName: entry.fileName, bytes: result.size, sha256: result.sha256 });
    } catch (error) {
      entry.attempts = Number(entry.attempts || 0) + 1;
      entry.error = safeErrorCode(error);
      entry.status = entry.attempts >= this.maxAttempts ? 'failed' : 'pending';
      entry.nextAttemptAt = entry.status === 'pending' ? Date.now() + Math.min(300000, 5000 * (2 ** entry.attempts)) : 0;
      entry.updatedAt = Date.now();
      this.log('file_sync_failed', { key, fileName: entry.fileName, code: entry.error, attempts: entry.attempts });
    } finally {
      if (resolved && typeof resolved.cleanup === 'function') resolved.cleanup();
      this.save();
    }
  }

  async processQueue() {
    if (this.processing || this.stopping) return;
    this.processing = true;
    try {
      const now = Date.now();
      const keys = Object.values(this.state.artifacts)
        .filter((entry) => entry.status === 'pending' && Number(entry.nextAttemptAt || 0) <= now)
        .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))
        .slice(0, this.maxConcurrent)
        .map((entry) => entry.key);
      await Promise.all(keys.map((key) => {
        const task = this.processOne(key);
        this.activeDownloads.add(task);
        return task.finally(() => this.activeDownloads.delete(task));
      }));
    } finally {
      this.processing = false;
    }
  }

  list(limit = 50) {
    return Object.values(this.state.artifacts)
      .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
      .slice(0, Math.max(1, Math.min(500, Number(limit) || 50)))
      .map((entry) => ({
        id: entry.key,
        fileId: entry.fileId || '',
        artifactId: entry.artifactId || '',
        fileName: entry.fileName || '',
        mime: entry.mime || '',
        size: entry.size === null || entry.size === undefined ? null : entry.size,
        status: entry.status,
        attempts: entry.attempts || 0,
        localPath: entry.localPath || '',
        sha256: entry.downloadSha256 || entry.sha256 || '',
        error: entry.error || '',
        sessionKey: entry.sessionKey || '',
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      }));
  }

  retry(id) {
    let count = 0;
    for (const entry of Object.values(this.state.artifacts)) {
      if (id && entry.key !== id) continue;
      if (entry.status !== 'failed' && entry.status !== 'needs_rescan') continue;
      entry.status = 'pending';
      entry.attempts = 0;
      entry.nextAttemptAt = 0;
      entry.error = '';
      entry.updatedAt = Date.now();
      count += 1;
    }
    this.save();
    if (count) this.processQueue();
    return { ok: true, retried: count };
  }

  start() {
    if (this.scanTimer) return;
    this.stopping = false;
    this.scanTimer = setInterval(() => { this.scanRecent(); }, this.scanIntervalMs);
    this.queueTimer = setInterval(() => { this.processQueue(); }, this.queueIntervalMs);
    this.scanRecent();
    this.processQueue();
    this.log('file_sync_started', { outputDir: this.outputDir, scanIntervalMs: this.scanIntervalMs });
  }

  async stop() {
    this.stopping = true;
    if (this.scanTimer) clearInterval(this.scanTimer);
    if (this.queueTimer) clearInterval(this.queueTimer);
    this.scanTimer = null;
    this.queueTimer = null;
    if (this.scanning) await this.scanning.catch(() => {});
    if (this.activeDownloads.size) await Promise.all([...this.activeDownloads]).catch(() => {});
    this.save();
  }
}

module.exports = { FileSyncManager, emptyState, loadState, safeErrorCode, sessionDirName };
