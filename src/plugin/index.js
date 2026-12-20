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
var AUTO_CREATE_LABELS_KEY = 'vikunja.auto_create_labels';
var ASSIGNEES_KEY = 'vikunja.assignees';

var PROJECT_REFRESH_MS = 15 * 60 * 1000;
var PAGE_SIZE = 50;
var MAX_PAGES = 10;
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

function sanitizeAssignees(list) {
  if (!Array.isArray(list)) return [];
  var byId = {};
  var result = [];
  for (var i = 0; i < list.length; i += 1) {
    var item = list[i];
    if (!item || typeof item !== 'object') continue;
    var id = Number(item.id);
    if (!isFinite(id) || Math.floor(id) !== id || id <= 0) continue;
    if (byId[id]) continue;
    var username = typeof item.username === 'string' ? item.username.trim() : '';
    var name = typeof item.name === 'string' ? item.name.trim() : '';
    var rawAliases = Array.isArray(item.aliases)
      ? item.aliases
      : (typeof item.aliases === 'string' ? item.aliases.split(',') : []);
    var aliases = [];
    var seenAlias = {};
    for (var j = 0; j < rawAliases.length; j += 1) {
      var a = String(rawAliases[j] || '').trim();
      var key = a.toLowerCase();
      if (a && !seenAlias[key]) {
        seenAlias[key] = true;
        aliases.push(a);
      }
    }
    var entry = { id: id, username: username, name: name, aliases: aliases };
    byId[id] = entry;
    result.push(entry);
  }
  return result;
}

function getStoredAssignees() {
  var raw = getLocal(ASSIGNEES_KEY);
  if (!raw) return [];
  try {
    return sanitizeAssignees(JSON.parse(raw));
  } catch (e) {
    return [];
  }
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
  var autoCreateLabels = getLocal(AUTO_CREATE_LABELS_KEY) === 'true';

  return {
    url: rawUrl,
    allowLocalHttp: allowLocalHttp,
    defaultProjectId: /^\d+$/.test(defaultProjectId) && Number(defaultProjectId) > 0 ? defaultProjectId : '',
    autoRemind: autoRemind,
    defaultPriority: defaultPriority,
    autoCreateLabels: autoCreateLabels,
    assignees: getStoredAssignees(),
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
  var limit = maxPages || MAX_PAGES;
  var projects = [];

  for (var page = 1; page <= limit; page += 1) {
    var path = '/projects?page=' + page + '&per_page=' + PAGE_SIZE;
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
    } else if (response.json.length < PAGE_SIZE) {
      break;
    }
  }

  return { ok: true, status: 200, projects: projects };
}

async function fetchLabels(apiRoot, token, maxPages) {
  var limit = maxPages || MAX_PAGES;
  var labels = [];

  for (var page = 1; page <= limit; page += 1) {
    var path = '/labels?page=' + page + '&per_page=' + PAGE_SIZE;
    var response = await requestJson(apiRoot, 'GET', path, null, token, true);
    if (!response.ok) return response;
    if (!Array.isArray(response.json)) {
      return { ok: false, status: 502, json: { message: 'Vikunja returned a malformed label list.' }, text: '' };
    }
    for (var i = 0; i < response.json.length; i += 1) {
      var lbl = response.json[i];
      if (lbl && typeof lbl.id === 'number' && lbl.id > 0 && typeof lbl.title === 'string') {
        labels.push(lbl);
      }
    }
    var totalPagesHeader = Number(headerValue(response.headers, 'x-pagination-total-pages') || 0);
    if (totalPagesHeader > 0) {
      if (page >= totalPagesHeader) break;
    } else if (response.json.length < PAGE_SIZE) {
      break;
    }
  }
  return { ok: true, status: 200, labels: labels };
}

