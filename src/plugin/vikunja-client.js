// Vikunja REST API (/api/v1) client helpers and shared HTTP error classification.

import { sanitizeAssignees } from './storage.js';

export var PAGE_SIZE = 50;
export var MAX_PAGES = 10;
export var MAX_USER_DISCOVERY_PROJECTS = 25;
var MAX_ERROR_MESSAGE_LEN = 200;

export function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(name) || '');
  }
  var lower = name.toLowerCase();
  var keys = Object.keys(headers);
  for (var i = 0; i < keys.length; i += 1) {
    if (keys[i].toLowerCase() === lower) {
      return String(headers[keys[i]] || '');
    }
  }
  return '';
}

export function truncateText(text) {
  var str = String(text || '').trim();
  if (str.length <= MAX_ERROR_MESSAGE_LEN) return str;
  return str.slice(0, MAX_ERROR_MESSAGE_LEN - 1) + '…';
}

export function apiErrorMessage(response, fallback) {
  var json = response && response.json;
  if (json && typeof json.message === 'string' && json.message.trim()) {
    return truncateText(json.message);
  }
  if (json && typeof json.error === 'string' && json.error.trim()) {
    return truncateText(json.error);
  }
  return fallback;
}

export function networkErrorMessage(host, isLocal, cause, fallback) {
  if (cause && cause.name === 'NotAllowedError') {
    var permName = isLocal ? 'Local Network or Internet' : 'Internet';
    return 'Vikunja plugin does not have permission to connect to ' + host +
      '. Enable ' + permName + ' permission in the Pebble app.';
  }
  return fallback;
}

export function classifyHttpError(response, host, isLocal, operation) {
  if (response.status === 401) {
    return {
      code: 'AUTH_REQUIRED',
      message: 'Vikunja API token was rejected (401). Update your token in Vikunja plugin settings.',
    };
  }
  if (response.status === 403) {
    return {
      code: 'AUTH_REQUIRED',
      message: 'Vikunja API token lacks permission (403) to ' + operation + '.',
    };
  }
  if (response.status === 404) {
    return {
      code: 'PLUGIN_UNAVAILABLE',
      message: apiErrorMessage(response, 'Vikunja could not find the requested resource to ' + operation + ' (404).'),
    };
  }
  if (response.status === 429) {
    return {
      code: 'RATE_LIMITED',
      message: 'Vikunja rate-limited ' + operation + '.',
    };
  }
  if (response.status === 0) {
    return {
      code: 'PLUGIN_UNAVAILABLE',
      message: networkErrorMessage(
        host,
        isLocal,
        response.cause,
        'Could not reach Vikunja at ' + host + '. Check your connection, HTTPS certificate, and plugin permissions.'
      ),
    };
  }
  return {
    code: 'PLUGIN_UNAVAILABLE',
    message: apiErrorMessage(response, 'Vikunja failed to ' + operation + ' (HTTP ' + response.status + ').'),
  };
}

export function respondWithHttpError(response, host, isLocal, respond, operation) {
  console.error('Vikunja ' + operation + ' failed: HTTP ' + response.status);
  var classified = classifyHttpError(response, host, isLocal, operation);
  respond.error(classified.code, classified.message);
}

export async function requestJson(apiRoot, method, path, body, token, requireAuth) {
  var headers = { 'Accept': 'application/json' };
  if (requireAuth !== false) {
    var cleanToken = String(token || '').trim();
    if (!cleanToken) {
      return { ok: false, status: 401, json: null, text: '', headers: null };
    }
    headers['Authorization'] = 'Bearer ' + cleanToken;
  }
  if (body !== undefined && body !== null) {
    headers['Content-Type'] = 'application/json';
  }
  try {
    var response = await fetch(apiRoot + path, {
      method: method,
      headers: headers,
      body: body === undefined || body === null ? undefined : JSON.stringify(body),
    });
    var text = typeof response.text === 'function' ? await response.text() : '';
    var json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (e) {}
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      json: json,
      text: text || '',
      headers: response.headers || null,
    };
  } catch (e) {
    console.error('Vikunja ' + method + ' ' + path + ' failed: ' + (e && e.name ? e.name : 'network error'));
    return { ok: false, status: 0, json: null, text: '', headers: null, cause: e };
  }
}

