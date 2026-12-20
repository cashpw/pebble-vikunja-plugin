const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/plugin/index.js'), 'utf8');

// Normalize objects returned from the node:vm realm so assert/strict deepEqual compares values cleanly.
function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createHarness(stored = {}, fetchImpl = null, extras = {}) {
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
  vm.runInContext(SOURCE, context);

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

  return { context, local, secure, refreshed, callSource, callAction, callConfig };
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

describe('normalizeServerUrl', () => {
  const { context } = createHarness();
  const normalize = (url, allowLocal = false) => plain(context.normalizeServerUrl(url, allowLocal));

  it('strips trailing slashes, /api, and /api/v1 while preserving subpaths', () => {
    assert.deepEqual(normalize('https://todo.example.com/'), {
      ok: true,
      origin: 'https://todo.example.com',
      webRoot: 'https://todo.example.com',
      apiRoot: 'https://todo.example.com/api/v1',
      host: 'todo.example.com',
      isLocal: false,
    });
    assert.equal(normalize('https://todo.example.com/api/v1/').webRoot, 'https://todo.example.com');
    assert.equal(normalize('https://example.com/vikunja/api').webRoot, 'https://example.com/vikunja');
  });

  it('enforces HTTPS for public hosts and gates plain HTTP on allowLocalHttp + local host', () => {
    assert.equal(normalize('http://192.168.1.10:3456', false).ok, false);
    assert.equal(normalize('http://192.168.1.10:3456', true).ok, true);
    assert.equal(normalize('http://100.80.1.2:3456', true).ok, true);
    assert.equal(normalize('http://vikunja.local:3456', true).ok, true);
    assert.equal(normalize('http://[::1]:3456', true).ok, true);
    assert.equal(normalize('http://todo.example.com', true).ok, false);
  });

  it('rejects embedded credentials (@), octal leading-zero IPs, invalid ports, and traversal', () => {
    assert.equal(normalize('http://localhost@evil.example.com', true).ok, false);
    assert.equal(normalize('https://user:pass@todo.example.com', false).ok, false);
    assert.equal(normalize('http://010.0.0.1:3456', true).ok, false);
    assert.equal(normalize('http://0127.0.0.1:3456', true).ok, false);
    assert.equal(normalize('https://todo.example.com:99999', false).ok, false);
    assert.equal(normalize('https://todo.example.com:0', false).ok, false);
    assert.equal(normalize('https://todo.example.com/a/../b', false).ok, false);
    assert.equal(normalize('https://todo.example.com\\evil', false).ok, false);
  });
});

describe('reminders sources', () => {
  it('reports configured=false when unconfigured and configured=true when saved', async () => {
    const empty = createHarness();
    const r1 = await empty.callSource({ category: 'reminders', item: 'configured' });
    assert.equal(r1.data.instances[0].properties.configured.boolean.value, false);

    const ready = createHarness(configuredStore());
    const r2 = await ready.callSource({ category: 'reminders', item: 'configured' });
    assert.equal(r2.data.instances[0].properties.configured.boolean.value, true);
  });

  it('rejects unsupported sources and unconfigured list requests', async () => {
    const h = createHarness();
    const bad = await h.callSource({ category: 'notes', item: 'list' });
    assert.equal(bad.error.code, 'INVALID_REQUEST');

    const unauth = await h.callSource({ category: 'reminders', item: 'list' });
    assert.equal(unauth.error.code, 'AUTH_REQUIRED');
  });

  it('paginates projects via Headers.get(), filters archived items, and handles malformed JSON', async () => {
    const calls = [];
    const h = createHarness(configuredStore(), async (url, opts) => {
      calls.push({ url, auth: opts.headers.Authorization });
      const headers = new Headers({ 'x-pagination-total-pages': '2' });
      if (url.includes('page=1')) {
        return jsonResponse(200, [
          { id: 1, title: 'Inbox', is_archived: false },
          { id: 2, title: 'Archived', is_archived: true },
        ], headers);
      }
      return jsonResponse(200, [{ id: 3, title: 'Personal', is_archived: false }], headers);
    });

    const res = await h.callSource({ category: 'reminders', item: 'list' });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].auth, 'Bearer tk_test_token');
    assert.deepEqual(res.data.instances.map((i) => i.instanceId), ['1', '3']);
    assert.equal(res.data.instances[1].properties.url.longText.text, 'https://todo.example.com/projects/3');

    const malformed = createHarness(configuredStore(), async () => jsonResponse(200, { not: 'an array' }));
    const err = await malformed.callSource({ category: 'reminders', item: 'list' });
    assert.equal(err.error.code, 'PLUGIN_UNAVAILABLE');
    assert.match(err.error.message, /malformed project list/);
  });
});

