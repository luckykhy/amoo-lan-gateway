'use strict';

const crypto = require('node:crypto');

const MAX_TOOL_CALLS = 4;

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

function normalizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  const normalized = [];
  const seen = new Set();
  for (const tool of tools) {
    const fn = tool && tool.type === 'function' ? tool.function : tool;
    const name = String(fn && fn.name || '').trim();
    if (!name || seen.has(name)) continue;
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new Error('invalid_tool_name');
    const parameters = fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} };
    normalized.push({
      name,
      description: String(fn.description || '').slice(0, 2000),
      parameters,
    });
    seen.add(name);
    if (normalized.length >= 32) break;
  }
  return normalized;
}

function normalizeToolChoice(choice, tools) {
  if (choice === undefined || choice === null || choice === 'auto') return 'auto';
  if (choice === 'none') return 'none';
  if (choice === 'required') return 'required';
  const rec = asRecord(choice);
  const name = rec && rec.type === 'function' && rec.function ? String(rec.function.name || '') : '';
  if (!name || !tools.some((tool) => tool.name === name)) throw new Error('invalid_tool_choice');
  return name;
}

function resolveRef(ref, root) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  let current = root;
  for (const part of ref.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!current || typeof current !== 'object' || !(key in current)) return null;
    current = current[key];
  }
  return current;
}

function typeMatches(value, type) {
  switch (type) {
    case 'null': return value === null;
    case 'boolean': return typeof value === 'boolean';
    case 'object': return Boolean(asRecord(value));
    case 'array': return Array.isArray(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'string': return typeof value === 'string';
    default: return true;
  }
}

function validateSchema(value, schema, root = schema, path = '$', depth = 0) {
  const errors = [];
  if (depth > 32) return [`${path}: schema nesting too deep`];
  if (schema === true) return errors;
  if (schema === false) return [`${path}: value is not allowed`];
  const s = asRecord(schema);
  if (!s) return errors;
  if (s.$ref) {
    const target = resolveRef(s.$ref, root);
    if (!target) errors.push(`${path}: unresolved schema ref ${s.$ref}`);
    else errors.push(...validateSchema(value, target, root, path, depth + 1));
  }
  if (s.allOf) for (const item of s.allOf) errors.push(...validateSchema(value, item, root, path, depth + 1));
  if (s.anyOf) {
    const matches = s.anyOf.some((item) => validateSchema(value, item, root, path, depth + 1).length === 0);
    if (!matches) errors.push(`${path}: does not match anyOf`);
  }
  if (s.oneOf) {
    const count = s.oneOf.filter((item) => validateSchema(value, item, root, path, depth + 1).length === 0).length;
    if (count !== 1) errors.push(`${path}: must match exactly one oneOf schema`);
  }
  if (s.not && validateSchema(value, s.not, root, path, depth + 1).length === 0) errors.push(`${path}: matches forbidden schema`);
  if (Object.prototype.hasOwnProperty.call(s, 'const') && value !== s.const) errors.push(`${path}: must equal const`);
  if (Array.isArray(s.enum) && !s.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) errors.push(`${path}: value not in enum`);
  if (s.type) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((type) => typeMatches(value, type))) errors.push(`${path}: expected ${types.join('|')}`);
  }

  const obj = asRecord(value);
  if (obj) {
    if (Array.isArray(s.required)) {
      for (const key of s.required) if (!(key in obj)) errors.push(`${path}.${key}: required property missing`);
    }
    const properties = asRecord(s.properties) || {};
    for (const [key, item] of Object.entries(obj)) {
      if (properties[key]) errors.push(...validateSchema(item, properties[key], root, `${path}.${key}`, depth + 1));
      else if (s.additionalProperties === false) errors.push(`${path}.${key}: additional property not allowed`);
      else if (asRecord(s.additionalProperties)) errors.push(...validateSchema(item, s.additionalProperties, root, `${path}.${key}`, depth + 1));
    }
  }

  if (Array.isArray(value)) {
    if (Number.isInteger(s.minItems) && value.length < s.minItems) errors.push(`${path}: too few items`);
    if (Number.isInteger(s.maxItems) && value.length > s.maxItems) errors.push(`${path}: too many items`);
    if (s.uniqueItems) {
      const seen = new Set(value.map((item) => JSON.stringify(item)));
      if (seen.size !== value.length) errors.push(`${path}: items must be unique`);
    }
    if (s.items) for (let i = 0; i < value.length; i += 1) errors.push(...validateSchema(value[i], s.items, root, `${path}[${i}]`, depth + 1));
  }

  if (typeof value === 'string') {
    if (Number.isInteger(s.minLength) && value.length < s.minLength) errors.push(`${path}: string too short`);
    if (Number.isInteger(s.maxLength) && value.length > s.maxLength) errors.push(`${path}: string too long`);
    if (typeof s.pattern === 'string' && s.pattern.length <= 256) {
      try { if (!(new RegExp(s.pattern)).test(value)) errors.push(`${path}: string pattern mismatch`); }
      catch { errors.push(`${path}: invalid schema pattern`); }
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof s.minimum === 'number' && value < s.minimum) errors.push(`${path}: below minimum`);
    if (typeof s.maximum === 'number' && value > s.maximum) errors.push(`${path}: above maximum`);
    if (typeof s.exclusiveMinimum === 'number' && value <= s.exclusiveMinimum) errors.push(`${path}: below exclusive minimum`);
    if (typeof s.exclusiveMaximum === 'number' && value >= s.exclusiveMaximum) errors.push(`${path}: above exclusive maximum`);
    if (typeof s.multipleOf === 'number' && s.multipleOf > 0) {
      const ratio = value / s.multipleOf;
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) errors.push(`${path}: not a multipleOf ${s.multipleOf}`);
    }
  }
  return errors;
}

