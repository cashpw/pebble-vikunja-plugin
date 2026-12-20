const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const urlModPromise = import(pathToFileURL(path.join(__dirname, '../src/plugin/url.js')).href);

describe('normalizeServerUrl', () => {
  it('strips trailing slashes, /api, and /api/v1 while preserving subpaths', async () => {
    const { normalizeServerUrl } = await urlModPromise;
    assert.deepEqual(normalizeServerUrl('https://todo.example.com/', false), {
      ok: true,
      origin: 'https://todo.example.com',
      webRoot: 'https://todo.example.com',
      apiRoot: 'https://todo.example.com/api/v1',
      host: 'todo.example.com',
      isLocal: false,
    });
    assert.equal(normalizeServerUrl('https://todo.example.com/api/v1/', false).webRoot, 'https://todo.example.com');
    assert.equal(normalizeServerUrl('https://example.com/vikunja/api', false).webRoot, 'https://example.com/vikunja');
  });

  it('enforces HTTPS for public hosts and gates plain HTTP on allowLocalHttp + local host', async () => {
    const { normalizeServerUrl } = await urlModPromise;
    assert.equal(normalizeServerUrl('http://192.168.1.10:3456', false).ok, false);
    assert.equal(normalizeServerUrl('http://192.168.1.10:3456', true).ok, true);
    assert.equal(normalizeServerUrl('http://100.80.1.2:3456', true).ok, true);
    assert.equal(normalizeServerUrl('http://vikunja.local:3456', true).ok, true);
    assert.equal(normalizeServerUrl('http://[::1]:3456', true).ok, true);
    assert.equal(normalizeServerUrl('http://todo.example.com', true).ok, false);
  });

  it('rejects embedded credentials (@), octal leading-zero IPs, invalid ports, and traversal', async () => {
    const { normalizeServerUrl } = await urlModPromise;
    assert.equal(normalizeServerUrl('http://localhost@evil.example.com', true).ok, false);
    assert.equal(normalizeServerUrl('https://user:pass@todo.example.com', false).ok, false);
    assert.equal(normalizeServerUrl('http://010.0.0.1:3456', true).ok, false);
    assert.equal(normalizeServerUrl('http://0127.0.0.1:3456', true).ok, false);
    assert.equal(normalizeServerUrl('https://todo.example.com:99999', false).ok, false);
    assert.equal(normalizeServerUrl('https://todo.example.com:0', false).ok, false);
    assert.equal(normalizeServerUrl('https://todo.example.com/a/../b', false).ok, false);
    assert.equal(normalizeServerUrl('https://todo.example.com\\evil', false).ok, false);
  });
});