describe('create_reminder action', () => {
  it('validates action name, auth state, title, instanceId, due_iso, and notify_before_ms', async () => {
    const unconfigured = createHarness();
    assert.equal((await unconfigured.callAction({ action: 'unknown', args: {} })).error.code, 'INVALID_REQUEST');
    assert.equal((await unconfigured.callAction({ action: 'create_reminder', args: { title: 'Hi' } })).error.code, 'AUTH_REQUIRED');

    const h = createHarness(configuredStore({ local: { 'vikunja.default_project_id': '1' } }));
    assert.equal((await h.callAction({ action: 'create_reminder', args: { title: '   ' } })).error.code, 'INVALID_ARGS');
    assert.equal((await h.callAction({ action: 'create_reminder', args: { title: 'Ok', instanceId: 'Inbox' } })).error.code, 'INVALID_ARGS');
    assert.equal((await h.callAction({ action: 'create_reminder', args: { title: 'Ok', instanceId: '0' } })).error.code, 'INVALID_ARGS');
    assert.equal((await h.callAction({ action: 'create_reminder', args: { title: 'Ok', due_iso: '2026-12-25T09:00:00' } })).error.code, 'INVALID_ARGS');
    assert.equal((await h.callAction({ action: 'create_reminder', args: { title: 'Ok', due_iso: '2026-02-29T09:00:00Z' } })).error.code, 'INVALID_ARGS');
    assert.equal((await h.callAction({ action: 'create_reminder', args: { title: 'Ok', notify_before_ms: -1 } })).error.code, 'INVALID_ARGS');
    assert.equal((await h.callAction({ action: 'create_reminder', args: { title: 'Ok', notify_before_ms: 1.5 } })).error.code, 'INVALID_ARGS');
  });

  it('creates a task via PUT with relative reminder, priority, and explicit instanceId', async () => {
    let sent = null;
    const h = createHarness(
      configuredStore({ local: { 'vikunja.default_project_id': '5', 'vikunja.default_priority': '2' } }),
      async (url, opts) => {
        sent = { url, method: opts.method, auth: opts.headers.Authorization, body: JSON.parse(opts.body) };
        return jsonResponse(201, { id: 42, title: 'Pay rent' });
      }
    );

    const res = await h.callAction({
      action: 'create_reminder',
      args: {
        title: 'Pay rent',
        instanceId: '9',
        due_iso: '2026-12-25T09:00:00-08:00',
        timezone: 'America/Los_Angeles',
        notify_before_ms: 900000,
      },
    });

    assert.equal(sent.method, 'PUT');
    assert.equal(sent.url, 'https://todo.example.com/api/v1/projects/9/tasks');
    assert.equal(sent.auth, 'Bearer tk_test_token');
    assert.deepEqual(sent.body, {
      title: 'Pay rent',
      due_date: '2026-12-25T17:00:00.000Z',
      reminders: [{
        reminder: '0001-01-01T00:00:00Z',
        relative_period: -900,
        relative_to: 'due_date',
      }],
      priority: 2,
    });
    assert.equal(res.ok.text, 'Created "Pay rent" in Vikunja.');
    assert.equal(res.ok.url, 'https://todo.example.com/tasks/42');
  });

  it('respects auto_remind=false unless notify_before_ms is explicitly supplied', async () => {
    const bodies = [];
    const h = createHarness(
      configuredStore({ local: { 'vikunja.default_project_id': '1', 'vikunja.auto_remind': 'false' } }),
      async (_url, opts) => {
        bodies.push(JSON.parse(opts.body));
        return jsonResponse(201, { id: bodies.length });
      }
    );

    await h.callAction({ action: 'create_reminder', args: { title: 'No remind', due_iso: '2026-12-25T12:00:00Z' } });
    await h.callAction({ action: 'create_reminder', args: { title: 'Explicit 0', due_iso: '2026-12-25T12:00:00Z', notify_before_ms: 0 } });

    assert.equal(bodies[0].reminders, undefined);
    assert.deepEqual(bodies[1].reminders, [{
      reminder: '0001-01-01T00:00:00Z',
      relative_period: 0,
      relative_to: 'due_date',
    }]);
  });

  it('resolves Inbox, falls back to lowest project ID, and errors when no active projects exist', async () => {
    const inboxCalls = [];
    const hInbox = createHarness(configuredStore(), async (url, opts) => {
      inboxCalls.push({ url, method: opts.method });
      if (opts.method === 'GET') {
        return jsonResponse(200, [{ id: 4, title: 'Work' }, { id: 7, title: 'Inbox' }]);
      }
      return jsonResponse(201, { id: 99 });
    });
    await hInbox.callAction({ action: 'create_reminder', args: { title: 'Milk' } });
    assert.equal(inboxCalls[1].url, 'https://todo.example.com/api/v1/projects/7/tasks');

    const lowestCalls = [];
    const hLowest = createHarness(configuredStore(), async (url, opts) => {
      lowestCalls.push({ url, method: opts.method });
      if (opts.method === 'GET') {
        return jsonResponse(200, [{ id: 12, title: 'Work' }, { id: 3, title: 'Personal' }]);
      }
      return jsonResponse(201, { id: 100 });
    });
    await hLowest.callAction({ action: 'create_reminder', args: { title: 'Walk dog' } });
    assert.equal(lowestCalls[1].url, 'https://todo.example.com/api/v1/projects/3/tasks');

    const hEmpty = createHarness(configuredStore(), async () => jsonResponse(200, []));
    const emptyErr = await hEmpty.callAction({ action: 'create_reminder', args: { title: 'Orphan' } });
    assert.equal(emptyErr.error.code, 'PLUGIN_UNAVAILABLE');
  });

  it('maps HTTP 401, 403, 429, 500, missing task ID, and NotAllowedError cleanly', async () => {
    const base = configuredStore({ local: { 'vikunja.default_project_id': '1' } });
    for (const [status, code] of [[401, 'AUTH_REQUIRED'], [403, 'AUTH_REQUIRED'], [429, 'RATE_LIMITED'], [500, 'PLUGIN_UNAVAILABLE']]) {
      const h = createHarness(base, async () => jsonResponse(status, { message: 'boom' }));
      const res = await h.callAction({ action: 'create_reminder', args: { title: 'Test' } });
      assert.equal(res.error.code, code);
    }

    const noId = createHarness(base, async () => jsonResponse(201, { title: 'No ID' }));
    assert.equal((await noId.callAction({ action: 'create_reminder', args: { title: 'Test' } })).error.code, 'PLUGIN_UNAVAILABLE');

    const blocked = createHarness(base, async () => {
      throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' });
    });
    const blockedRes = await blocked.callAction({ action: 'create_reminder', args: { title: 'Test' } });
    assert.equal(blockedRes.error.code, 'PLUGIN_UNAVAILABLE');
    assert.match(blockedRes.error.message, /Enable Internet permission/);
  });
});