export async function fetchInfo(apiRoot) {
  return requestJson(apiRoot, 'GET', '/info', null, null, false);
}

export async function fetchPaginated(apiRoot, basePath, token, opts) {
  var limit = (opts && opts.maxPages) || MAX_PAGES;
  var malformedMessage = (opts && opts.malformedMessage) || 'Vikunja returned a malformed list.';
  var filterFn = opts && opts.filter;
  var sep = basePath.indexOf('?') === -1 ? '?' : '&';
  var items = [];

  for (var page = 1; page <= limit; page += 1) {
    var path = basePath + sep + 'page=' + page + '&per_page=' + PAGE_SIZE;
    var response = await requestJson(apiRoot, 'GET', path, null, token, true);
    if (!response.ok) return response;
    if (!Array.isArray(response.json)) {
      return { ok: false, status: 502, json: { message: malformedMessage }, text: '' };
    }
    for (var i = 0; i < response.json.length; i += 1) {
      var entry = response.json[i];
      if (!filterFn || filterFn(entry)) {
        items.push(entry);
      }
    }
    var totalPagesHeader = Number(headerValue(response.headers, 'x-pagination-total-pages') || 0);
    if (totalPagesHeader > 0) {
      if (page >= totalPagesHeader) break;
    } else if (response.json.length < PAGE_SIZE) {
      break;
    }
  }
  return { ok: true, status: 200, items: items };
}

export async function fetchProjects(apiRoot, token, maxPages) {
  var res = await fetchPaginated(apiRoot, '/projects', token, {
    maxPages: maxPages,
    malformedMessage: 'Vikunja returned a malformed project list.',
    filter: function (p) {
      return p && p.is_archived !== true && typeof p.id === 'number' && p.id > 0 &&
        typeof p.title === 'string' && p.title.trim().length > 0;
    },
  });
  if (!res.ok) return res;
  return { ok: true, status: 200, projects: res.items };
}

export async function fetchLabels(apiRoot, token, maxPages) {
  var res = await fetchPaginated(apiRoot, '/labels', token, {
    maxPages: maxPages,
    malformedMessage: 'Vikunja returned a malformed label list.',
    filter: function (lbl) {
      return lbl && typeof lbl.id === 'number' && lbl.id > 0 && typeof lbl.title === 'string';
    },
  });
  if (!res.ok) return res;
  return { ok: true, status: 200, labels: res.items };
}

export async function fetchProjectUsers(apiRoot, token, projectId) {
  var response = await requestJson(
    apiRoot,
    'GET',
    '/projects/' + encodeURIComponent(String(projectId)) + '/projectusers',
    null,
    token,
    true
  );
  if (!response.ok) return response;
  if (!Array.isArray(response.json)) {
    return { ok: false, status: 502, json: { message: 'Vikunja returned a malformed user list.' }, text: '' };
  }
  var users = [];
  for (var i = 0; i < response.json.length; i += 1) {
    var u = response.json[i];
    if (u && typeof u.id === 'number' && u.id > 0) {
      users.push({
        id: u.id,
        username: typeof u.username === 'string' ? u.username.trim() : '',
        name: typeof u.name === 'string' ? u.name.trim() : '',
      });
    }
  }
  return { ok: true, status: 200, users: users };
}

export async function discoverAllUsers(apiRoot, token, projects, existingAssignees) {
  var existingById = {};
  var existing = sanitizeAssignees(existingAssignees || []);
  for (var e = 0; e < existing.length; e += 1) {
    existingById[existing[e].id] = existing[e];
  }

  var discoveredById = {};
  var users = [];
  var forbiddenCount = 0;
  var succeededCount = 0;
  var lastFailure = null;
  var scanLimit = Math.min(projects.length, MAX_USER_DISCOVERY_PROJECTS);

  for (var i = 0; i < scanLimit; i += 1) {
    var resp = await fetchProjectUsers(apiRoot, token, projects[i].id);
    if (!resp.ok) {
      if (resp.status === 401 || resp.status === 429) return resp;
      if (resp.status === 403) forbiddenCount += 1;
      lastFailure = resp;
      continue;
    }
    succeededCount += 1;
    for (var j = 0; j < resp.users.length; j += 1) {
      var u = resp.users[j];
      if (!discoveredById[u.id]) {
        var prev = existingById[u.id];
        var merged = {
          id: u.id,
          username: u.username || (prev ? prev.username : ''),
          name: u.name || (prev ? prev.name : ''),
          aliases: prev ? prev.aliases.slice() : [],
        };
        discoveredById[u.id] = merged;
        users.push(merged);
      }
    }
  }

  for (var k = 0; k < existing.length; k += 1) {
    if (!discoveredById[existing[k].id]) {
      users.push(existing[k]);
    }
  }

  if (scanLimit > 0 && succeededCount === 0) {
    if (forbiddenCount > 0) {
      return {
        ok: false,
        status: 403,
        json: { message: 'API token lacks permission to read project users (403 Forbidden).' },
        text: '',
      };
    }
    if (lastFailure) return lastFailure;
  }

  return {
    ok: true,
    status: 200,
    users: users,
    truncated: projects.length > MAX_USER_DISCOVERY_PROJECTS,
  };
}

