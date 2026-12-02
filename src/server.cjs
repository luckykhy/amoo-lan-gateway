'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { normalizeToolChoice, normalizeTools } = require('./tool-compat.cjs');

const MAX_BODY_BYTES = 20 * 1024 * 1024;
const DEFAULT_MODELS = Object.freeze([
  'openclaw/default',
  'openclaw/main',
  'openclaw/proactive',
  'openclaw/task-bot',
]);

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, value) {
  if (res.destroyed) return;
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('invalid_json')); }
    });
    req.on('error', reject);
  });
}

function usageOf(result) {
  const usage = result && result.usage || {};
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: Number(usage.total_tokens ?? prompt + completion),
  };
}

function createServer(options = {}) {
  const lanKey = String(options.lanKey || process.env.AMOO_LAN_KEY || '');
  if (!lanKey) throw new Error('lan_key_required');
  if (typeof options.chatHandler !== 'function') throw new Error('chat_handler_required');
  const toolHandler = options.toolHandler;
  const fileSync = options.fileSync;
  const models = Array.isArray(options.models) && options.models.length ? options.models : DEFAULT_MODELS;
  const allowedModels = new Set([...models, 'amoo']);
  const maxConcurrent = Number(options.maxConcurrent || 4);
  const rateLimit = Number(options.rateLimit || 120);
  const windowMs = Number(options.rateWindowMs || 60000);
  const logger = options.logger || console;
  let active = 0;
  const buckets = new Map();

  return http.createServer(async (req, res) => {
    const started = Date.now();
    const requestId = crypto.randomUUID();
    const ip = req.socket.remoteAddress || 'unknown';
    const controller = new AbortController();
    let counted = false;
    const finish = () => {
      if (!counted) return;
      counted = false;
      active = Math.max(0, active - 1);
      logger.info(JSON.stringify({ requestId, status: res.statusCode, durationMs: Date.now() - started }));
    };
    res.on('finish', finish);
    res.on('close', () => {
      controller.abort();
      finish();
    });

    try {
      const pathname = new URL(req.url || '/', 'http://localhost').pathname;
      const fileRoutes = new Set(['/v1/files', '/v1/files/retry', '/v1/files/scan', '/v1/files/sync']);
      if (pathname !== '/v1/models' && pathname !== '/v1/chat/completions' && !fileRoutes.has(pathname)) {
        sendJson(res, 404, { error: { message: 'Not found', type: 'invalid_request_error' } });
        return;
      }
      if (!safeEqual(req.headers.authorization || '', `Bearer ${lanKey}`)) {
        sendJson(res, 401, { error: { message: 'Invalid API key', type: 'authentication_error' } });
        return;
      }
      const now = Date.now();
      let bucket = buckets.get(ip);
      if (!bucket || now >= bucket.resetAt) {
        bucket = { count: 0, resetAt: now + windowMs };
        buckets.set(ip, bucket);
      }
      bucket.count += 1;
      if (bucket.count > rateLimit) {
        res.setHeader('retry-after', String(Math.ceil((bucket.resetAt - now) / 1000)));
        sendJson(res, 429, { error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } });
        return;
      }
      if (buckets.size > 1024) {
        for (const [key, value] of buckets) if (now >= value.resetAt) buckets.delete(key);
      }
      if (active >= maxConcurrent) {
        sendJson(res, 429, { error: { message: 'Too many concurrent requests', type: 'rate_limit_error' } });
        return;
      }

      if (fileRoutes.has(pathname)) {
        if (!fileSync) {
          sendJson(res, 503, { error: { message: 'File sync unavailable', type: 'api_error' } });
          return;
        }
        if (pathname === '/v1/files') {
          if (req.method !== 'GET') {
            sendJson(res, 405, { error: { message: 'Method not allowed', type: 'invalid_request_error' } });
            return;
          }
          const url = new URL(req.url || '/', 'http://localhost');
          sendJson(res, 200, { object: 'list', data: fileSync.list(url.searchParams.get('limit')) });
          return;
        }
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: { message: 'Method not allowed', type: 'invalid_request_error' } });
          return;
        }
        if (pathname === '/v1/files/scan') {
          fileSync.scanRecent();
          sendJson(res, 202, { ok: true, code: 'scan_started' });
          return;
        }
        let body;
        try { body = await readJsonBody(req); }
        catch {
          sendJson(res, 400, { error: { message: 'invalid_json', type: 'invalid_request_error' } });
          return;
        }
        if (pathname === '/v1/files/sync') {
          if (!body || typeof body.sessionKey !== 'string' || !body.sessionKey.trim()) {
            sendJson(res, 400, { error: { message: 'sessionKey is required', type: 'invalid_request_error' } });
            return;
          }
          fileSync.syncSession(body.sessionKey.trim());
          sendJson(res, 202, { ok: true, code: 'session_sync_started' });
          return;
        }
        sendJson(res, 200, fileSync.retry(body && body.id));
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/models') {
        sendJson(res, 200, {
          object: 'list',
          data: models.map((id) => ({ id, object: 'model', created: 0, owned_by: 'amoo' })),
        });
        return;
      }
      if (req.method !== 'POST' || pathname !== '/v1/chat/completions') {
        sendJson(res, 405, { error: { message: 'Method not allowed', type: 'invalid_request_error' } });
        return;
      }

      let payload;
      try { payload = await readJsonBody(req); }
      catch (error) {
        sendJson(res, error.message === 'body_too_large' ? 413 : 400, {
          error: { message: error.message, type: 'invalid_request_error' },
        });
        return;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        sendJson(res, 400, { error: { message: 'Body must be a JSON object', type: 'invalid_request_error' } });
        return;
      }
      if (!allowedModels.has(payload.model)) {
        sendJson(res, 400, { error: { message: `Unknown model "${payload.model}"`, type: 'invalid_request_error' } });
        return;
      }
      const hasTools = Array.isArray(payload.tools) && payload.tools.length > 0;
      let toolMode = false;
      if (hasTools) {
        try {
          const tools = normalizeTools(payload.tools);
          const choice = normalizeToolChoice(payload.tool_choice, tools);
          if (tools.length === 0) throw new Error('invalid_tools');
          toolMode = choice !== 'none';
          if (toolMode && typeof toolHandler !== 'function') throw new Error('tool_handler_unavailable');
        } catch (error) {
          sendJson(res, 400, {
            error: { message: error.message, type: 'invalid_request_error', code: 'invalid_tools' },
          });
          return;
        }
      } else if (payload.tool_choice !== undefined && payload.tool_choice !== null && payload.tool_choice !== 'none') {
        sendJson(res, 400, {
          error: { message: 'tool_choice requires a non-empty tools array', type: 'invalid_request_error', code: 'invalid_tool_choice' },
        });
        return;
      }
      if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
        sendJson(res, 400, { error: { message: 'messages must be a non-empty array', type: 'invalid_request_error' } });
        return;
      }

      active += 1;
      counted = true;
      const id = `chatcmpl-${crypto.randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);
      const stream = payload.stream === true;
      if (toolMode) res.setHeader('x-amoo-tool-mode', 'compat');
      let wroteRole = false;
      const writeChunk = (delta, finishReason = null) => {
        if (res.destroyed) return;
        res.write(`data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created,
          model: payload.model,
          ...(toolMode ? { system_fingerprint: 'amoo-compat-tools-v1' } : {}),
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`);
      };
      if (stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        writeChunk({ role: 'assistant' });
        wroteRole = true;
      }
      try {
        const result = await (toolMode
          ? toolHandler({
            model: payload.model,
            messages: payload.messages,
            tools: payload.tools,
            toolChoice: payload.tool_choice,
            signal: controller.signal,
          })
          : options.chatHandler({
            model: payload.model,
            messages: payload.messages,
            stream,
            signal: controller.signal,
            onDelta: (delta) => {
              if (!stream || res.destroyed) return;
              if (!wroteRole) {
                writeChunk({ role: 'assistant' });
                wroteRole = true;
              }
              writeChunk({ content: String(delta) });
            },
          }));
        if (controller.signal.aborted || res.destroyed) return;
        const toolCalls = Array.isArray(result.toolCalls) ? result.toolCalls : [];
        const finishReason = toolCalls.length ? 'tool_calls' : 'stop';
        if (stream) {
          if (toolMode && result.text) writeChunk({ content: result.text });
          toolCalls.forEach((call, callIndex) => {
            const index = Number.isInteger(call.index) ? call.index : callIndex;
            const args = String(call.function && call.function.arguments || '{}');
            writeChunk({ tool_calls: [{
              index,
              id: call.id,
              type: 'function',
              function: { name: call.function.name, arguments: '' },
            }] });
            for (let offset = 0; offset < args.length; offset += 24) {
              writeChunk({ tool_calls: [{ index, function: { arguments: args.slice(offset, offset + 24) } }] });
            }
          });
          writeChunk({}, finishReason);
          if (payload.stream_options && payload.stream_options.include_usage) {
            res.write(`data: ${JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created,
              model: payload.model,
              ...(toolMode ? { system_fingerprint: 'amoo-compat-tools-v1' } : {}),
              choices: [],
              usage: usageOf(result),
            })}\n\n`);
          }
          res.end('data: [DONE]\n\n');
        } else {
          const message = { role: 'assistant', content: result.text || null };
          if (toolCalls.length) {
            message.tool_calls = toolCalls.map(({ id, type, function: fn }) => ({ id, type, function: fn }));
          }
          sendJson(res, 200, {
            id,
            object: 'chat.completion',
            created,
            model: payload.model,
            ...(toolMode ? { system_fingerprint: 'amoo-compat-tools-v1' } : {}),
            choices: [{ index: 0, message, finish_reason: finishReason }],
            usage: usageOf(result),
          });
        }
      } catch (error) {
        if (controller.signal.aborted || res.destroyed) return;
        if (!res.headersSent) {
          sendJson(res, 502, { error: { message: 'Amoo native unavailable', type: 'api_error' } });
        } else {
          res.write(`data: ${JSON.stringify({ error: { message: 'Amoo stream interrupted', type: 'api_error' } })}\n\n`);
          res.end('data: [DONE]\n\n');
        }
      }
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: { message: 'Gateway internal error', type: 'api_error' } });
      } else {
        res.destroy();
      }
    }
  });
}

module.exports = { DEFAULT_MODELS, MAX_BODY_BYTES, createServer, readJsonBody, safeEqual, usageOf };
