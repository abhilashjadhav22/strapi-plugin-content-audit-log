'use strict';

// Keys removed from every object at any depth, matched case-insensitively.
const SENSITIVE_KEYS = new Set([
  'password',
  'resetpasswordtoken',
  'confirmationtoken',
  'token',
  'accesskey',
]);

const MAX_DEPTH = 20;
const NO_KEYS = new Set();

const isSensitiveKey = (key) => SENSITIVE_KEYS.has(String(key).toLowerCase());

const strip = (value, privateKeys, depth) => {
  if (depth > MAX_DEPTH) return undefined;

  if (Array.isArray(value)) {
    return value.map((item) => strip(item, NO_KEYS, depth + 1));
  }

  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (isSensitiveKey(key) || privateKeys.has(key)) continue;
      out[key] = strip(child, NO_KEYS, depth + 1);
    }
    return out;
  }

  return value;
};

/**
 * Returns a copy of `value` without sensitive keys. Attributes marked
 * `private: true` on the model's top level are removed as well.
 * Nested component fields marked private are not detected (see README).
 */
const sanitize = (value, modelDef) => {
  const privateKeys = new Set(
    Object.entries(modelDef?.attributes || {})
      .filter(([, attr]) => attr?.private === true)
      .map(([key]) => key)
  );
  return strip(value, privateKeys, 0);
};

/**
 * Returns the payload unchanged when its JSON size is within `maxKB`.
 * Otherwise returns a marker with the original size and a preview.
 */
const truncatePayload = (payload, maxKB) => {
  const json = JSON.stringify(payload) ?? 'null';
  const maxBytes = maxKB * 1024;
  const originalBytes = Buffer.byteLength(json, 'utf8');

  if (originalBytes <= maxBytes) return payload;

  return {
    truncated: true,
    originalBytes,
    maxBytes,
    preview: Buffer.from(json, 'utf8').subarray(0, maxBytes).toString('utf8'),
  };
};

module.exports = { sanitize, truncatePayload, isSensitiveKey };
