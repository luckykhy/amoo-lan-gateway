'use strict';

const { connectAgentBus, randomHex } = require('./agentbus.cjs');
const { buildToolPrompt, normalizeToolChoice, normalizeTools, parseToolResponse } = require('./tool-compat.cjs');

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function textOf(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === 'string') return part;
      const rec = asRecord(part);
      return rec ? String(rec.text || rec.content || '') : '';
    }).join('\n');
  }
  const rec = asRecord(value);
  return rec ? String(rec.text || rec.content || '') : '';
}

function parseStreamEvent(frame) {
  const rec = asRecord(frame);
  if (!rec) return null;
  let event = '';
  let payload = null;
  if (rec.type === 'event') {
    event = String(rec.event || '');
    payload = asRecord(rec.payload) || rec;
  } else if (rec.type === 'req' && rec.method === 'node.event') {
    const params = asRecord(rec.params);
    if (!params) return null;
    event = String(params.event || '');
    payload = asRecord(params.payload) || params;
  } else {
    return null;
  }
  if (!event) return null;
  const role = String(payload.role || '');
  if (role && role !== 'assistant') return null;
  const metadata = asRecord(payload.metadata) || {};
  const message = asRecord(payload.message) || {};
  const sessionKey = String(
    payload.sessionKey || payload.session_key || payload.sessionId || payload.session_id
    || metadata.sessionKey || metadata.session_key || metadata.sessionId || metadata.session_id || '',
  );
  if (!sessionKey) return null;
  const runId = String(
    payload.runId || payload.run_id || payload.id || metadata.runId || metadata.run_id
    || message.runId || message.run_id || '',
  );
  const deltaObj = asRecord(payload.delta) || {};
  const data = asRecord(payload.data) || {};
  const deltaText = String(
    payload.deltaText || payload.contentDelta || payload.textDelta
    || deltaObj.text || deltaObj.content || deltaObj.textDelta || deltaObj.contentDelta
    || data.delta || data.textDelta || data.contentDelta || data.text
    || (typeof payload.delta === 'string' ? payload.delta : '') || '',
  );
  const state = String(payload.state || payload.status || payload.stopReason || payload.stop_reason
    || message.state || message.status || message.stopReason || metadata.state || metadata.lifecyclePhase || '').toLowerCase();
  const finished = payload.done === true || payload.finished === true || payload.final === true
    || ['done', 'finished', 'turn_done', 'completed', 'complete'].includes(state)
    || (metadata.streaming === false && !Array.isArray(payload.toolCalls));
  return { event, sessionKey, runId, deltaText, finished, state };
}

function buildAmooPrompt(messages) {
  const lines = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message && message.role === 'assistant' ? 'Assistant'
      : message && message.role === 'system' ? 'System' : 'User';
    const text = textOf(message && message.content !== undefined ? message.content : message && message.text).trim();
    if (text) lines.push(`${role}: ${text}`);
  }
  return lines.join('\n\n').trim() || '你好';
}

async function prepareTurn(port, messages, options = {}) {
  const client = await connectAgentBus(port);
  const agentId = String(options.agentId || 'main').replace(/[^a-zA-Z0-9_-]/g, '') || 'main';
  const sessionKey = `agent:${agentId}:lan-${randomHex(16)}`;
  const created = await client.request('sessions.reset', { key: sessionKey, reason: 'new' }, 15000);
  const key = created.payload && created.payload.key || sessionKey;
  const runId = `lan-${randomHex(16)}`;
  const sentAt = Date.now();
  const sent = await client.request('chat.send', {
    sessionId: key,
    text: buildAmooPrompt(messages),
    stepclaw: {
      session_id: key,
      msg_id: runId,
      channelMessageId: runId,
      trace_id: `tr-${runId}`,
    },
    attachments: [],
    idempotencyKey: runId,
  }, 20000);
  if (!sent.ok || !sent.payload || sent.payload.accepted === false) {
    client.close();
    throw new Error('amoo_chat_rejected');
  }
  return { client, sessionKey: key, runId, sentAt };
}

