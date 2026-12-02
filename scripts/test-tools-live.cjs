'use strict';

const base = process.env.AMOO_LAN_BASE_URL || 'http://127.0.0.1:8787/v1';
const key = process.env.AMOO_LAN_KEY || '';
if (!key) throw new Error('AMOO_LAN_KEY is required');

async function chat(body) {
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'openclaw/main', ...body }),
  });
  const json = await response.json();
  return { status: response.status, mode: response.headers.get('x-amoo-tool-mode'), json };
}

(async () => {
  const tools = [{
    type: 'function',
    function: {
      name: 'get_local_time',
      description: 'Return the current local time in ISO format.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  }];
  const first = await chat({
    messages: [{ role: 'user', content: 'What time is it? Use get_local_time.' }],
    tools,
    tool_choice: 'required',
  });
  const choice = first.json.choices && first.json.choices[0];
  const call = choice && choice.message && choice.message.tool_calls && choice.message.tool_calls[0];
  console.log(JSON.stringify({
    firstStatus: first.status,
    mode: first.mode,
    finishReason: choice && choice.finish_reason,
    toolName: call && call.function.name,
    arguments: call && call.function.arguments,
    error: first.json.error,
  }));
  if (!call) process.exitCode = 2;
  else {
    const second = await chat({
      messages: [
        { role: 'user', content: 'What time is it? Use get_local_time.' },
        { role: 'assistant', content: choice.message.content, tool_calls: choice.message.tool_calls },
        { role: 'tool', tool_call_id: call.id, content: JSON.stringify({ iso: new Date().toISOString() }) },
      ],
      tools,
      tool_choice: 'auto',
    });
    const finalChoice = second.json.choices && second.json.choices[0];
    console.log(JSON.stringify({
      secondStatus: second.status,
      secondMode: second.mode,
      finishReason: finalChoice && finalChoice.finish_reason,
      content: finalChoice && finalChoice.message && finalChoice.message.content,
      error: second.json.error,
    }));
    if (second.status !== 200 || !finalChoice || !finalChoice.message.content) process.exitCode = 3;
  }
})().catch((error) => {
  console.error(JSON.stringify({ ok: false, message: error.message }));
  process.exitCode = 1;
});
