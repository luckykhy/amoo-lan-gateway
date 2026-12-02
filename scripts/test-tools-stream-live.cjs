'use strict';

const key = process.env.AMOO_LAN_KEY || '';
if (!key) throw new Error('AMOO_LAN_KEY is required');

(async () => {
  const response = await fetch('http://127.0.0.1:8787/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'openclaw/main',
      stream: true,
      messages: [{ role: 'user', content: 'Call get_local_time.' }],
      tools: [{ type: 'function', function: { name: 'get_local_time', parameters: { type: 'object', properties: {} } } }],
      tool_choice: 'required',
    }),
  });
  let text = '';
  for await (const chunk of response.body) text += Buffer.from(chunk).toString('utf8');
  console.log(JSON.stringify({
    status: response.status,
    mode: response.headers.get('x-amoo-tool-mode'),
    hasToolCalls: text.includes('"tool_calls"'),
    finish: text.includes('"finish_reason":"tool_calls"'),
    done: text.includes('data: [DONE]'),
  }));
  if (response.status !== 200 || !text.includes('"tool_calls"') || !text.includes('"finish_reason":"tool_calls"') || !text.includes('data: [DONE]')) {
    process.exitCode = 2;
  }
})().catch((error) => {
  console.error(JSON.stringify({ ok: false, message: error.message }));
  process.exitCode = 1;
});