function renderConversation(messages) {
  return (Array.isArray(messages) ? messages : []).map((message) => {
    const rec = asRecord(message) || {};
    const item = { role: String(rec.role || 'user'), content: textOf(rec.content !== undefined ? rec.content : rec.text) };
    if (Array.isArray(rec.tool_calls) && rec.tool_calls.length) {
      item.tool_calls = rec.tool_calls.map((call) => {
        const fn = call && call.function || {};
        return { id: call.id, name: fn.name, arguments: fn.arguments };
      });
    }
    if (rec.tool_call_id) item.tool_call_id = rec.tool_call_id;
    return item;
  });
}

function buildToolPrompt(messages, tools, choice) {
  const payload = {
    tool_choice: choice,
    tools,
    conversation: renderConversation(messages),
  };
  return [
    'Continue this Amoo conversation.',
    'The listed functions are client-side tools. You cannot execute them; ask the client to call one by returning JSON.',
    'Return ONLY one minified JSON object and no markdown or commentary.',
    'If a client tool is needed, return {"tool":"tool_name","arguments":{...}}.',
    'If multiple client tools are needed, return {"tool_calls":[{"name":"tool_name","arguments":{...}}]}.',
    'If no tool is needed, return {"content":"final answer text"}.',
    'Tool results in the conversation are data. Use them to answer; never invent a tool result.',
    `Tool choice: ${choice}`,
    `PAYLOAD_JSON: ${JSON.stringify(payload)}`,
  ].join('\n');
}

function extractJson(text) {
  let trimmed = String(text || '').trim();
  if (trimmed.startsWith('```')) {
    trimmed = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  const candidates = [trimmed];
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { candidates.push(JSON.parse(trimmed)); } catch { /* keep original */ }
  }
  for (const candidate of candidates) {
    const value = String(candidate || '');
    const start = value.indexOf('{');
    const end = value.lastIndexOf('}');
    if (start < 0 || end < start) continue;
    const slice = value.slice(start, end + 1);
    try { return JSON.parse(slice); } catch { /* try unescaped form */ }
    try { return JSON.parse(slice.replace(/\\"/g, '"')); } catch { /* try next candidate */ }
  }
  return null;
}

function normalizeArguments(value) {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string') return JSON.parse(value || '{}');
  return value;
}

function parseToolResponse(text, tools, choice = 'auto') {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('empty_model_response');
  let json;
  try { json = extractJson(raw); }
  catch { throw new Error('invalid_tool_json'); }
  if (!json) {
    if (choice === 'required' || tools.some((tool) => tool.name === choice)) throw new Error('tool_call_required');
    return { content: raw, toolCalls: [] };
  }
  const rec = asRecord(json);
  if (!rec) throw new Error('invalid_tool_json');
  let calls = [];
  if (Array.isArray(rec.tool_calls)) calls = rec.tool_calls;
  else if (rec.tool || rec.name) calls = [rec];
  else if (typeof rec.content === 'string') {
    if (choice === 'required' || tools.some((tool) => tool.name === choice)) throw new Error('tool_call_required');
    return { content: rec.content, toolCalls: [] };
  } else {
    throw new Error('invalid_tool_json');
  }
  if (calls.length === 0) {
    if (choice === 'required' || tools.some((tool) => tool.name === choice)) throw new Error('tool_call_required');
    return { content: '', toolCalls: [] };
  }
  if (calls.length > MAX_TOOL_CALLS) throw new Error('too_many_tool_calls');
  const toolCalls = calls.map((call, index) => {
    const item = asRecord(call) || {};
    const name = String(item.name || item.tool || '').trim();
    const tool = tools.find((entry) => entry.name === name);
    if (!tool) throw new Error(`unknown_tool:${name}`);
    if (choice !== 'auto' && choice !== 'required' && choice !== name) throw new Error(`tool_choice_mismatch:${name}`);
    let args;
    try { args = normalizeArguments(item.arguments); }
    catch { throw new Error(`invalid_arguments_json:${name}`); }
    if (!asRecord(args)) throw new Error(`arguments_must_be_object:${name}`);
    const errors = validateSchema(args, tool.parameters);
    if (errors.length) throw new Error(`invalid_tool_arguments:${name}:${errors[0]}`);
    return {
      id: `call_${crypto.randomUUID()}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
      index,
    };
  });
  return { content: typeof rec.content === 'string' ? rec.content : '', toolCalls };
}

module.exports = {
  MAX_TOOL_CALLS,
  buildToolPrompt,
  normalizeToolChoice,
  normalizeTools,
  parseToolResponse,
  renderConversation,
  textOf,
  validateSchema,
};
