// Vikunja API v1 reminder and to-do destination for Pebble / Index 01.
//
// NOTE: scripts/pack-plugin-pbw.py bundles only this single script file (plus src/config.html)
// into the .pbw archive, so all runtime helpers live in this file without require()/import.
//
// Connects directly from the Pebble mobile app to a user-configured Vikunja instance
// using an API token stored in Pebble.secureStorage.

var TOKEN_KEY = 'vikunja_api_token';
var URL_KEY = 'vikunja.server_url';
var ALLOW_LOCAL_HTTP_KEY = 'vikunja.allow_local_http';
var DEFAULT_PROJECT_KEY = 'vikunja.default_project_id';
var AUTO_REMIND_KEY = 'vikunja.auto_remind';
var DEFAULT_PRIORITY_KEY = 'vikunja.default_priority';

var PROJECT_REFRESH_MS = 15 * 60 * 1000;
var PROJECT_PAGE_SIZE = 50;
var MAX_PROJECT_PAGES = 10;
var MAX_ERROR_MESSAGE_LEN = 200;
var REMINDER_SOURCES = ['reminders/list', 'reminders/configured'];

function shortText(text) {
  return { shortText: { text: String(text) } };
}

function longText(text) {
  return { longText: { text: String(text) } };
}

function booleanReading(value) {
  return {
    boolean: { value: !!value },
    shortText: { text: value ? 'Connected' : 'Not connected' },
  };
}

function getLocal(key) {
  try {
    return localStorage.getItem(key);
  } catch (e) {
    return null;
  }
}

function setLocal(key, value) {
  try {
    if (value === null || value === undefined || value === '') {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, String(value));
    }
  } catch (e) {}
}

async function getApiToken() {
  try {
    return String((await Pebble.secureStorage.getItem(TOKEN_KEY)) || '').trim();
  } catch (e) {
    return '';
  }
}

async function setApiToken(token) {
  var clean = String(token || '').trim();
  if (!clean) {
    await Pebble.secureStorage.removeItem(TOKEN_KEY);
  } else {
    await Pebble.secureStorage.setItem(TOKEN_KEY, clean);
  }
}

