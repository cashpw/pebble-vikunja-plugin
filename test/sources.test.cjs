const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, jsonResponse, configuredStore } = require('./helpers.cjs');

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
    assert.equal((await h.callSource({ category: 'notes', item: 'list' })).error.code, 'INVALID_REQUEST');
    assert.equal((await h.callSource({ category: 'reminders', item: 'list' })).error.code, 'AUTH_REQUIRED');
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
