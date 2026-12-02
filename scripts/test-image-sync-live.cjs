'use strict';

const fs = require('node:fs');
const key = process.env.AMOO_LAN_KEY || '';
if (!key) throw new Error('AMOO_LAN_KEY is required');
const base = process.env.AMOO_LAN_BASE_URL || 'http://127.0.0.1:8787/v1';
const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };

(async () => {
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'openclaw/main',
      messages: [{ role: 'user', content: 'Generate a simple image of a blue circle on a white background. Attach the generated image file.' }],
    }),
  });
  const chat = await response.json();
  console.log(JSON.stringify({ chatStatus: response.status, content: chat.choices && chat.choices[0].message.content, error: chat.error }));
  const deadline = Date.now() + 180000;
  let last = [];
  while (Date.now() < deadline) {
    const doc = await fetch(`${base}/files`, { headers }).then((r) => r.json());
    last = doc.data || [];
    const match = last.find((item) => String(item.mime).startsWith('image/') && item.status === 'synced');
    if (match) {
      const data = fs.readFileSync(match.localPath);
      console.log(JSON.stringify({ ok: data.length > 12, file: match, bytes: data.length }));
      if (data.length <= 12) process.exitCode = 3;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  console.log(JSON.stringify({ ok: false, timeout: true, recent: last.slice(0, 10) }));
  process.exitCode = 4;
})().catch((error) => {
  console.error(JSON.stringify({ ok: false, message: error.message }));
  process.exitCode = 1;
});
