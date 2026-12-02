'use strict';

const fs = require('node:fs');
const key = process.env.AMOO_LAN_KEY || '';
if (!key) throw new Error('AMOO_LAN_KEY is required');
const base = process.env.AMOO_LAN_BASE_URL || 'http://127.0.0.1:8787/v1';
const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };

async function chat() {
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'openclaw/main',
      messages: [{
        role: 'user',
        content: 'Create a text file named amoo-file-sync-test.txt containing exactly FILE_SYNC_OK. Attach the generated file or provide its download link in your final reply.',
      }],
    }),
  });
  return { status: response.status, json: await response.json() };
}

async function files() {
  const response = await fetch(`${base}/files`, { headers });
  return response.json();
}

(async () => {
  const result = await chat();
  const choice = result.json.choices && result.json.choices[0];
  console.log(JSON.stringify({ chatStatus: result.status, content: choice && choice.message.content, error: result.json.error }));
  if (result.status !== 200) process.exitCode = 2;
  const deadline = Date.now() + 150000;
  let last = [];
  while (Date.now() < deadline) {
    const doc = await files();
    last = doc.data || [];
    const match = last.find((item) => String(item.fileName).includes('amoo-file-sync-test'));
    if (match && match.status === 'synced') {
      const content = fs.existsSync(match.localPath) ? fs.readFileSync(match.localPath, 'utf8') : null;
      console.log(JSON.stringify({ ok: content === 'FILE_SYNC_OK', file: match, content }));
      if (content !== 'FILE_SYNC_OK') process.exitCode = 3;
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