async function readHistory(turn) {
  const history = await turn.client.request('chat.history', { sessionId: turn.sessionKey, limit: 20 }, 15000);
  const rows = history.payload && Array.isArray(history.payload.messages) ? history.payload.messages : [];
  const answer = rows.find((row) => row && row.role === 'assistant'
    && (row.runId === turn.runId || Number(row.timestamp || 0) >= turn.sentAt));
  if (!answer) return null;
  if (answer.errorMessage) throw new Error(`amoo_chat_error:${answer.errorMessage}`);
  const text = textOf(answer.content !== undefined ? answer.content : answer.text).trim();
  if (!text) return null;
  return {
    text,
    model: answer.responseModel || answer.model || 'amoo-native',
    provider: answer.provider || 'default',
    usage: answer.usage || null,
    sessionKey: turn.sessionKey,
  };
}

function abortError(signal) {
  const error = new Error('client_disconnected');
  error.code = 'client_disconnected';
  return error;
}

async function chatWithAmoo(port, messages, options = {}) {
  const turn = await prepareTurn(port, messages, options);
  const timeoutMs = Number(options.timeoutMs || 180000);
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      if (options.signal && options.signal.aborted) throw abortError(options.signal);
      await new Promise((resolve) => setTimeout(resolve, 750));
      const result = await readHistory(turn);
      if (result) return result;
    }
    throw new Error('amoo_chat_timeout');
  } finally {
    turn.client.close();
  }
}

async function chatWithAmooStream(port, messages, options = {}) {
  const turn = await prepareTurn(port, messages, options);
  const timeoutMs = Number(options.timeoutMs || 180000);
  const deadline = Date.now() + timeoutMs;
  const queue = [];
  const waiters = [];
  let streamed = '';
  let sawFinished = false;
  const onEvent = (frame) => {
    const event = parseStreamEvent(frame);
    if (!event || event.sessionKey !== turn.sessionKey) return;
    if (event.runId && event.runId !== turn.runId && !event.finished) return;
    queue.push(event);
    for (const waiter of waiters.splice(0)) waiter();
  };
  turn.client.onEvent(onEvent);
  const nextEvent = (waitMs) => new Promise((resolve) => {
    if (queue.length) return resolve(queue.shift());
    const timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
      resolve(null);
    }, waitMs);
    const waiter = () => {
      clearTimeout(timer);
      resolve(queue.shift() || null);
    };
    waiters.push(waiter);
  });
  const emit = (text) => {
    if (!text || !options.onDelta) return;
    streamed += text;
    options.onDelta(text);
  };
  try {
    while (Date.now() < deadline) {
      if (options.signal && options.signal.aborted) throw abortError(options.signal);
      const event = await nextEvent(1000);
      if (event) {
        if (event.deltaText) emit(event.deltaText);
        if (event.finished) {
          sawFinished = true;
          break;
        }
      }
    }
    if (!sawFinished && Date.now() >= deadline) throw new Error('amoo_chat_timeout');
    let result = await readHistory(turn);
    if (!result) throw new Error('amoo_chat_empty_response');
    if (!streamed) emit(result.text);
    else if (result.text.startsWith(streamed) && result.text.length > streamed.length) emit(result.text.slice(streamed.length));
    return result;
  } finally {
    turn.client.close();
  }
}

async function chatWithTools(port, messages, options = {}) {
  const tools = normalizeTools(options.tools);
  if (tools.length === 0) throw new Error('tools_required');
  const choice = normalizeToolChoice(options.toolChoice, tools);
  if (choice === 'none') return chatWithAmoo(port, messages, options);
  const prompt = buildToolPrompt(messages, tools, choice);
  const result = await chatWithAmoo(port, [{ role: 'user', content: prompt }], options);
  const parsed = parseToolResponse(result.text, tools, choice);
  return { ...result, text: parsed.content, ...parsed };
}

module.exports = {
  buildAmooPrompt,
  chatWithAmoo,
  chatWithAmooStream,
  chatWithTools,
  parseStreamEvent,
  textOf,
};
