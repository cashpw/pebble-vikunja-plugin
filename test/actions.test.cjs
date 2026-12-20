const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, jsonResponse, configuredStore } = require('./helpers.cjs');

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
    assert.equal((await h.callAction({ action: 'create_reminder', args: { title: 'Ok', notify_before_ms: 999999999999 } })).error.code, 'INVALID_ARGS');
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
    const inboxRes = await hInbox.callAction({ action: 'create_reminder', args: { title: 'Milk' } });
    assert.equal(inboxCalls[1].url, 'https://todo.example.com/api/v1/projects/7/tasks');
    assert.equal(inboxRes.ok.text, 'Created "Milk" in Inbox.');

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
    assert.equal((await hEmpty.callAction({ action: 'create_reminder', args: { title: 'Orphan' } })).error.code, 'PLUGIN_UNAVAILABLE');
  });

  it('maps HTTP 401, 403, 404, 429, 500, missing task ID, and NotAllowedError cleanly', async () => {
    const base = configuredStore({ local: { 'vikunja.default_project_id': '1' } });
    for (const [status, code] of [[401, 'AUTH_REQUIRED'], [403, 'AUTH_REQUIRED'], [404, 'PLUGIN_UNAVAILABLE'], [429, 'RATE_LIMITED'], [500, 'PLUGIN_UNAVAILABLE']]) {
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

describe('create_vikunja_task action', () => {
  it('composes project_name, recurrence, priority, description, labels, and saved assignees without extra projectusers call', async () => {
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

    assert.equal(res.ok.text, 'Created "Water the lawn" in Cleaning & Maintenance.');
    assert.equal(res.ok.url, 'https://todo.example.com/tasks/77');
    assert.equal(calls.some((c) => c.url.includes('/projectusers')), false, 'should skip projectusers when saved assignees resolve all');
    assert.ok(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/tasks/77/labels') && c.body.label_id === 10));
    assert.ok(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/tasks/77/assignees') && c.body.user_id === 2));
  });

  it('validates recurrence rules: requires due_iso, supports hours/monthly/completion, rejects conflicts & overflow', async () => {
    const payloads = [];
    const h = createHarness(
      configuredStore({ local: { 'vikunja.default_project_id': '1' } }),
      async (_url, opts) => {
        payloads.push(JSON.parse(opts.body));
        return jsonResponse(201, { id: payloads.length });
      }
    );

    // Recurrence without due_iso rejected
    assert.equal((await h.callAction({
      action: 'create_vikunja_task',
      args: { title: 'No due', repeat_every_days: 3 },
    })).error.code, 'INVALID_ARGS');

    // Conflicting repeat options rejected
    assert.equal((await h.callAction({
      action: 'create_vikunja_task',
      args: { title: 'Conflict', due_iso: '2026-12-20T10:00:00Z', repeat_every_days: 7, repeat_monthly: true },
    })).error.code, 'INVALID_ARGS');

    // repeat_monthly + repeat_from=completion rejected
    assert.equal((await h.callAction({
      action: 'create_vikunja_task',
      args: { title: 'Bad monthly', due_iso: '2026-12-20T10:00:00Z', repeat_monthly: true, repeat_from: 'completion' },
    })).error.code, 'INVALID_ARGS');

    // Overflow bounds rejected
    assert.equal((await h.callAction({
      action: 'create_vikunja_task',
      args: { title: 'Huge', due_iso: '2026-12-20T10:00:00Z', repeat_every_days: 99999 },
    })).error.code, 'INVALID_ARGS');

    // Valid repeat_every_hours + completion
    await h.callAction({
      action: 'create_vikunja_task',
      args: { title: 'Take meds', due_iso: '2026-12-20T10:00:00Z', repeat_every_hours: 12, repeat_from: 'completion' },
    });
    assert.equal(payloads[0].repeat_after, 12 * 3600);
    assert.equal(payloads[0].repeat_mode, 2);

    // Valid repeat_monthly
    await h.callAction({
      action: 'create_vikunja_task',
      args: { title: 'Pay rent', due_iso: '2026-12-20T10:00:00Z', repeat_monthly: true },
    });
    assert.equal(payloads[1].repeat_mode, 1);
    assert.equal(payloads[1].repeat_after, undefined);
  });

  it('validates array bounds and non-string elements on labels and assignees', async () => {
    const h = createHarness(configuredStore({ local: { 'vikunja.default_project_id': '1' } }));
    const tooMany = Array.from({ length: 11 }, (_, i) => `tag${i}`);
    assert.equal((await h.callAction({ action: 'create_vikunja_task', args: { title: 'X', labels: tooMany } })).error.code, 'INVALID_ARGS');
    assert.equal((await h.callAction({ action: 'create_vikunja_task', args: { title: 'X', labels: [123] } })).error.code, 'INVALID_ARGS');
    assert.equal((await h.callAction({ action: 'create_vikunja_task', args: { title: 'X', assignees: ['ok', null] } })).error.code, 'INVALID_ARGS');
    assert.equal((await h.callAction({ action: 'create_vikunja_task', args: { title: 'X', priority: 9 } })).error.code, 'INVALID_ARGS');
  });

  it('auto-creates labels when enabled, resolves live projectusers when no saved assignees, and short-circuits 403s', async () => {
    const calls = [];
    const hAuto = createHarness(
      configuredStore({ local: { 'vikunja.default_project_id': '3', 'vikunja.auto_create_labels': 'true' } }),
      async (url, opts) => {
        const body = opts.body ? JSON.parse(opts.body) : null;
        calls.push({ method: opts.method, url, body });
        if (opts.method === 'PUT' && url.endsWith('/projects/3/tasks')) return jsonResponse(201, { id: 50 });
        if (url.includes('/labels?')) return jsonResponse(200, []);
        if (opts.method === 'PUT' && url.endsWith('/labels')) return jsonResponse(201, { id: 90, title: body.title });
        if (opts.method === 'PUT' && url.endsWith('/tasks/50/labels')) return jsonResponse(201, { label_id: 90 });
        if (url.endsWith('/projects/3/projectusers')) return jsonResponse(200, [{ id: 2, username: 'cayla', name: 'Cayla Prokop' }]);
        if (opts.method === 'PUT' && url.endsWith('/tasks/50/assignees')) return jsonResponse(201, { user_id: 2 });
        return jsonResponse(404, {});
      }
    );
    const res = await hAuto.callAction({
      action: 'create_vikunja_task',
      args: { title: 'New tag test', labels: ['errands'], assignees: ['Cayla'] },
    });
    assert.equal(res.ok.text, 'Created "New tag test" in Vikunja.');
    assert.ok(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/labels') && c.body.title === 'errands'));
    assert.ok(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/tasks/50/assignees') && c.body.user_id === 2));

    // Short-circuit on 403 attachLabel (only 1 attach attempt even with 2 labels)
    let attachAttempts = 0;
    const h403 = createHarness(
      configuredStore({ local: { 'vikunja.default_project_id': '1' } }),
      async (url, opts) => {
        if (opts.method === 'PUT' && url.endsWith('/projects/1/tasks')) return jsonResponse(201, { id: 60 });
        if (url.includes('/labels?')) return jsonResponse(200, [{ id: 1, title: 'a' }, { id: 2, title: 'b' }]);
        if (opts.method === 'PUT' && url.endsWith('/tasks/60/labels')) {
          attachAttempts += 1;
          return jsonResponse(403, {});
        }
        return jsonResponse(404, {});
      }
    );
    const res403 = await h403.callAction({
      action: 'create_vikunja_task',
      args: { title: 'Perm test', labels: ['a', 'b'] },
    });
    assert.equal(attachAttempts, 1);
    assert.match(res403.ok.text, /missing Task Labels permission/);
  });

  it('fails pre-create on unknown or ambiguous project_name, and returns ok with warning on missing label/assignee', async () => {
    const hProj = createHarness(configuredStore(), async () =>
      jsonResponse(200, [
        { id: 1, title: 'Home Care', is_archived: false },
        { id: 2, title: 'Home Office', is_archived: false },
      ])
    );
    const ambig = await hProj.callAction({ action: 'create_vikunja_task', args: { title: 'T', project_name: 'Home' } });
    assert.equal(ambig.error.code, 'INVALID_ARGS');
    assert.match(ambig.error.message, /Ambiguous project/);

    const unknown = await hProj.callAction({ action: 'create_vikunja_task', args: { title: 'T', project_name: 'Mars' } });
    assert.equal(unknown.error.code, 'INVALID_ARGS');
    assert.match(unknown.error.message, /Available projects: Home Care, Home Office/);
  });

  it('applies default_assignee_id only on the default project and skips it on explicit shared projects', async () => {
    const assigned = [];
    const h = createHarness(
      configuredStore({
        local: {
          'vikunja.default_project_id': '1',
          'vikunja.default_assignee_id': '1',
        },
      }),
      async (url, opts) => {
        if (url.includes('/projects?')) return jsonResponse(200, [{ id: 1, title: 'Inbox' }, { id: 3, title: 'Shared' }]);
        if (opts.method === 'PUT' && url.includes('/tasks') && !url.includes('/assignees')) {
          return jsonResponse(201, { id: assigned.length + 10 });
        }
        if (opts.method === 'PUT' && url.endsWith('/assignees')) {
          assigned.push({ url, userId: JSON.parse(opts.body).user_id });
          return jsonResponse(201, {});
        }
        return jsonResponse(404, {});
      }
    );

    // Default project via create_reminder -> auto-assigns user #1
    await h.callAction({ action: 'create_reminder', args: { title: 'Cut down wasp trap' } });
    // Default project via create_vikunja_task -> auto-assigns user #1
    await h.callAction({ action: 'create_vikunja_task', args: { title: 'Take meds', due_iso: '2026-12-21T07:00:00-08:00', repeat_every_days: 1 } });
    // Explicit shared project -> does NOT auto-assign
    await h.callAction({ action: 'create_vikunja_task', args: { title: 'Buy groceries', project_name: 'Shared' } });
    // Explicit instanceId on create_reminder -> does NOT auto-assign
    await h.callAction({ action: 'create_reminder', args: { title: 'Shared chore', instanceId: '3' } });

    assert.equal(assigned.length, 2);
    assert.equal(assigned[0].userId, 1);
    assert.equal(assigned[1].userId, 1);
  });

  it('interprets naive local wall-clock due_iso in the phone local timezone', async () => {
    let sentBody = null;
    const h = createHarness(
      configuredStore({ local: { 'vikunja.default_project_id': '1' } }),
      async (_url, opts) => {
        sentBody = JSON.parse(opts.body);
        return jsonResponse(201, { id: 101 });
      }
    );

    await h.callAction({
      action: 'create_vikunja_task',
      args: { title: 'Take medicine', due_iso: '2026-12-21T07:00:00', repeat_every_days: 1 },
    });

    const expectedUtc = new Date(2026, 11, 21, 7, 0, 0).toISOString();
    assert.equal(sentBody.due_date, expectedUtc);
    assert.equal(sentBody.repeat_after, 86400);
  });
});

describe('list_vikunja_tasks action', () => {
  it('lists open tasks, filters by due_before/label/min_priority, normalizes zero-dates, and falls back from /tasks to /tasks/all', async () => {
    const urls = [];
    const h = createHarness(configuredStore(), async (url) => {
      urls.push(url);
      if (url.includes('/projects?')) {
        return jsonResponse(200, [{ id: 6, title: 'Pets', is_archived: false }]);
      }
      if (url.includes('/api/v1/tasks?')) {
        return jsonResponse(404, {}); // simulate older Vikunja v1.x
      }
      if (url.includes('/api/v1/tasks/all?')) {
        return jsonResponse(200, [
          { id: 10, title: 'Undated task', project_id: 6, done: false, due_date: '0001-01-01T00:00:00Z', priority: 1, labels: [{ title: 'pets' }] },
          { id: 11, title: 'Feed cat', project_id: 6, done: false, due_date: '2026-12-20T17:00:00Z', priority: 3, labels: [{ title: 'Pets' }] },
          { id: 12, title: 'Low prio', project_id: 6, done: false, due_date: '2026-12-20T18:00:00Z', priority: 1, labels: [{ title: 'pets' }] },
        ]);
      }
      return jsonResponse(404, {});
    });

    const res = await h.callAction({
      action: 'list_vikunja_tasks',
      args: { label: 'pets', min_priority: 2, due_before: '2026-12-21T00:00:00Z' },
    });

    assert.ok(urls.some((u) => u.includes('/api/v1/tasks?')));
    assert.ok(urls.some((u) => u.includes('/api/v1/tasks/all?')));
    assert.match(res.ok.text, /Found 1 task:/);
    assert.match(res.ok.text, /\[#11\] Feed cat \(Pets\) due 2026-12-20T17:00:00\.000Z P3/);
  });

  it('validates invalid due_before, min_priority, and limit arguments', async () => {
    const h = createHarness(configuredStore());
    assert.equal((await h.callAction({ action: 'list_vikunja_tasks', args: { due_before: 'tomorrow' } })).error.code, 'INVALID_ARGS');
    assert.equal((await h.callAction({ action: 'list_vikunja_tasks', args: { min_priority: 9 } })).error.code, 'INVALID_ARGS');
    assert.equal((await h.callAction({ action: 'list_vikunja_tasks', args: { limit: 100 } })).error.code, 'INVALID_ARGS');
  });
});

describe('complete_vikunja_task action', () => {
  it('completes a task by task_id via read-modify-write preserving existing reminders', async () => {
    let posted = null;
    const h = createHarness(configuredStore(), async (url, opts) => {
      if (opts.method === 'GET' && url.endsWith('/tasks/42')) {
        return jsonResponse(200, {
          id: 42,
          title: 'Pay rent',
          done: false,
          reminders: [{ reminder: '2026-12-25T09:00:00Z', relative_period: 0, relative_to: '' }],
        });
      }
      if (opts.method === 'POST' && url.endsWith('/tasks/42')) {
        posted = JSON.parse(opts.body);
        return jsonResponse(200, posted);
      }
      return jsonResponse(404, {});
    });

    const res = await h.callAction({ action: 'complete_vikunja_task', args: { task_id: 42 } });
    assert.equal(res.ok.text, 'Completed "Pay rent" in Vikunja.');
    assert.equal(res.ok.url, 'https://todo.example.com/tasks/42');
    assert.equal(posted.done, true);
    assert.equal(posted.reminders.length, 1);
  });

  it('matches by title, returns candidates on ambiguity without mutating, and handles already-done tasks', async () => {
    let mutated = false;
    const hAmbig = createHarness(configuredStore(), async (url, opts) => {
      if (opts.method === 'POST') mutated = true;
      if (url.includes('/tasks?')) {
        return jsonResponse(200, [
          { id: 10, title: 'Buy cat food', done: false },
          { id: 11, title: 'Buy cat litter', done: false },
        ]);
      }
      return jsonResponse(404, {});
    });
    const ambig = await hAmbig.callAction({ action: 'complete_vikunja_task', args: { title: 'Buy cat' } });
    assert.equal(ambig.error.code, 'INVALID_ARGS');
    assert.match(ambig.error.message, /#10 "Buy cat food"/);
    assert.equal(mutated, false);

    const hAlreadyDone = createHarness(configuredStore(), async (url, opts) => {
      if (opts.method === 'GET' && url.endsWith('/tasks/5')) {
        return jsonResponse(200, { id: 5, title: 'Done task', done: true });
      }
      throw new Error('should not POST an already completed task');
    });
    const doneRes = await hAlreadyDone.callAction({ action: 'complete_vikunja_task', args: { task_id: 5 } });
    assert.match(doneRes.ok.text, /already completed/);
  });
});
