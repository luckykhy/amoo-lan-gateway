'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MODELS = Object.freeze([
  'openclaw/default',
  'openclaw/main',
  'openclaw/proactive',
  'openclaw/task-bot',
]);

function configPath(env = process.env) {
  const explicit = String(env.ZCODE_PROVIDER_CONFIG_FILE || '').trim();
  if (explicit) return explicit;
  const home = String(env.USERPROFILE || env.HOME || '').trim();
  return home ? path.join(home, '.zcode', 'v2', 'provider_config.json') : '';
}

function providerRule(apiKey, baseUrl) {
  return {
    providerId: 'amoo-api',
    templateId: null,
    providerName: 'Amoo API',
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey },
      api: { type: 'openai-chat-completions', baseUrl },
      personalModelIds: [...MODELS],
      modelOrder: [...MODELS],
    },
  };
}

function upsertAmooProvider(doc, apiKey, baseUrl) {
  if (!doc || typeof doc !== 'object' || !doc.config || typeof doc.config !== 'object') {
    throw new Error('zcode_provider_schema_invalid');
  }
  const config = doc.config;
  const holder = config.providerConfigRules || (config.providerConfigRules = {});
  if (!Array.isArray(holder.providerRules)) holder.providerRules = [];
  holder.providerRules = holder.providerRules.filter((rule) => !(rule && rule.providerId === 'amoo-api-8899'));
  const next = providerRule(apiKey, baseUrl);
  const index = holder.providerRules.findIndex((rule) => rule && rule.providerId === 'amoo-api');
  if (index >= 0) holder.providerRules[index] = next;
  else holder.providerRules.push(next);

  if (!Array.isArray(config.providerOrder)) config.providerOrder = [];
  config.providerOrder = config.providerOrder.filter((id) => id !== 'amoo-api-8899');
  if (!config.providerOrder.includes('amoo-api')) config.providerOrder.push('amoo-api');

  const modelHolder = config.modelConfigRules || (config.modelConfigRules = {});
  if (!Array.isArray(modelHolder.providerModelRules)) modelHolder.providerModelRules = [];
  modelHolder.providerModelRules = modelHolder.providerModelRules.filter((rule) => !(
    rule && (rule.providerId === 'amoo-api' || rule.providerId === 'amoo-api-8899') && MODELS.includes(rule.modelId)
  ));
  for (const modelId of MODELS) {
    modelHolder.providerModelRules.push({
      modelId,
      providerId: 'amoo-api',
      config: {
        enabled: true,
        properties: {
          inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
          supportsToolCall: true,
          supportsJsonSchemaOutput: false,
          supportsNativeWebSearch: false,
          supportsMidConversationSystem: false,
        },
      },
    });
  }
  return doc;
}

function configure(options = {}) {
  const env = options.env || process.env;
  const apiKey = String(options.apiKey || env.AMOO_LAN_KEY || '').trim();
  if (!apiKey) throw new Error('lan_key_required');
  const file = configPath(env);
  if (!file) throw new Error('zcode_provider_config_unavailable');
  const baseUrl = String(options.baseUrl || 'http://127.0.0.1:8787/v1');
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error('zcode_provider_config_unreadable'); }
  upsertAmooProvider(doc, apiKey, baseUrl);
  const backup = `${file}.bak-amoo-${Date.now()}`;
  fs.copyFileSync(file, backup);
  const tmp = `${file}.tmp-amoo-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.copyFileSync(tmp, file);
    fs.unlinkSync(tmp);
  }
  return { ok: true, file, backup, providerId: 'amoo-api', baseUrl, models: [...MODELS] };
}

if (require.main === module) {
  try {
    console.log(JSON.stringify(configure()));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, code: error.code || 'configure_failed', message: error.message }));
    process.exitCode = 1;
  }
}

module.exports = { MODELS, configPath, configure, providerRule, upsertAmooProvider };
