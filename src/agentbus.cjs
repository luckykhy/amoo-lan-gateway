'use strict';

const net = require('node:net');
const crypto = require('node:crypto');

function randomHex(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

class AgentBusClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.pending = new Map();
    this.eventHandlers = [];
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (error) => this._failAll(error));
    socket.on('close', () => this._failAll(new Error('agentbus_closed')));
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length <= 0 || length > 16 * 1024 * 1024) {
        this._failAll(new Error('agentbus_bad_frame'));
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const raw = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let message;
      try {
        message = JSON.parse(raw.toString('utf8'));
      } catch {
        this._failAll(new Error('agentbus_bad_json'));
        return;
      }
      if (message.type === 'event') {
        for (const handler of this.eventHandlers) handler(message);
      } else if (message.type === 'req' && message.method === 'node.event') {
        const params = message.params || {};
        for (const handler of this.eventHandlers) {
          handler({ type: 'event', event: params.event, payload: params.payload });
        }
      }
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok === false) {
        const error = new Error(message.error && message.error.message || 'agentbus_error');
        error.code = message.error && message.error.code || 'agentbus_error';
        pending.reject(error);
      } else {
        pending.resolve(message);
      }
    }
  }

  _failAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(method, params = {}, timeoutMs = 30000) {
    const id = `${method}-${randomHex(8)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`agentbus_timeout:${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(encodeFrame({ type: 'req', id, method, params }));
    });
  }

  onEvent(handler) {
    this.eventHandlers.push(handler);
    return () => {
      this.eventHandlers = this.eventHandlers.filter((item) => item !== handler);
    };
  }

  close() {
    try { this.socket.end(); } catch { /* already closed */ }
  }
}

function connectAgentBus(port, options = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), '127.0.0.1');
    socket.setTimeout(10000, () => {
      socket.destroy();
      reject(new Error('agentbus_connect_timeout'));
    });
    socket.once('connect', async () => {
      try {
        const client = new AgentBusClient(socket);
        const response = await client.request('connect', {
          minProtocol: 3,
          maxProtocol: 3,
          role: 'channel',
          client: {
            id: `amoo-lan-gateway-${randomHex(8)}`,
            displayName: 'Amoo LAN Gateway',
            version: '1.0.0',
            platform: 'windows',
          },
        }, 10000);
        if (!response.ok || !response.payload || response.payload.protocol !== 3) {
          throw new Error('agentbus_protocol_mismatch');
        }
        socket.setTimeout(0);
        resolve(client);
      } catch (error) {
        socket.destroy();
        reject(error);
      }
    });
    socket.once('error', reject);
  });
}

module.exports = {
  AgentBusClient,
  connectAgentBus,
  encodeFrame,
  randomHex,
};
