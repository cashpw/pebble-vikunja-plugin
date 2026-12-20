// Plugin settings and secure credential storage helpers.

import { normalizeServerUrl } from './url.js';

export var TOKEN_KEY = 'vikunja_api_token';
export var URL_KEY = 'vikunja.server_url';
export var ALLOW_LOCAL_HTTP_KEY = 'vikunja.allow_local_http';
export var DEFAULT_PROJECT_KEY = 'vikunja.default_project_id';
export var AUTO_REMIND_KEY = 'vikunja.auto_remind';
export var DEFAULT_PRIORITY_KEY = 'vikunja.default_priority';
export var AUTO_CREATE_LABELS_KEY = 'vikunja.auto_create_labels';
export var ASSIGNEES_KEY = 'vikunja.assignees';
export var DEFAULT_ASSIGNEE_KEY = 'vikunja.default_assignee_id';

var MAX_STORED_ASSIGNEES = 100;
var MAX_ALIASES_PER_USER = 10;

export function getLocal(key) {
  try {
    return localStorage.getItem(key);
  } catch (e) {
    return null;
  }
}

export function setLocal(key, value) {
  try {
    if (value === null || value === undefined || value === '') {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, String(value));
    }
    return true;
  } catch (e) {
    return false;
  }
}

export async function getApiToken() {
  try {
    return String((await Pebble.secureStorage.getItem(TOKEN_KEY)) || '').trim();
  } catch (e) {
    return '';
  }
}

export async function setApiToken(token) {
  var clean = String(token || '').trim();
  if (!clean) {
    await Pebble.secureStorage.removeItem(TOKEN_KEY);
  } else {
    await Pebble.secureStorage.setItem(TOKEN_KEY, clean);
  }
}

export function sanitizeAssignees(list) {
  if (!Array.isArray(list)) return [];
  var byId = {};
  var result = [];
  for (var i = 0; i < list.length && result.length < MAX_STORED_ASSIGNEES; i += 1) {
    var item = list[i];
    if (!item || typeof item !== 'object') continue;
    var id = Number(item.id);
    if (!isFinite(id) || Math.floor(id) !== id || id <= 0) continue;
    if (byId[id]) continue;
    var username = typeof item.username === 'string' ? item.username.trim().slice(0, 80) : '';
    var name = typeof item.name === 'string' ? item.name.trim().slice(0, 80) : '';
    var rawAliases = Array.isArray(item.aliases)
      ? item.aliases
      : (typeof item.aliases === 'string' ? item.aliases.split(',') : []);
    var aliases = [];
    var seenAlias = {};
    for (var j = 0; j < rawAliases.length && aliases.length < MAX_ALIASES_PER_USER; j += 1) {
      var a = String(rawAliases[j] || '').trim().slice(0, 60);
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

export function getStoredAssignees() {
  var raw = getLocal(ASSIGNEES_KEY);
  if (!raw) return [];
  try {
    return sanitizeAssignees(JSON.parse(raw));
  } catch (e) {
    return [];
  }
}

export function getPreferences() {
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
  var defaultAssigneeId = String(getLocal(DEFAULT_ASSIGNEE_KEY) || '').trim();

  return {
    url: rawUrl,
    allowLocalHttp: allowLocalHttp,
    defaultProjectId: /^\d+$/.test(defaultProjectId) && Number(defaultProjectId) > 0 ? defaultProjectId : '',
    autoRemind: autoRemind,
    defaultPriority: defaultPriority,
    autoCreateLabels: autoCreateLabels,
    assignees: getStoredAssignees(),
    defaultAssigneeId: /^\d+$/.test(defaultAssigneeId) && Number(defaultAssigneeId) > 0 ? defaultAssigneeId : '',
  };
}

export async function getConnection() {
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

export function sameStoredServer(parsedTarget, storedPrefs) {
  if (!storedPrefs.url) return false;
  var storedParsed = normalizeServerUrl(storedPrefs.url, storedPrefs.allowLocalHttp);
  return storedParsed.ok && storedParsed.webRoot === parsedTarget.webRoot;
}

export async function clearAllSettings() {
  await setApiToken('');
  setLocal(URL_KEY, '');
  setLocal(ALLOW_LOCAL_HTTP_KEY, '');
  setLocal(DEFAULT_PROJECT_KEY, '');
  setLocal(AUTO_REMIND_KEY, '');
  setLocal(DEFAULT_PRIORITY_KEY, '');
  setLocal(AUTO_CREATE_LABELS_KEY, '');
  setLocal(ASSIGNEES_KEY, '');
  setLocal(DEFAULT_ASSIGNEE_KEY, '');
}
