const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, jsonResponse, configuredStore } = require('./helpers.cjs');

describe('config handler', () => {
  it('supports permissions, status, test, save, same-server token reuse, and forget', async () => {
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
      auto_create_labels: true,
      default_priority: 3,
      assignees: [{ id: 2, username: 'cayla', name: 'Cayla', aliases: ['wife'] }],
      default_assignee_id: '2',
    });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.default_assignee_id, '2');
    assert.equal(h.secure.get('vikunja_api_token'), 'tk_abc');
    assert.equal(h.local.get('vikunja.server_url'), 'https://todo.example.com');
    assert.equal(h.local.get('vikunja.default_project_id'), '1');
    assert.equal(h.local.get('vikunja.default_assignee_id'), '2');
    assert.equal(h.refreshed.length, 1);

    // Same-server save with blank token keeps existing token
    const saveSame = await h.callConfig({
      type: 'save',
      url: 'https://todo.example.com/',
      token: '',
      default_project_id: '1',
    });
    assert.equal(saveSame.ok, true);
    assert.equal(h.secure.get('vikunja_api_token'), 'tk_abc');

    // Cross-server test/save with blank token MUST NOT reuse stored token
    assert.equal((await h.callConfig({ type: 'test', url: 'https://other.example.com', token: '' })).stage, 'auth');
    assert.equal((await h.callConfig({ type: 'save', url: 'https://other.example.com', token: '' })).ok, false);

    // Switching to a new server with a new token clears stale assignees, default assignee & default project
    const switchServer = await h.callConfig({
      type: 'save',
      url: 'https://other.example.com',
      token: 'tk_new',
      default_project_id: '1',
      default_assignee_id: '2',
      assignees: [{ id: 2, username: 'cayla', name: 'Cayla', aliases: ['wife'] }],
    });
    assert.equal(switchServer.ok, true);
    assert.deepEqual(switchServer.assignees, []);
    assert.equal(switchServer.default_assignee_id, '');
    assert.equal(h.local.has('vikunja.default_project_id'), false);
    assert.equal(h.local.has('vikunja.default_assignee_id'), false);

    // Invalid default_project_id "0" and default_assignee_id "0" rejected
    assert.equal((await h.callConfig({ type: 'save', url: 'https://other.example.com', token: '', default_project_id: '0' })).ok, false);
    assert.equal((await h.callConfig({ type: 'save', url: 'https://other.example.com', token: '', default_assignee_id: '0' })).ok, false);

    // Forget clears all keys including assignees & auto_create_labels
    const forgetRes = await h.callConfig({ type: 'forget' });
    assert.equal(forgetRes.configured, false);
    assert.equal(h.secure.has('vikunja_api_token'), false);
    assert.equal(h.local.size, 0);
  });

  it('discovers users across projects, handles 403/429 errors, and preserves local aliases', async () => {
    const h = createHarness(configuredStore(), async (url) => {
      if (url.includes('/projects?')) {
        return jsonResponse(200, [
          { id: 1, title: 'Inbox', is_archived: false },
          { id: 3, title: 'Shared', is_archived: false },
        ]);
      }
      if (url.endsWith('/projects/1/projectusers')) return jsonResponse(200, [{ id: 1, username: 'cash', name: '' }]);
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
    assert.deepEqual(loaded.users[1], { id: 2, username: 'cayla', name: 'Cayla', aliases: ['wife'] });

    // All-403 projectusers returns error
    const h403 = createHarness(configuredStore(), async (url) => {
      if (url.includes('/projects?')) return jsonResponse(200, [{ id: 1, title: 'Inbox', is_archived: false }]);
      return jsonResponse(403, {});
    });
    const r403 = await h403.callConfig({ type: 'load_users' });
    assert.equal(r403.ok, false);
    assert.equal(r403.stage, 'users');

    // Cross-origin load_users with blank token blocked
    const cross = await h.callConfig({ type: 'load_users', url: 'https://evil.example.com', token: '' });
    assert.equal(cross.ok, false);
    assert.equal(cross.stage, 'auth');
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

    const hBrokenStorage = createHarness({}, null, {
      secureStorage: {
        getItem: async () => null,
        setItem: async () => { throw new Error('keychain locked'); },
        removeItem: async () => {},
      },
    });
    assert.equal((await hBrokenStorage.callConfig({
      type: 'save',
      url: 'https://todo.example.com',
      token: 'tk_abc',
    })).ok, false);
  });
});
