'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createForward } = require('./adb-tunnel.cjs');
const { chatWithAmoo, chatWithAmooStream, chatWithTools } = require('./amoo-chat.cjs');
const { FileSyncManager } = require('./file-sync-manager.cjs');
const { createServer } = require('./server.cjs');

function runtimeDir() {
  return process.env.AMOO_GATEWAY_STATE_DIR
    || path.join(process.env.LOCALAPPDATA || process.env.USERPROFILE || '.', 'AmooLanGateway');
}

async function main() {
  const lanKey = String(process.env.AMOO_LAN_KEY || '').trim();
  if (!lanKey) throw new Error('lan_key_required');
  const forward = createForward({ target: 'localabstract:agentbus' });
  let server;
  let fileSync;
  try {
    const host = process.env.AMOO_LAN_HOST || '0.0.0.0';
    const port = Number(process.env.AMOO_LAN_PORT || 8787);
    fileSync = new FileSyncManager({
      port: forward.port,
      outputDir: process.env.AMOO_FILES_DIR || 'D:\\Portable\\AmooFiles',
      logger: console,
    });
    const syncResult = (result) => {
      if (result && result.sessionKey) fileSync.syncSession(result.sessionKey);
      return result;
    };
    server = createServer({
      lanKey,
      fileSync,
      toolHandler: async ({ model, messages, tools, toolChoice, signal }) => {
        const agentId = model === 'amoo' ? 'main' : String(model).split('/')[1] || 'main';
        return syncResult(await chatWithTools(forward.port, messages, { agentId, tools, toolChoice, signal }));
      },
      chatHandler: async ({ model, messages, stream, signal, onDelta }) => {
        const agentId = model === 'amoo' ? 'main' : String(model).split('/')[1] || 'main';
        if (stream) return syncResult(await chatWithAmooStream(forward.port, messages, { agentId, signal, onDelta }));
        return syncResult(await chatWithAmoo(forward.port, messages, { agentId, signal }));
      },
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    fileSync.start();
    fs.mkdirSync(runtimeDir(), { recursive: true });
    fs.writeFileSync(path.join(runtimeDir(), 'runtime.json'), `${JSON.stringify({
      pid: process.pid,
      serial: forward.serial,
      forwardPort: forward.port,
      transport: 'adb-forward -> phone @agentbus',
      listenHost: host,
      listenPort: port,
      publicModels: ['openclaw/default', 'openclaw/main', 'openclaw/proactive', 'openclaw/task-bot'],
      fileSync: { outputDir: fileSync.outputDir, stateFile: fileSync.stateFile },
      startedAt: new Date().toISOString(),
    }, null, 2)}\n`, { mode: 0o600 });
    console.log(JSON.stringify({
      ok: true,
      listen: `http://${host}:${port}/v1`,
      publicModels: ['openclaw/default', 'openclaw/main', 'openclaw/proactive', 'openclaw/task-bot'],
      transport: 'agentbus',
    }));
  } catch (error) {
    forward.remove();
    throw error;
  }

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await new Promise((resolve) => server.close(resolve));
    if (fileSync) await fileSync.stop();
    forward.remove();
    try { fs.unlinkSync(path.join(runtimeDir(), 'runtime.json')); } catch { /* already absent */ }
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, code: error.code || 'startup_failed', message: error.message }));
    process.exitCode = 1;
  });
}

module.exports = { main, runtimeDir };