export async function createTask(apiRoot, token, projectId, payload) {
  // Vikunja v1 uses PUT /projects/{id}/tasks to create a new task (POST is for updates).
  return requestJson(
    apiRoot,
    'PUT',
    '/projects/' + encodeURIComponent(String(projectId)) + '/tasks',
    payload,
    token,
    true
  );
}

export async function createLabel(apiRoot, token, title) {
  return requestJson(apiRoot, 'PUT', '/labels', { title: title }, token, true);
}

export async function attachLabel(apiRoot, token, taskId, labelId) {
  return requestJson(
    apiRoot,
    'PUT',
    '/tasks/' + encodeURIComponent(String(taskId)) + '/labels',
    { label_id: labelId },
    token,
    true
  );
}

export async function attachAssignee(apiRoot, token, taskId, userId) {
  return requestJson(
    apiRoot,
    'PUT',
    '/tasks/' + encodeURIComponent(String(taskId)) + '/assignees',
    { user_id: userId },
    token,
    true
  );
}

export async function fetchTasks(apiRoot, token, opts) {
  var o = opts || {};
  var params = [];
  if (!o.includeDone) {
    params.push('filter=' + encodeURIComponent('done = false'));
  }
  if (o.search) {
    params.push('s=' + encodeURIComponent(o.search));
  }
  params.push('sort_by=due_date');
  params.push('order_by=asc');

  var query = params.length > 0 ? '?' + params.join('&') : '';
  var maxPages = o.maxPages || 4;
  var filterFn = function (t) {
    return t && typeof t.id === 'number' && t.id > 0 && typeof t.title === 'string';
  };

  if (o.projectId) {
    var projPath = '/projects/' + encodeURIComponent(String(o.projectId)) + '/tasks' + query;
    var projRes = await fetchPaginated(apiRoot, projPath, token, {
      maxPages: maxPages,
      malformedMessage: 'Vikunja returned a malformed task list.',
      filter: filterFn,
    });
    if (!projRes.ok) return projRes;
    return { ok: true, status: 200, tasks: projRes.items };
  }

  // Vikunja v2.x serves global tasks at /api/v1/tasks; v0.24-v1.x used /api/v1/tasks/all.
  var v2Res = await fetchPaginated(apiRoot, '/tasks' + query, token, {
    maxPages: maxPages,
    malformedMessage: 'Vikunja returned a malformed task list.',
    filter: filterFn,
  });
  if (v2Res.ok) {
    return { ok: true, status: 200, tasks: v2Res.items };
  }
  if (v2Res.status === 404 || v2Res.status === 405) {
    var v1Res = await fetchPaginated(apiRoot, '/tasks/all' + query, token, {
      maxPages: maxPages,
      malformedMessage: 'Vikunja returned a malformed task list.',
      filter: filterFn,
    });
    if (!v1Res.ok) return v1Res;
    return { ok: true, status: 200, tasks: v1Res.items };
  }
  return v2Res;
}

export async function fetchTask(apiRoot, token, taskId) {
  return requestJson(apiRoot, 'GET', '/tasks/' + encodeURIComponent(String(taskId)), null, token, true);
}

export async function updateTask(apiRoot, token, taskId, payload) {
  // Vikunja v1 uses POST /tasks/{id} for updates (callers must read-modify-write).
  return requestJson(apiRoot, 'POST', '/tasks/' + encodeURIComponent(String(taskId)), payload, token, true);
}