async function fetchProjectUsers(apiRoot, token, projectId) {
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

async function discoverAllUsers(apiRoot, token, projects, existingAssignees) {
  var existingById = {};
  var existing = sanitizeAssignees(existingAssignees || []);
  for (var e = 0; e < existing.length; e += 1) {
    existingById[existing[e].id] = existing[e];
  }

  var discoveredById = {};
  var users = [];
  var forbiddenCount = 0;
  var succeededCount = 0;

  for (var i = 0; i < projects.length; i += 1) {
    var resp = await fetchProjectUsers(apiRoot, token, projects[i].id);
    if (!resp.ok) {
      if (resp.status === 401) return resp;
      if (resp.status === 403) forbiddenCount += 1;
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

  // Keep any manually-added local assignees not seen in project responses.
  for (var k = 0; k < existing.length; k += 1) {
    if (!discoveredById[existing[k].id]) {
      users.push(existing[k]);
    }
  }

  if (succeededCount === 0 && forbiddenCount > 0) {
    return {
      ok: false,
      status: 403,
      json: { message: 'API token lacks permission to read project users (403 Forbidden).' },
      text: '',
    };
  }
  return { ok: true, status: 200, users: users };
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

function resolveProjectByNameOrId(projects, query) {
  var raw = String(query || '').trim();
  if (!raw) return { ok: false, error: 'Project name must not be empty.' };

  if (/^\d+$/.test(raw) && Number(raw) > 0) {
    var numId = Number(raw);
    for (var i = 0; i < projects.length; i += 1) {
      if (projects[i].id === numId) return { ok: true, project: projects[i] };
    }
    return { ok: true, project: { id: numId, title: '#' + numId } };
  }

  var lower = raw.toLowerCase();
  for (var j = 0; j < projects.length; j += 1) {
    if (projects[j].title.trim().toLowerCase() === lower) {
      return { ok: true, project: projects[j] };
    }
  }

  var partial = [];
  for (var k = 0; k < projects.length; k += 1) {
    if (projects[k].title.trim().toLowerCase().indexOf(lower) !== -1) {
      partial.push(projects[k]);
    }
  }
  if (partial.length === 1) {
    return { ok: true, project: partial[0] };
  }

  var names = projects.slice(0, 10).map(function (p) { return p.title.trim(); }).join(', ');
  if (partial.length > 1) {
    var matchNames = partial.map(function (p) { return p.title.trim(); }).join(', ');
    return { ok: false, error: 'Ambiguous project "' + raw + '". Matches: ' + matchNames + '.' };
  }
  return { ok: false, error: 'Unknown project "' + raw + '". Available projects: ' + (names || 'none') + '.' };
}

function resolveAssigneeQuery(query, savedAssignees, liveUsers) {
  var raw = String(query || '').trim();
  var lower = raw.toLowerCase();
  if (!lower) return null;

  var pool = [];
  var seen = {};
  var sources = [savedAssignees || [], liveUsers || []];
  for (var s = 0; s < sources.length; s += 1) {
    for (var i = 0; i < sources[s].length; i += 1) {
      var u = sources[s][i];
      if (!u || !u.id || seen[u.id]) continue;
      seen[u.id] = true;
      pool.push(u);
    }
  }

  // Exact match on alias, username, full name, or first name.
  var matches = [];
  for (var j = 0; j < pool.length; j += 1) {
    var user = pool[j];
    var username = String(user.username || '').trim().toLowerCase();
    var fullName = String(user.name || '').trim().toLowerCase();
    var firstName = fullName ? fullName.split(/\s+/)[0] : '';
    var aliasMatch = false;
    var aliases = Array.isArray(user.aliases) ? user.aliases : [];
    for (var a = 0; a < aliases.length; a += 1) {
      if (String(aliases[a] || '').trim().toLowerCase() === lower) {
        aliasMatch = true;
        break;
      }
    }
    if (aliasMatch || (username && username === lower) || (fullName && fullName === lower) || (firstName && firstName === lower)) {
      matches.push(user);
    }
  }

  if (matches.length === 1) return { ok: true, user: matches[0] };
  if (matches.length > 1) return { ok: false, reason: 'ambiguous assignee "' + raw + '"' };
  return { ok: false, reason: 'unknown assignee "' + raw + '"' };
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

function validPositiveInt(value) {
  return typeof value === 'number' && isFinite(value) &&
    Math.floor(value) === value && value >= 1;
}

function validWholeMilliseconds(value) {
  return typeof value === 'number' && isFinite(value) &&
    Math.floor(value) === value && value >= 0;
}

function buildTaskPayload(opts, prefs) {
  var task = { title: opts.title };
  if (opts.description) {
    task.description = opts.description;
  }
  if (opts.dueIsoUtc) {
    task.due_date = opts.dueIsoUtc;
    if (opts.hasNotifyBefore || prefs.autoRemind) {
      var leadSec = opts.hasNotifyBefore ? Math.round(opts.notifyBeforeMs / 1000) : 0;
      // Vikunja uses Go's zero-date sentinel when relative_to is set, and negative
      // relative_period (in seconds) for reminders before the anchor date.
      task.reminders = [{
        reminder: '0001-01-01T00:00:00Z',
        relative_period: leadSec > 0 ? -leadSec : 0,
        relative_to: 'due_date',
      }];
    }
  }
  var priority = opts.hasPriority ? opts.priority : prefs.defaultPriority;
  if (priority > 0) {
    task.priority = priority;
  }
  if (opts.repeatMonthly) {
    // Vikunja repeat_mode 1 = same calendar day every month (ignores repeat_after).
    task.repeat_mode = 1;
  } else if (opts.repeatAfterSec > 0) {
    task.repeat_after = opts.repeatAfterSec;
    task.repeat_mode = opts.repeatFrom === 'completion' ? 2 : 0;
  }
  return task;
}

async function attachLabelsBestEffort(conn, taskId, requestedLabels) {
  var warnings = [];
  if (!requestedLabels || requestedLabels.length === 0) return warnings;

  var labelsResp = await fetchLabels(conn.apiRoot, conn.token, MAX_PAGES);
  if (!labelsResp.ok) {
    if (labelsResp.status === 403) {
      warnings.push('labels skipped (token lacks Labels: Read permission)');
    } else {
      warnings.push('labels skipped (could not load labels)');
    }
    return warnings;
  }

  var byTitle = {};
  for (var i = 0; i < labelsResp.labels.length; i += 1) {
    byTitle[labelsResp.labels[i].title.trim().toLowerCase()] = labelsResp.labels[i];
  }

  var seenAttached = {};
  for (var j = 0; j < requestedLabels.length; j += 1) {
    var rawName = String(requestedLabels[j] || '').trim();
    if (!rawName) continue;
    var key = rawName.toLowerCase();
    var label = byTitle[key];

    if (!label && conn.prefs.autoCreateLabels) {
      var createLbl = await requestJson(conn.apiRoot, 'PUT', '/labels', { title: rawName }, conn.token, true);
      if (createLbl.ok && createLbl.json && typeof createLbl.json.id === 'number') {
        label = createLbl.json;
        byTitle[key] = label;
      } else if (createLbl.status === 403) {
        warnings.push('could not create label "' + rawName + '" (missing Labels: Create permission)');
        continue;
      } else {
        warnings.push('could not create label "' + rawName + '"');
        continue;
      }
    }

    if (!label) {
      warnings.push('label "' + rawName + '" not found');
      continue;
    }
    if (seenAttached[label.id]) continue;
    seenAttached[label.id] = true;

    var attachResp = await requestJson(
      conn.apiRoot,
      'PUT',
      '/tasks/' + encodeURIComponent(String(taskId)) + '/labels',
      { label_id: label.id },
      conn.token,
      true
    );
    if (!attachResp.ok) {
      if (attachResp.status === 403) {
        warnings.push('could not attach label "' + rawName + '" (missing Task Labels permission)');
      } else {
        warnings.push('could not attach label "' + rawName + '"');
      }
    }
  }
  return warnings;
}

async function attachAssigneesBestEffort(conn, projectId, taskId, requestedAssignees) {
  var warnings = [];
  if (!requestedAssignees || requestedAssignees.length === 0) return warnings;

  var liveUsers = [];
  var liveResp = await fetchProjectUsers(conn.apiRoot, conn.token, projectId);
  if (liveResp.ok) {
    liveUsers = liveResp.users;
  }

  var seenUser = {};
  for (var i = 0; i < requestedAssignees.length; i += 1) {
    var rawQuery = String(requestedAssignees[i] || '').trim();
    if (!rawQuery) continue;
    var match = resolveAssigneeQuery(rawQuery, conn.prefs.assignees, liveUsers);
    if (!match || !match.ok) {
      warnings.push(match ? match.reason : 'unknown assignee "' + rawQuery + '"');
      continue;
    }
    if (seenUser[match.user.id]) continue;
    seenUser[match.user.id] = true;

    var assignResp = await requestJson(
      conn.apiRoot,
      'PUT',
      '/tasks/' + encodeURIComponent(String(taskId)) + '/assignees',
      { user_id: match.user.id },
      conn.token,
      true
    );
    if (!assignResp.ok) {
      if (assignResp.status === 403) {
        warnings.push('could not assign "' + rawQuery + '" (missing Task Assignees permission)');
      } else {
        warnings.push('could not assign "' + rawQuery + '"');
      }
    }
  }
  return warnings;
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

    var result = await fetchProjects(conn.apiRoot, conn.token, MAX_PAGES);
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

async function handleCreateAction(conn, args, isRich, respond) {
  var title = typeof args.title === 'string' ? args.title.trim() : '';
  if (!title) {
    respond.error('INVALID_ARGS', 'title must not be empty.');
    return;
  }

  var description = '';
  if (isRich && Object.prototype.hasOwnProperty.call(args, 'description') && args.description !== undefined && args.description !== null) {
    if (typeof args.description !== 'string') {
      respond.error('INVALID_ARGS', 'description must be a string.');
      return;
    }
    description = args.description.trim();
  }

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

  var hasPriority = false;
  var priority = 0;
  var repeatMonthly = false;
  var repeatAfterSec = 0;
  var repeatFrom = 'due_date';
  var labels = [];
  var assignees = [];

  if (isRich) {
    if (Object.prototype.hasOwnProperty.call(args, 'priority') && args.priority !== undefined && args.priority !== null) {
      if (typeof args.priority !== 'number' || !isFinite(args.priority) || Math.floor(args.priority) !== args.priority || args.priority < 0 || args.priority > 5) {
        respond.error('INVALID_ARGS', 'priority must be an integer between 0 and 5.');
        return;
      }
      hasPriority = true;
      priority = args.priority;
    }

    var hasDays = Object.prototype.hasOwnProperty.call(args, 'repeat_every_days') && args.repeat_every_days !== undefined && args.repeat_every_days !== null;
    var hasHours = Object.prototype.hasOwnProperty.call(args, 'repeat_every_hours') && args.repeat_every_hours !== undefined && args.repeat_every_hours !== null;
    var hasMonthly = Object.prototype.hasOwnProperty.call(args, 'repeat_monthly') && args.repeat_monthly === true;

    var repeatModesCount = (hasDays ? 1 : 0) + (hasHours ? 1 : 0) + (hasMonthly ? 1 : 0);
    if (repeatModesCount > 1) {
      respond.error('INVALID_ARGS', 'Specify only one of repeat_every_days, repeat_every_hours, or repeat_monthly.');
      return;
    }
    if (hasDays) {
      if (!validPositiveInt(args.repeat_every_days)) {
        respond.error('INVALID_ARGS', 'repeat_every_days must be a positive integer.');
        return;
      }
      repeatAfterSec = args.repeat_every_days * 86400;
    } else if (hasHours) {
      if (!validPositiveInt(args.repeat_every_hours)) {
        respond.error('INVALID_ARGS', 'repeat_every_hours must be a positive integer.');
        return;
      }
      repeatAfterSec = args.repeat_every_hours * 3600;
    } else if (hasMonthly) {
      repeatMonthly = true;
    }

    if (Object.prototype.hasOwnProperty.call(args, 'repeat_from') && args.repeat_from !== undefined && args.repeat_from !== null) {
      if (args.repeat_from !== 'due_date' && args.repeat_from !== 'completion') {
        respond.error('INVALID_ARGS', 'repeat_from must be "due_date" or "completion".');
        return;
      }
      repeatFrom = args.repeat_from;
    }

    if (Object.prototype.hasOwnProperty.call(args, 'labels') && args.labels !== undefined && args.labels !== null) {
      if (!Array.isArray(args.labels)) {
        respond.error('INVALID_ARGS', 'labels must be an array of strings.');
        return;
      }
      labels = args.labels;
    }

    if (Object.prototype.hasOwnProperty.call(args, 'assignees') && args.assignees !== undefined && args.assignees !== null) {
      if (!Array.isArray(args.assignees)) {
        respond.error('INVALID_ARGS', 'assignees must be an array of strings.');
        return;
      }
      assignees = args.assignees;
    }
  }

  // Resolve target project BEFORE creating the task so invalid project names fail cleanly.
  var targetProjectId = null;
  if (!isRich && Object.prototype.hasOwnProperty.call(args, 'instanceId') && args.instanceId !== undefined && args.instanceId !== null) {
    var rawInstance = String(args.instanceId).trim();
    if (!/^\d+$/.test(rawInstance) || Number(rawInstance) <= 0) {
      respond.error('INVALID_ARGS', 'instanceId must be a positive numeric Vikunja project ID.');
      return;
    }
    targetProjectId = Number(rawInstance);
  } else if (isRich && Object.prototype.hasOwnProperty.call(args, 'project_name') && args.project_name !== undefined && args.project_name !== null && String(args.project_name).trim()) {
    var projList = await fetchProjects(conn.apiRoot, conn.token, MAX_PAGES);
    if (!projList.ok) {
      respondWithHttpError(projList, conn.host, conn.isLocal, respond, 'load projects');
      return;
    }
    var resolved = resolveProjectByNameOrId(projList.projects, args.project_name);
    if (!resolved.ok) {
      respond.error('INVALID_ARGS', resolved.error);
      return;
    }
    targetProjectId = resolved.project.id;
  } else if (conn.prefs.defaultProjectId) {
    targetProjectId = Number(conn.prefs.defaultProjectId);
  }

  if (!targetProjectId) {
    var projectLookup = await fetchProjects(conn.apiRoot, conn.token, MAX_PAGES);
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

  var payload = buildTaskPayload({
    title: title,
    description: description,
    dueIsoUtc: dueIsoUtc,
    notifyBeforeMs: hasNotifyBefore ? args.notify_before_ms : 0,
    hasNotifyBefore: hasNotifyBefore,
    hasPriority: hasPriority,
    priority: priority,
    repeatMonthly: repeatMonthly,
    repeatAfterSec: repeatAfterSec,
    repeatFrom: repeatFrom,
  }, conn.prefs);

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

  var taskId = createResp.json.id;
  var warnings = [];
  if (isRich && labels.length > 0) {
    warnings = warnings.concat(await attachLabelsBestEffort(conn, taskId, labels));
  }
  if (isRich && assignees.length > 0) {
    warnings = warnings.concat(await attachAssigneesBestEffort(conn, targetProjectId, taskId, assignees));
  }

  // Point of no return: the task is already saved in Vikunja, so always respond.ok
  // with any non-fatal warnings rather than triggering an LLM retry that creates duplicates.
  var text = 'Created "' + title + '" in Vikunja.';
  if (warnings.length > 0) {
    text += ' Note: ' + warnings.join('; ') + '.';
  }
  respond.ok({
    text: text,
    url: taskUrl(conn.webRoot, taskId),
  });
}

Pebble.registerActionHandler(async function (request, respond) {
  try {
    var action = request && request.action;
    if (action !== 'create_reminder' && action !== 'create_vikunja_task') {
      respond.error('INVALID_REQUEST', 'Unsupported Vikunja action.');
      return;
    }

    var conn = await getConnection();
    if (!conn.configured) {
      respond.error('AUTH_REQUIRED', 'Configure Vikunja in plugin settings.');
      return;
    }

    await handleCreateAction(conn, request.args || {}, action === 'create_vikunja_task', respond);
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

async function resolveConfigCredentials(message) {
  var stored = getPreferences();
  var allowLocal = typeof message.allow_local_http === 'boolean'
    ? message.allow_local_http
    : stored.allowLocalHttp;
  var rawUrl = typeof message.url === 'string' && message.url.trim()
    ? message.url
    : stored.url;
  var parsed = normalizeServerUrl(rawUrl, allowLocal);
  if (!parsed.ok) {
    return { ok: false, stage: 'url', error: parsed.error };
  }

  var providedToken = typeof message.token === 'string' ? message.token.trim() : '';
  var token = providedToken;
  if (!token) {
    if (!sameStoredOrigin(parsed, stored)) {
      return {
        ok: false,
        stage: 'auth',
        error: 'Paste an API token for this server address (stored tokens are not reused across different origins).',
      };
    }
    token = await getApiToken();
  }
  if (!token) {
    return { ok: false, stage: 'auth', error: 'API token is required.' };
  }
  return { ok: true, parsed: parsed, token: token, stored: stored };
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
          auto_create_labels: conn.prefs.autoCreateLabels,
          assignees: conn.prefs.assignees,
        });
        return;
      }

      case 'test': {
        var creds = await resolveConfigCredentials(message || {});
        if (!creds.ok) {
          respond(creds);
          return;
        }
        var parsed = creds.parsed;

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

        var projResp = await fetchProjects(parsed.apiRoot, creds.token, MAX_PAGES);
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

      case 'load_users': {
        var userCreds = await resolveConfigCredentials(message || {});
        if (!userCreds.ok) {
          respond(userCreds);
          return;
        }
        var projectsResp = await fetchProjects(userCreds.parsed.apiRoot, userCreds.token, MAX_PAGES);
        if (!projectsResp.ok) {
          respond({
            ok: false,
            stage: 'projects',
            error: apiErrorMessage(projectsResp, 'Could not load projects to discover users (HTTP ' + projectsResp.status + ').'),
          });
          return;
        }
        var existingList = Array.isArray(message.existing_assignees)
          ? message.existing_assignees
          : userCreds.stored.assignees;
        var discovered = await discoverAllUsers(userCreds.parsed.apiRoot, userCreds.token, projectsResp.projects, existingList);
        if (!discovered.ok) {
          respond({
            ok: false,
            stage: 'users',
            error: apiErrorMessage(discovered, 'Could not load project users (HTTP ' + discovered.status + ').'),
          });
          return;
        }
        respond({ ok: true, users: discovered.users });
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
        var autoCreateLabels = message.auto_create_labels === true;
        var assigneesToSave = Array.isArray(message.assignees)
          ? sanitizeAssignees(message.assignees)
          : storedBeforeSave.assignees;

        await setApiToken(finalToken);
        setLocal(URL_KEY, parsedSave.webRoot);
        setLocal(ALLOW_LOCAL_HTTP_KEY, allowLocal ? 'true' : 'false');
        setLocal(DEFAULT_PROJECT_KEY, defaultProj);
        setLocal(AUTO_REMIND_KEY, autoRemind ? 'true' : 'false');
        setLocal(DEFAULT_PRIORITY_KEY, String(Math.floor(priority)));
        setLocal(AUTO_CREATE_LABELS_KEY, autoCreateLabels ? 'true' : 'false');
        setLocal(ASSIGNEES_KEY, assigneesToSave.length > 0 ? JSON.stringify(assigneesToSave) : '');

        refreshPluginSources();
        respond({
          ok: true,
          configured: true,
          ready: true,
          url: parsedSave.webRoot,
          assignees: assigneesToSave,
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
        setLocal(AUTO_CREATE_LABELS_KEY, '');
        setLocal(ASSIGNEES_KEY, '');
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
