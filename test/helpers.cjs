const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BUNDLE_PATH = path.join(__dirname, '../dist/index.js');

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createHarness(stored = {}, fetchImpl = null, extras = {}) {
  const source = fs.readFileSync(BUNDLE_PATH, 'utf8');
  const secure = new Map(Object.entries(stored.secure || {}));
  const local = new Map(Object.entries(stored.local || {}));
  const handlers = {};
  const refreshed = [];

  const context = {
    console: { log() {}, error() {} },
    localStorage: {
      getItem: (k) => (local.has(k) ? local.get(k) : null),
      setItem: (k, v) => local.set(k, String(v)),
      removeItem: (k) => local.delete(k),
    },
    fetch: fetchImpl || (async () => { throw new Error('unexpected fetch'); }),
    Pebble: {
      secureStorage: extras.secureStorage || {
        getItem: async (k) => (secure.has(k) ? secure.get(k) : null),
        setItem: async (k, v) => secure.set(k, String(v)),
        removeItem: async (k) => secure.delete(k),
      },
      permissions: extras.permissions,
      registerSourceHandler: (h) => { handlers.source = h; },
      registerActionHandler: (h) => { handlers.action = h; },
      registerConfigHandler: (h) => { handlers.config = h; },
      refreshSources: (sources) => { refreshed.push(plain(sources)); },
    },
  };

  vm.createContext(context);
  vm.runInContext(source, context);

  async function callSource(request) {
    let calls = 0;
    const out = {};
    const respond = {
      data: (v) => { calls += 1; out.data = plain(v); },
      error: (code, message) => { calls += 1; out.error = { code, message }; },
    };
    await handlers.source(request, respond);
    assert.equal(calls, 1, 'source handler must settle exactly once');
    return out;
  }

  async function callAction(request) {
    let calls = 0;
    const out = {};
    const respond = {
      ok: (v) => { calls += 1; out.ok = plain(v); },
      error: (code, message) => { calls += 1; out.error = { code, message }; },
    };
    await handlers.action(request, respond);
    assert.equal(calls, 1, 'action handler must settle exactly once');
    return out;
  }

  async function callConfig(message) {
    let calls = 0;
    let reply;
    await handlers.config(message, (v) => {
      calls += 1;
      reply = plain(v);
    });
    assert.equal(calls, 1, 'config handler must settle exactly once');
    return reply;
  }

  return { local, secure, refreshed, callSource, callAction, callConfig };
}

function jsonResponse(status, body, headers = {}) {
  return {
    status,
    headers,
    text: async () => (body === undefined || body === null ? '' : JSON.stringify(body)),
  };
}

function configuredStore(overrides = {}) {
  return {
    secure: { vikunja_api_token: 'tk_test_token', ...(overrides.secure || {}) },
    local: {
      'vikunja.server_url': 'https://todo.example.com',
      'vikunja.allow_local_http': 'false',
      ...(overrides.local || {}),
    },
  };
}

module.exports = { plain, createHarness, jsonResponse, configuredStore };