describe('config handler', () => {
  it('supports permissions, status, test, save, same-origin token reuse, and forget', async () => {
    const h = createHarness({}, async (url) => {
      if (url.endsWith('/api/v1/info')) return jsonResponse(200, { version: 'v2.8.0' });
      if (url.includes('/api/v1/projects')) return jsonResponse(200, [{ id: 1, title: 'Inbox', is_archived: false }]);
      return jsonResponse(404, {});
    }, {
      permissions: { query: async (name) => (name === 'Internet' ? 'denied' : 'granted') },
    });

    const permRes = await h.callConfig({ type: 'permissions', allow_local_http: false });
    assert.equal(permRes.blocked.permission, 'Internet');

    const initialStatus = await h.callConfig({ type: 'status' });
    assert.equal(initialStatus.configured, false);
    assert.equal(initialStatus.has_token, false);

    const testRes = await h.callConfig({ type: 'test', url: 'https://todo.example.com/', token: 'tk_abc' });
    assert.equal(testRes.ok, true);
    assert.equal(testRes.version, 'v2.8.0');
    assert.deepEqual(testRes.projects, [{ id: '1', title: 'Inbox' }]);

    const saveRes = await h.callConfig({
      type: 'save',
      url: 'https://todo.example.com/api/v1',
      token: 'tk_abc',
      default_project_id: '1',
      auto_remind: true,
      default_priority: 3,
    });
    assert.equal(saveRes.ok, true);
    assert.equal(h.secure.get('vikunja_api_token'), 'tk_abc');
    assert.equal(h.local.get('vikunja.server_url'), 'https://todo.example.com');
    assert.equal(h.refreshed.length, 1);

    // Same-origin save with blank token keeps existing token
    const saveSameOrigin = await h.callConfig({
      type: 'save',
      url: 'https://todo.example.com/',
      token: '',
      default_project_id: '1',
    });
    assert.equal(saveSameOrigin.ok, true);
    assert.equal(h.secure.get('vikunja_api_token'), 'tk_abc');

    // Cross-origin test/save with blank token MUST NOT reuse stored token
    const crossOriginTest = await h.callConfig({ type: 'test', url: 'https://other.example.com', token: '' });
    assert.equal(crossOriginTest.ok, false);
    assert.equal(crossOriginTest.stage, 'auth');

    const crossOriginSave = await h.callConfig({ type: 'save', url: 'https://other.example.com', token: '' });
    assert.equal(crossOriginSave.ok, false);

    // Invalid default_project_id "0" rejected
    const badProj = await h.callConfig({ type: 'save', url: 'https://todo.example.com', token: '', default_project_id: '0' });
    assert.equal(badProj.ok, false);

    const forgetRes = await h.callConfig({ type: 'forget' });
    assert.equal(forgetRes.configured, false);
    assert.equal(h.secure.has('vikunja_api_token'), false);
    assert.equal(h.local.has('vikunja.server_url'), false);
  });

  it('reports each test failure stage and settles cleanly on secureStorage failure', async () => {
    const hFail = createHarness({}, async (url) => {
      if (url.endsWith('/info')) return jsonResponse(503, {});
      return jsonResponse(401, {});
    });
    assert.equal((await hFail.callConfig({ type: 'test', url: 'not-a-url', token: 'tk' })).stage, 'url');
    assert.equal((await hFail.callConfig({ type: 'test', url: 'https://todo.example.com', token: '' })).stage, 'auth');
    assert.equal((await hFail.callConfig({ type: 'test', url: 'https://todo.example.com', token: 'tk' })).stage, 'info');
    assert.equal((await hFail.callConfig({ type: 'unknown' })).ok, false);

    const hProj403 = createHarness({}, async (url) => {
      if (url.endsWith('/info')) return jsonResponse(200, { version: 'v2.8.0' });
      return jsonResponse(403, {});
    });
    const r403 = await hProj403.callConfig({ type: 'test', url: 'https://todo.example.com', token: 'tk' });
    assert.equal(r403.ok, false);
    assert.equal(r403.stage, 'projects');

    const hBrokenStorage = createHarness({}, null, {
      secureStorage: {
        getItem: async () => null,
        setItem: async () => { throw new Error('keychain locked'); },
        removeItem: async () => {},
      },
    });
    const saveErr = await hBrokenStorage.callConfig({
      type: 'save',
      url: 'https://todo.example.com',
      token: 'tk_abc',
    });
    assert.equal(saveErr.ok, false);
  });

  it('discovers users across projects and preserves local aliases on load_users and save', async () => {
    const h = createHarness(configuredStore(), async (url) => {
      if (url.includes('/projects?')) {
        return jsonResponse(200, [
          { id: 1, title: 'Inbox', is_archived: false },
          { id: 3, title: 'Shared', is_archived: false },
        ]);
      }
      if (url.endsWith('/projects/1/projectusers')) {
        return jsonResponse(200, [{ id: 1, username: 'cash', name: '' }]);
      }
      if (url.endsWith('/projects/3/projectusers')) {
        return jsonResponse(200, [
          { id: 1, username: 'cash', name: '' },
          { id: 2, username: 'cayla', name: 'Cayla' },
        ]);
      }
      return jsonResponse(404, {});
    });

    const loaded = await h.callConfig({
      type: 'load_users',
      existing_assignees: [{ id: 2, username: 'cayla', name: '', aliases: ['wife'] }],
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.users.length, 2);
    assert.deepEqual(loaded.users[1], { id: 2, username: 'cayla', name: 'Cayla', aliases: ['wife'] });

    const saved = await h.callConfig({
      type: 'save',
      url: 'https://todo.example.com',
      token: '',
      auto_create_labels: true,
      assignees: loaded.users,
    });
    assert.equal(saved.ok, true);
    const status = await h.callConfig({ type: 'status' });
    assert.equal(status.auto_create_labels, true);
    assert.equal(status.assignees.length, 2);
    assert.deepEqual(status.assignees[1].aliases, ['wife']);
  });
});

describe('create_vikunja_task action', () => {
  it('composes project_name, recurrence, priority, description, labels, and assignees in one call', async () => {
    const calls = [];
    const h = createHarness(
      configuredStore({
        local: {
          'vikunja.assignees': JSON.stringify([{ id: 2, username: 'cayla', name: '', aliases: ['wife'] }]),
        },
      }),
      async (url, opts) => {
        const body = opts.body ? JSON.parse(opts.body) : null;
        calls.push({ method: opts.method, url, body });
        if (url.includes('/projects?')) {
          return jsonResponse(200, [
            { id: 1, title: 'Inbox', is_archived: false },
            { id: 4, title: 'Cleaning & Maintenance', is_archived: false },
          ]);
        }
        if (opts.method === 'PUT' && url.endsWith('/projects/4/tasks')) {
          return jsonResponse(201, { id: 77, title: body.title });
        }
        if (url.includes('/labels?')) {
          return jsonResponse(200, [{ id: 10, title: 'housework' }]);
        }
        if (opts.method === 'PUT' && url.endsWith('/tasks/77/labels')) {
          return jsonResponse(201, { label_id: 10 });
        }
        if (url.endsWith('/projects/4/projectusers')) {
          return jsonResponse(200, [{ id: 2, username: 'cayla', name: '' }]);
        }
        if (opts.method === 'PUT' && url.endsWith('/tasks/77/assignees')) {
          return jsonResponse(201, { user_id: 2 });
        }
        return jsonResponse(404, {});
      }
    );

    const res = await h.callAction({
      action: 'create_vikunja_task',
      args: {
        title: 'Water the lawn',
        description: 'Front and back yard',
        project_name: 'Cleaning & Maintenance',
        due_iso: '2026-12-20T10:00:00-08:00',
        priority: 3,
        repeat_every_days: 3,
        repeat_from: 'due_date',
        labels: ['Housework'],
        assignees: ['wife'],
      },
    });

    assert.equal(res.ok.text, 'Created "Water the lawn" in Vikunja.');
    assert.equal(res.ok.url, 'https://todo.example.com/tasks/77');

    const createCall = calls.find((c) => c.method === 'PUT' && c.url.endsWith('/projects/4/tasks'));
    assert.deepEqual(createCall.body, {
      title: 'Water the lawn',
      description: 'Front and back yard',
      due_date: '2026-12-20T18:00:00.000Z',
      reminders: [{
        reminder: '0001-01-01T00:00:00Z',
        relative_period: 0,
        relative_to: 'due_date',
      }],
      priority: 3,
      repeat_after: 259200,
      repeat_mode: 0,
    });
    assert.ok(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/tasks/77/labels') && c.body.label_id === 10));
    assert.ok(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/tasks/77/assignees') && c.body.user_id === 2));
  });

  it('supports repeat_monthly, repeat_from=completion, and rejects conflicting repeat options', async () => {
    const payloads = [];
    const h = createHarness(
      configuredStore({ local: { 'vikunja.default_project_id': '1' } }),
      async (_url, opts) => {
        payloads.push(JSON.parse(opts.body));
        return jsonResponse(201, { id: payloads.length });
      }
    );

    const conflict = await h.callAction({
      action: 'create_vikunja_task',
      args: { title: 'Bad', repeat_every_days: 7, repeat_monthly: true },
    });
    assert.equal(conflict.error.code, 'INVALID_ARGS');

    await h.callAction({
      action: 'create_vikunja_task',
      args: { title: 'Pay rent', repeat_monthly: true },
    });
    assert.equal(payloads[0].repeat_mode, 1);
    assert.equal(payloads[0].repeat_after, undefined);

    await h.callAction({
      action: 'create_vikunja_task',
      args: { title: 'Change filter', repeat_every_days: 30, repeat_from: 'completion' },
    });
    assert.equal(payloads[1].repeat_after, 30 * 86400);
    assert.equal(payloads[1].repeat_mode, 2);
  });

  it('fails pre-create on unknown project_name, and returns ok with warning on post-create label/assignee failure', async () => {
    const hUnknownProj = createHarness(configuredStore(), async () =>
      jsonResponse(200, [{ id: 1, title: 'Inbox', is_archived: false }, { id: 6, title: 'Pets', is_archived: false }])
    );
    const err = await hUnknownProj.callAction({
      action: 'create_vikunja_task',
      args: { title: 'Buy food', project_name: 'Nonexistent' },
    });
    assert.equal(err.error.code, 'INVALID_ARGS');
    assert.match(err.error.message, /Available projects: Inbox, Pets/);

    const hPartial = createHarness(
      configuredStore({ local: { 'vikunja.default_project_id': '1' } }),
      async (url, opts) => {
        if (opts.method === 'PUT' && url.endsWith('/projects/1/tasks')) {
          return jsonResponse(201, { id: 88, title: 'Mow lawn' });
        }
        if (url.includes('/labels')) return jsonResponse(403, {});
        if (url.includes('/projectusers')) return jsonResponse(200, []);
        return jsonResponse(404, {});
      }
    );
    const partialRes = await hPartial.callAction({
      action: 'create_vikunja_task',
      args: { title: 'Mow lawn', labels: ['chores'], assignees: ['Nobody'] },
    });
    assert.equal(partialRes.ok.url, 'https://todo.example.com/tasks/88');
    assert.match(partialRes.ok.text, /Created "Mow lawn" in Vikunja\./);
    assert.match(partialRes.ok.text, /labels skipped/);
    assert.match(partialRes.ok.text, /unknown assignee "Nobody"/);
  });
});
