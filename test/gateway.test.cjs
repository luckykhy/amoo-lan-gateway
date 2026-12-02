'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer, safeEqual, usageOf } = require('../src/server.cjs');
const { parseStreamEvent } = require('../src/amoo-chat.cjs');
const { MODELS, upsertAmooProvider } = require('../scripts/configure-zcode.cjs');
const { buildToolPrompt, normalizeTools, parseToolResponse, validateSchema } = require('../src/tool-compat.cjs');

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve));
}

test('safeEqual compares exact byte strings', () => {
  assert.equal(safeEqual('Bearer abc', 'Bearer abc'), true);
  assert.equal(safeEqual('Bearer abc', 'Bearer abd'), false);
  assert.equal(safeEqual('a', 'aa'), false);
});

test('usageOf accepts Amoo and OpenAI usage shapes', () => {
  assert.deepEqual(usageOf({ usage: { input_tokens: 3, output_tokens: 2 } }), {
    prompt_tokens: 3, completion_tokens: 2, total_tokens: 5,
  });
});

test('AgentBus stream parser handles event and node.event frames', () => {
  const direct = parseStreamEvent({
    type: 'event', event: 'chat.delta',
    payload: { sessionKey: 's1', runId: 'r1', role: 'assistant', delta: 'hello' },
  });
  assert.equal(direct.deltaText, 'hello');
  assert.equal(direct.finished, false);
  const viaNode = parseStreamEvent({
    type: 'req', method: 'node.event',
    params: { event: 'chat.message', payload: { sessionKey: 's1', role: 'assistant', state: 'turn_done' } },
  });
  assert.equal(viaNode.finished, true);
  assert.equal(parseStreamEvent({ type: 'event', event: 'chat.delta', payload: { role: 'assistant', delta: 'x' } }), null);
});

test('ZCode provider upsert preserves schema shape and four models', () => {
  const doc = { config: { providerOrder: [], providerConfigRules: { providerRules: [] }, modelConfigRules: { providerModelRules: [] } } };
  upsertAmooProvider(doc, 'test-key', 'http://127.0.0.1:8787/v1');
  const rule = doc.config.providerConfigRules.providerRules[0];
  assert.equal(rule.providerId, 'amoo-api');
  assert.equal(rule.providerName, 'Amoo API');
  assert.equal(rule.config.api.baseUrl, 'http://127.0.0.1:8787/v1');
  assert.deepEqual(rule.config.personalModelIds, MODELS);
  assert.equal(doc.config.modelConfigRules.providerModelRules.length, 4);
  assert.equal(doc.config.modelConfigRules.providerModelRules[0].config.properties.supportsToolCall, true);
});

test('tool compatibility parses strict JSON and validates schema', () => {
  const tools = normalizeTools([{ type: 'function', function: {
    name: 'get_local_time',
    parameters: { type: 'object', properties: { timezone: { type: 'string' } }, required: ['timezone'], additionalProperties: false },
  } }]);
  const prompt = buildToolPrompt([{ role: 'user', content: 'time?' }], tools, 'required');
  assert.match(prompt, /PAYLOAD_JSON/);
  const parsed = parseToolResponse('{"tool":"get_local_time","arguments":{"timezone":"UTC"}}', tools, 'required');
  assert.equal(parsed.toolCalls[0].function.name, 'get_local_time');
  assert.equal(parsed.toolCalls[0].function.arguments, '{"timezone":"UTC"}');
  assert.throws(() => parseToolResponse('{"tool":"get_local_time","arguments":{}}', tools, 'required'), /required property/);
  assert.throws(() => parseToolResponse('{"content":"done"}', tools, 'required'), /tool_call_required/);
  assert.deepEqual(validateSchema({ timezone: 'UTC' }, tools[0].parameters), []);
  const final = parseToolResponse(JSON.stringify(JSON.stringify({ content: 'done' })), tools, 'auto');
  assert.equal(final.content, 'done');
});

test('LAN gateway auth, model allowlist, tool calls and SSE', async (t) => {
  const calls = [];
  const gateway = createServer({
    lanKey: 'lan-secret',
    logger: { info() {} },
    toolHandler: async () => ({
      text: '',
      toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'get_local_time', arguments: '{}' }, index: 0 }],
    }),
    chatHandler: async ({ model, messages, stream, onDelta }) => {
      calls.push({ model, messages });
      if (stream) onDelta('he');
      if (stream) onDelta('llo');
      return { text: 'hello', model: 'deepseek-v4.1-flash-adaptive' };
    },
  });
  const port = await listen(gateway);
  t.after(async () => close(gateway));
  const base = `http://127.0.0.1:${port}`;
  const headers = { authorization: 'Bearer lan-secret', 'content-type': 'application/json' };

  let response = await fetch(`${base}/v1/models`);
  assert.equal(response.status, 401);

  response = await fetch(`${base}/v1/models`, { headers });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data.map((item) => item.id), [
    'openclaw/default', 'openclaw/main', 'openclaw/proactive', 'openclaw/task-bot',
  ]);

  response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'openclaw/evil', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(response.status, 400);

  response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'openclaw/main', messages: [{ role: 'user', content: 'time?' }],
      tools: [{ type: 'function', function: { name: 'get_local_time', parameters: { type: 'object', properties: {} } } }],
      tool_choice: 'required',
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-amoo-tool-mode'), 'compat');
  const toolChat = await response.json();
  assert.equal(toolChat.choices[0].finish_reason, 'tool_calls');
  assert.equal(toolChat.choices[0].message.tool_calls[0].function.name, 'get_local_time');
  assert.equal(toolChat.system_fingerprint, 'amoo-compat-tools-v1');

  response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'openclaw/task-bot', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(response.status, 200);
  const chat = await response.json();
  assert.equal(chat.model, 'openclaw/task-bot');
  assert.equal(chat.choices[0].message.content, 'hello');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'openclaw/task-bot');

  response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'amoo', stream: true, stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(response.status, 200);
  const stream = await response.text();
  assert.match(stream, /"content":"he"/);
  assert.match(stream, /"content":"llo"/);
  assert.match(stream, /"finish_reason":"stop"/);
  assert.match(stream, /"usage"/);
  assert.match(stream, /data: \[DONE\]/);

  response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'openclaw/main', stream: true, messages: [{ role: 'user', content: 'time?' }],
      tools: [{ type: 'function', function: { name: 'get_local_time', parameters: { type: 'object', properties: {} } } }],
      tool_choice: 'required',
    }),
  });
  assert.equal(response.status, 200);
  const toolStream = await response.text();
  assert.match(toolStream, /"tool_calls"/);
  assert.match(toolStream, /"finish_reason":"tool_calls"/);
  assert.match(toolStream, /data: \[DONE\]/);
});