function isLocalHostname(hostname) {
  var host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1') return true;
  if (/\.local$|\.lan$|\.home$|\.internal$|\.ts\.net$/.test(host)) return true;

  // Reject leading zeros on IPv4 octets (e.g., 010.0.0.1) so decimal parsing never
  // disagrees with WHATWG URL / octal IP parsers.
  var ipv4 = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(host);
  if (!ipv4) return false;
  var a = Number(ipv4[1]);
  var b = Number(ipv4[2]);
  var c = Number(ipv4[3]);
  var d = Number(ipv4[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT
  return false;
}

function normalizeServerUrl(rawUrl, allowLocalHttp) {
  var input = String(rawUrl || '').trim();
  if (!input) {
    return { ok: false, error: 'Server URL is required.' };
  }
  if (/[\s\\]/.test(input)) {
    return { ok: false, error: 'Server URL must not contain spaces or backslashes.' };
  }
  if (!/^https?:\/\//i.test(input)) {
    return { ok: false, error: 'Server URL must start with https:// or http://.' };
  }

  var match = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(input);
  if (!match) {
    return { ok: false, error: 'Server URL must be a valid HTTP(S) address without query or fragment.' };
  }

  var scheme = match[1].toLowerCase();
  var authority = match[2];
  var rawPath = match[3] || '';

  // Reject embedded credentials (user:pass@host) to avoid plaintext storage and host confusion.
  if (authority.indexOf('@') !== -1) {
    return { ok: false, error: 'Server URL must not contain embedded credentials (@).' };
  }

  var hostOnly = '';
  var portStr = '';
  if (authority.charAt(0) === '[') {
    var closeBracket = authority.indexOf(']');
    if (closeBracket === -1) {
      return { ok: false, error: 'Server URL has an unclosed IPv6 bracket.' };
    }
    hostOnly = authority.slice(0, closeBracket + 1);
    var remainder = authority.slice(closeBracket + 1);
    if (remainder) {
      if (remainder.charAt(0) !== ':') {
        return { ok: false, error: 'Server URL has an invalid host or port.' };
      }
      portStr = remainder.slice(1);
    }
  } else {
    var colonIdx = authority.indexOf(':');
    if (colonIdx !== -1) {
      if (authority.indexOf(':', colonIdx + 1) !== -1) {
        return { ok: false, error: 'IPv6 addresses must be enclosed in brackets.' };
      }
      hostOnly = authority.slice(0, colonIdx);
      portStr = authority.slice(colonIdx + 1);
    } else {
      hostOnly = authority;
    }
  }

  if (!hostOnly) {
    return { ok: false, error: 'Server URL is missing a hostname.' };
  }
  if (portStr) {
    if (!/^\d+$/.test(portStr)) {
      return { ok: false, error: 'Server URL port must be numeric.' };
    }
    var portNum = Number(portStr);
    if (portNum < 1 || portNum > 65535) {
      return { ok: false, error: 'Server URL port must be between 1 and 65535.' };
    }
  }

  var normalizedHost = hostOnly.toLowerCase();
  var normalizedAuthority = portStr ? normalizedHost + ':' + portStr : normalizedHost;
  var isLocal = isLocalHostname(normalizedHost);

  if (scheme === 'http') {
    if (!allowLocalHttp) {
      return {
        ok: false,
        error: 'Plain HTTP is disabled. Use https:// or enable "Allow unsecured local HTTP" for LAN/Tailscale hosts.',
      };
    }
    if (!isLocal) {
      return {
        ok: false,
        error: 'Unsecured HTTP is only permitted for local network or Tailscale addresses.',
      };
    }
  }

  if (/(^|\/)\.\.?(\/|$)/.test(rawPath)) {
    return { ok: false, error: 'Server URL path must not contain relative segments.' };
  }

  var cleanPath = rawPath.replace(/\/+$/, '');
  cleanPath = cleanPath.replace(/\/api(?:\/v1)?$/i, '');
  cleanPath = cleanPath.replace(/\/+$/, '');

  var origin = scheme + '://' + normalizedAuthority;
  var webRoot = origin + cleanPath;
  return {
    ok: true,
    origin: origin,
    webRoot: webRoot,
    apiRoot: webRoot + '/api/v1',
    host: normalizedHost,
    isLocal: isLocal,
  };
}

function getPreferences() {
  var rawUrl = getLocal(URL_KEY) || '';
  var allowLocalHttp = getLocal(ALLOW_LOCAL_HTTP_KEY) === 'true';
  var defaultProjectId = String(getLocal(DEFAULT_PROJECT_KEY) || '').trim();
  var autoRemindRaw = getLocal(AUTO_REMIND_KEY);
  var autoRemind = autoRemindRaw === null ? true : autoRemindRaw !== 'false';
  var priorityNum = Number(getLocal(DEFAULT_PRIORITY_KEY) || 0);
  var defaultPriority = isFinite(priorityNum) && priorityNum >= 0 && priorityNum <= 5
    ? Math.floor(priorityNum)
    : 0;

  return {
    url: rawUrl,
    allowLocalHttp: allowLocalHttp,
    defaultProjectId: /^\d+$/.test(defaultProjectId) && Number(defaultProjectId) > 0 ? defaultProjectId : '',
    autoRemind: autoRemind,
    defaultPriority: defaultPriority,
  };
}

async function getConnection() {
  var prefs = getPreferences();
  var token = await getApiToken();
  var parsed = normalizeServerUrl(prefs.url, prefs.allowLocalHttp);
  if (!parsed.ok || !token) {
    return { configured: false, prefs: prefs, token: token, parsed: parsed };
  }
  return {
    configured: true,
    prefs: prefs,
    token: token,
    origin: parsed.origin,
    webRoot: parsed.webRoot,
    apiRoot: parsed.apiRoot,
    host: parsed.host,
    isLocal: parsed.isLocal,
  };
}

function projectUrl(webRoot, projectId) {
  return webRoot + '/projects/' + encodeURIComponent(String(projectId));
}

function taskUrl(webRoot, taskId) {
  return webRoot + '/tasks/' + encodeURIComponent(String(taskId));
}

function headerValue(headers, name) {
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

async function checkNetworkPermissions(allowLocalHttp) {
  var permissions = typeof Pebble !== 'undefined' && Pebble.permissions;
  if (!permissions || typeof permissions.query !== 'function') {
    return { blocked: null };
  }
  try {
    var internet = await permissions.query('Internet');
    if (internet && internet !== 'granted') {
      return {
        blocked: {
          permission: 'Internet',
          message: 'Vikunja does not have Internet permission. Enable "Internet" in the Vikunja plugin permissions screen.',
        },
      };
    }
    if (allowLocalHttp) {
      var localNet = await permissions.query('LocalNetwork');
      if (localNet && localNet !== 'granted') {
        return {
          blocked: {
            permission: 'LocalNetwork',
            message: 'Local HTTP requires Local Network permission. Enable "Local Network" in the Vikunja plugin permissions screen.',
          },
        };
      }
    }
  } catch (e) {}
  return { blocked: null };
}

async function requestJson(apiRoot, method, path, body, token, requireAuth) {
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

function truncateText(text) {
  var str = String(text || '').trim();
  if (str.length <= MAX_ERROR_MESSAGE_LEN) return str;
  return str.slice(0, MAX_ERROR_MESSAGE_LEN - 1) + '…';
}

function apiErrorMessage(response, fallback) {
  var json = response && response.json;
  if (json && typeof json.message === 'string' && json.message.trim()) {
    return truncateText(json.message);
  }
  if (json && typeof json.error === 'string' && json.error.trim()) {
    return truncateText(json.error);
  }
  return fallback;
}

function networkErrorMessage(host, isLocal, cause, fallback) {
  if (cause && cause.name === 'NotAllowedError') {
    var permName = isLocal ? 'Local Network or Internet' : 'Internet';
    return 'Vikunja plugin does not have permission to connect to ' + host +
      '. Enable ' + permName + ' permission in the Pebble app.';
  }
  return fallback;
}

function respondWithHttpError(response, host, isLocal, respond, operation) {
  console.error('Vikunja ' + operation + ' failed: HTTP ' + response.status);
  if (response.status === 401) {
    respond.error('AUTH_REQUIRED', 'Vikunja API token was rejected (401). Update your token in Vikunja plugin settings.');
    return;
  }
  if (response.status === 403) {
    respond.error('AUTH_REQUIRED', 'Vikunja API token lacks permission (403) to ' + operation + '.');
    return;
  }
  if (response.status === 429) {
    respond.error('RATE_LIMITED', 'Vikunja rate-limited ' + operation + '.');
    return;
  }
  if (response.status === 0) {
    respond.error(
      'PLUGIN_UNAVAILABLE',
      networkErrorMessage(
        host,
        isLocal,
        response.cause,
        'Could not reach Vikunja at ' + host + '. Check your connection, HTTPS certificate, and plugin permissions.'
      )
    );
    return;
  }
  respond.error(
    'PLUGIN_UNAVAILABLE',
    apiErrorMessage(response, 'Vikunja failed to ' + operation + ' (HTTP ' + response.status + ').')
  );
}

async function fetchInfo(apiRoot) {
  return requestJson(apiRoot, 'GET', '/info', null, null, false);
}

async function fetchProjects(apiRoot, token, maxPages) {
  var limit = maxPages || MAX_PROJECT_PAGES;
  var projects = [];

  for (var page = 1; page <= limit; page += 1) {
    var path = '/projects?page=' + page + '&per_page=' + PROJECT_PAGE_SIZE;
    var response = await requestJson(apiRoot, 'GET', path, null, token, true);
    if (!response.ok) return response;
    if (!Array.isArray(response.json)) {
      return {
        ok: false,
        status: 502,
        json: { message: 'Vikunja returned a malformed project list.' },
        text: '',
      };
    }

    for (var i = 0; i < response.json.length; i += 1) {
      var p = response.json[i];
      if (p && p.is_archived !== true && typeof p.id === 'number' && p.id > 0 &&
          typeof p.title === 'string' && p.title.trim().length > 0) {
        projects.push(p);
      }
    }

    var totalPagesHeader = Number(headerValue(response.headers, 'x-pagination-total-pages') || 0);
    if (totalPagesHeader > 0) {
      if (page >= totalPagesHeader) break;
    } else if (response.json.length < PROJECT_PAGE_SIZE) {
      break;
    }
  }

  return { ok: true, status: 200, projects: projects };
}

function pickDefaultProjectId(projects) {
  if (!Array.isArray(projects) || projects.length === 0) return null;
  for (var i = 0; i < projects.length; i += 1) {
    if (String(projects[i].title || '').trim().toLowerCase() === 'inbox') {
      return projects[i].id;
    }
  }
  var lowest = projects[0].id;
  for (var j = 1; j < projects.length; j += 1) {
    if (projects[j].id < lowest) lowest = projects[j].id;
  }
  return lowest;
}

/** Strictly parse absolute RFC3339 timestamps (matching CoreApp destination plugins). */
function parseDueIso(value) {
  var match = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!match) return null;

  var year = Number(match[1]);
  var month = Number(match[2]);
  var day = Number(match[3]);
  var hour = Number(match[4]);
  var minute = Number(match[5]);
  var second = Number(match[6]);
  var offsetHour = match[7] === undefined ? 0 : Number(match[7]);
  var offsetMinute = match[8] === undefined ? 0 : Number(match[8]);
  var leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  var days = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    month < 1 || month > 12 ||
    day < 1 || day > days[month - 1] ||
    hour > 23 || minute > 59 || second > 59 ||
    offsetHour > 23 || offsetMinute > 59
  ) {
    return null;
  }

  var date = new Date(value);
  if (isNaN(date.getTime())) return null;
  return date.toISOString();
}

function validWholeMilliseconds(value) {
  return typeof value === 'number' && isFinite(value) &&
    Math.floor(value) === value && value >= 0;
}

function buildTaskPayload(title, dueIsoUtc, notifyBeforeMs, hasNotifyBefore, prefs) {
  var task = { title: title };
  if (dueIsoUtc) {
    task.due_date = dueIsoUtc;
    if (hasNotifyBefore || prefs.autoRemind) {
      var leadSec = hasNotifyBefore ? Math.round(notifyBeforeMs / 1000) : 0;
      // Vikunja uses Go's zero-date sentinel when relative_to is set, and negative
      // relative_period (in seconds) for reminders before the anchor date.
      task.reminders = [{
        reminder: '0001-01-01T00:00:00Z',
        relative_period: leadSec > 0 ? -leadSec : 0,
        relative_to: 'due_date',
      }];
    }
  }
  if (prefs.defaultPriority > 0) {
    task.priority = prefs.defaultPriority;
  }
  return task;
}

async function respondConfigured(respond) {
  var conn = await getConnection();
  respond.data({
    validUntilMs: Date.now() + 60 * 1000,
    instances: [{
      instanceId: 'vikunja',
      properties: {
        name: shortText('Vikunja'),
        configured: booleanReading(conn.configured),
      },
    }],
  });
}

Pebble.registerSourceHandler(async function (request, respond) {
  try {
    if (request.category === 'reminders' && request.item === 'configured') {
      await respondConfigured(respond);
      return;
    }
    if (request.category !== 'reminders' || request.item !== 'list') {
      respond.error('INVALID_REQUEST', 'Unsupported Vikunja source.');
      return;
    }

    var conn = await getConnection();
    if (!conn.configured) {
      respond.error('AUTH_REQUIRED', 'Configure Vikunja in plugin settings.');
      return;
    }

    var result = await fetchProjects(conn.apiRoot, conn.token, MAX_PROJECT_PAGES);
    if (!result.ok) {
      respondWithHttpError(result, conn.host, conn.isLocal, respond, 'load projects');
      return;
    }

    var instances = result.projects.map(function (project) {
      return {
        instanceId: String(project.id),
        properties: {
          name: shortText(project.title.trim()),
          destination: shortText('Vikunja project'),
          url: longText(projectUrl(conn.webRoot, project.id)),
        },
      };
    });

    respond.data({
      validUntilMs: Date.now() + PROJECT_REFRESH_MS,
      instances: instances,
    });
  } catch (e) {
    console.error('Vikunja source handler failed: ' + (e && e.message ? e.message : 'unknown error'));
    respond.error('PLUGIN_UNAVAILABLE', 'Unexpected error loading Vikunja data.');
  }
});

Pebble.registerActionHandler(async function (request, respond) {
  try {
    if (request.action !== 'create_reminder') {
      respond.error('INVALID_REQUEST', 'Unsupported Vikunja action.');
      return;
    }

    var conn = await getConnection();
    if (!conn.configured) {
      respond.error('AUTH_REQUIRED', 'Configure Vikunja in plugin settings.');
      return;
    }

    var args = request.args || {};
    var title = typeof args.title === 'string' ? args.title.trim() : '';
    if (!title) {
      respond.error('INVALID_ARGS', 'title must not be empty.');
      return;
    }

    var targetProjectId = null;
    if (Object.prototype.hasOwnProperty.call(args, 'instanceId') && args.instanceId !== undefined && args.instanceId !== null) {
      var rawInstance = String(args.instanceId).trim();
      if (!/^\d+$/.test(rawInstance) || Number(rawInstance) <= 0) {
        respond.error('INVALID_ARGS', 'instanceId must be a positive numeric Vikunja project ID.');
        return;
      }
      targetProjectId = Number(rawInstance);
    } else if (conn.prefs.defaultProjectId) {
      targetProjectId = Number(conn.prefs.defaultProjectId);
    }

    // args.timezone is accepted for CoreApp schema parity; due_iso already encodes an absolute instant.
    var dueIsoUtc = null;
    var hasDue = Object.prototype.hasOwnProperty.call(args, 'due_iso') && args.due_iso !== undefined && args.due_iso !== null;
    if (hasDue) {
      if (typeof args.due_iso !== 'string' || !args.due_iso) {
        respond.error('INVALID_ARGS', 'due_iso must be an absolute RFC3339 date-time.');
        return;
      }
      dueIsoUtc = parseDueIso(args.due_iso);
      if (!dueIsoUtc) {
        respond.error('INVALID_ARGS', 'due_iso must be a valid absolute RFC3339 date-time with Z or a numeric offset.');
        return;
      }
    }

    var hasNotifyBefore = Object.prototype.hasOwnProperty.call(args, 'notify_before_ms') &&
      args.notify_before_ms !== undefined && args.notify_before_ms !== null;
    if (hasNotifyBefore && !validWholeMilliseconds(args.notify_before_ms)) {
      respond.error('INVALID_ARGS', 'notify_before_ms must be a non-negative integer.');
      return;
    }

    if (!targetProjectId) {
      var projectLookup = await fetchProjects(conn.apiRoot, conn.token, MAX_PROJECT_PAGES);
      if (!projectLookup.ok) {
        respondWithHttpError(projectLookup, conn.host, conn.isLocal, respond, 'resolve default project');
        return;
      }
      targetProjectId = pickDefaultProjectId(projectLookup.projects);
      if (!targetProjectId) {
        respond.error('PLUGIN_UNAVAILABLE', 'No active Vikunja projects were found for this account.');
        return;
      }
    }

    var payload = buildTaskPayload(
      title,
      dueIsoUtc,
      hasNotifyBefore ? args.notify_before_ms : 0,
      hasNotifyBefore,
      conn.prefs
    );

    // Vikunja v1 uses PUT /projects/{id}/tasks to create a new task (POST is for updates).
    var createResp = await requestJson(
      conn.apiRoot,
      'PUT',
      '/projects/' + encodeURIComponent(String(targetProjectId)) + '/tasks',
      payload,
      conn.token,
      true
    );

    if (!createResp.ok) {
      respondWithHttpError(createResp, conn.host, conn.isLocal, respond, 'create the reminder');
      return;
    }
    if (!createResp.json || typeof createResp.json.id !== 'number' || createResp.json.id <= 0) {
      respond.error('PLUGIN_UNAVAILABLE', 'Vikunja created no identifiable task.');
      return;
    }

    respond.ok({
      text: 'Created "' + title + '" in Vikunja.',
      url: taskUrl(conn.webRoot, createResp.json.id),
    });
  } catch (e) {
    console.error('Vikunja action handler failed: ' + (e && e.message ? e.message : 'unknown error'));
    respond.error('PLUGIN_UNAVAILABLE', 'Unexpected error creating Vikunja task.');
  }
});

function refreshPluginSources() {
  if (typeof Pebble !== 'undefined' && typeof Pebble.refreshSources === 'function') {
    Pebble.refreshSources(REMINDER_SOURCES);
  }
}

function sameStoredOrigin(parsedTarget, storedPrefs) {
  if (!storedPrefs.url) return false;
  var storedParsed = normalizeServerUrl(storedPrefs.url, storedPrefs.allowLocalHttp);
  return storedParsed.ok && storedParsed.origin === parsedTarget.origin;
}

Pebble.registerConfigHandler(async function (message, respond) {
  try {
    var type = message && message.type;

    switch (type) {
      case 'permissions': {
        var allowLocalCheck = message && typeof message.allow_local_http === 'boolean'
          ? message.allow_local_http
          : getPreferences().allowLocalHttp;
        respond(await checkNetworkPermissions(allowLocalCheck));
        return;
      }

      case 'status': {
        var conn = await getConnection();
        respond({
          configured: conn.configured,
          ready: conn.configured,
          has_token: conn.token.length > 0,
          url: conn.prefs.url,
          allow_local_http: conn.prefs.allowLocalHttp,
          default_project_id: conn.prefs.defaultProjectId,
          auto_remind: conn.prefs.autoRemind,
          default_priority: conn.prefs.defaultPriority,
        });
        return;
      }

      case 'test': {
        var stored = getPreferences();
        var testAllowLocal = typeof message.allow_local_http === 'boolean'
          ? message.allow_local_http
          : stored.allowLocalHttp;
        var testUrlRaw = typeof message.url === 'string' && message.url.trim()
          ? message.url
          : stored.url;
        var parsed = normalizeServerUrl(testUrlRaw, testAllowLocal);
        if (!parsed.ok) {
          respond({ ok: false, stage: 'url', error: parsed.error });
          return;
        }

        var providedToken = typeof message.token === 'string' ? message.token.trim() : '';
        var testToken = providedToken;
        if (!testToken) {
          if (!sameStoredOrigin(parsed, stored)) {
            respond({
              ok: false,
              stage: 'auth',
              error: 'Paste an API token for this server address (stored tokens are not reused across different origins).',
            });
            return;
          }
          testToken = await getApiToken();
        }
        if (!testToken) {
          respond({ ok: false, stage: 'auth', error: 'API token is required.' });
          return;
        }

        var infoResp = await fetchInfo(parsed.apiRoot);
        if (!infoResp.ok) {
          var infoErr = infoResp.status === 0
            ? networkErrorMessage(
                parsed.host,
                parsed.isLocal,
                infoResp.cause,
                'Could not reach Vikunja at ' + parsed.host + '. Check the URL, HTTPS certificate, and plugin permissions.'
              )
            : apiErrorMessage(infoResp, 'Vikunja /api/v1/info returned HTTP ' + infoResp.status + '.');
          respond({ ok: false, stage: 'info', error: infoErr });
          return;
        }

        var projResp = await fetchProjects(parsed.apiRoot, testToken, MAX_PROJECT_PAGES);
        if (!projResp.ok) {
          var projErr;
          if (projResp.status === 401) {
            projErr = 'API token rejected (401 Unauthorized).';
          } else if (projResp.status === 403) {
            projErr = 'API token lacks Projects: Read All permission (403 Forbidden).';
          } else if (projResp.status === 0) {
            projErr = networkErrorMessage(parsed.host, parsed.isLocal, projResp.cause, 'Network error while reading projects.');
          } else {
            projErr = apiErrorMessage(projResp, 'Failed to load projects (HTTP ' + projResp.status + ').');
          }
          respond({ ok: false, stage: 'projects', error: projErr });
          return;
        }

        var version = infoResp.json && typeof infoResp.json.version === 'string'
          ? infoResp.json.version
          : '';
        respond({
          ok: true,
          version: version,
          url: parsed.webRoot,
          projects: projResp.projects.map(function (p) {
            return { id: String(p.id), title: p.title.trim() };
          }),
        });
        return;
      }

      case 'save': {
        var storedBeforeSave = getPreferences();
        var allowLocal = message.allow_local_http === true;
        var parsedSave = normalizeServerUrl(message.url, allowLocal);
        if (!parsedSave.ok) {
          respond({ ok: false, error: parsedSave.error });
          return;
        }

        var incomingToken = typeof message.token === 'string' ? message.token.trim() : '';
        var finalToken = incomingToken;
        if (!finalToken) {
          if (!sameStoredOrigin(parsedSave, storedBeforeSave)) {
            respond({
              ok: false,
              error: 'Paste a Vikunja API token for this server address (stored tokens are not reused across different origins).',
            });
            return;
          }
          finalToken = await getApiToken();
        }
        if (!finalToken) {
          respond({ ok: false, error: 'Paste a Vikunja API token before saving.' });
          return;
        }

        var defaultProj = String(message.default_project_id || '').trim();
        if (defaultProj && (!/^\d+$/.test(defaultProj) || Number(defaultProj) <= 0)) {
          respond({ ok: false, error: 'Invalid default project ID.' });
          return;
        }

        var autoRemind = message.auto_remind !== false;
        var priority = Number(message.default_priority || 0);
        if (!isFinite(priority) || priority < 0 || priority > 5) {
          priority = 0;
        }

        await setApiToken(finalToken);
        setLocal(URL_KEY, parsedSave.webRoot);
        setLocal(ALLOW_LOCAL_HTTP_KEY, allowLocal ? 'true' : 'false');
        setLocal(DEFAULT_PROJECT_KEY, defaultProj);
        setLocal(AUTO_REMIND_KEY, autoRemind ? 'true' : 'false');
        setLocal(DEFAULT_PRIORITY_KEY, String(Math.floor(priority)));

        refreshPluginSources();
        respond({
          ok: true,
          configured: true,
          ready: true,
          url: parsedSave.webRoot,
        });
        return;
      }

      case 'forget': {
        await setApiToken('');
        setLocal(URL_KEY, '');
        setLocal(ALLOW_LOCAL_HTTP_KEY, '');
        setLocal(DEFAULT_PROJECT_KEY, '');
        setLocal(AUTO_REMIND_KEY, '');
        setLocal(DEFAULT_PRIORITY_KEY, '');
        refreshPluginSources();
        respond({ ok: true, configured: false, ready: false });
        return;
      }

      default:
        respond({ ok: false, error: 'Unknown message type.' });
    }
  } catch (e) {
    console.error('Vikunja config handler failed: ' + (e && e.message ? e.message : 'unknown error'));
    respond({ ok: false, error: 'Unexpected error updating Vikunja settings.' });
  }
});
