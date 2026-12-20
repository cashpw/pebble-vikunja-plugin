// Pebble config page message handlers: permissions, status, test, load_users, save, forget.

import {
  ALLOW_LOCAL_HTTP_KEY,
  ASSIGNEES_KEY,
  AUTO_CREATE_LABELS_KEY,
  AUTO_REMIND_KEY,
  clearAllSettings,
  DEFAULT_ASSIGNEE_KEY,
  DEFAULT_PRIORITY_KEY,
  DEFAULT_PROJECT_KEY,
  getApiToken,
  getConnection,
  getPreferences,
  sameStoredServer,
  sanitizeAssignees,
  setApiToken,
  setLocal,
  URL_KEY,
} from '../storage.js';
import { normalizeServerUrl } from '../url.js';
import {
  apiErrorMessage,
  classifyHttpError,
  discoverAllUsers,
  fetchInfo,
  fetchProjects,
  MAX_PAGES,
} from '../vikunja-client.js';
import { REMINDER_SOURCES } from './sources.js';

function refreshPluginSources() {
  if (typeof Pebble !== 'undefined' && typeof Pebble.refreshSources === 'function') {
    Pebble.refreshSources(REMINDER_SOURCES);
  }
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

async function resolveConfigCredentials(message, requireExplicitUrl) {
  var stored = getPreferences();
  var allowLocal = typeof message.allow_local_http === 'boolean'
    ? message.allow_local_http
    : stored.allowLocalHttp;
  var rawUrl = requireExplicitUrl
    ? message.url
    : (typeof message.url === 'string' && message.url.trim() ? message.url : stored.url);

  var parsed = normalizeServerUrl(rawUrl, allowLocal);
  if (!parsed.ok) {
    return { ok: false, stage: 'url', error: parsed.error };
  }

  var sameServer = sameStoredServer(parsed, stored);
  var providedToken = typeof message.token === 'string' ? message.token.trim() : '';
  var token = providedToken;
  if (!token) {
    if (!sameServer) {
      return {
        ok: false,
        stage: 'auth',
        error: 'Paste an API token for this server address (stored tokens are not reused across different servers).',
      };
    }
    token = await getApiToken();
  }
  if (!token) {
    return { ok: false, stage: 'auth', error: 'API token is required.' };
  }

  return {
    ok: true,
    parsed: parsed,
    token: token,
    allowLocal: allowLocal,
    sameServer: sameServer,
    stored: stored,
  };
}

export function registerConfig() {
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
            default_assignee_id: conn.prefs.defaultAssigneeId,
          });
          return;
        }

        case 'test': {
          var creds = await resolveConfigCredentials(message || {}, false);
          if (!creds.ok) {
            respond(creds);
            return;
          }
          var parsed = creds.parsed;

          var infoResp = await fetchInfo(parsed.apiRoot);
          if (!infoResp.ok) {
            var infoErr = classifyHttpError(infoResp, parsed.host, parsed.isLocal, 'reach Vikunja /api/v1/info');
            respond({ ok: false, stage: 'info', error: infoErr.message });
            return;
          }

          var projResp = await fetchProjects(parsed.apiRoot, creds.token, MAX_PAGES);
          if (!projResp.ok) {
            var projErr = classifyHttpError(projResp, parsed.host, parsed.isLocal, 'load projects');
            respond({ ok: false, stage: 'projects', error: projErr.message });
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
          var userCreds = await resolveConfigCredentials(message || {}, false);
          if (!userCreds.ok) {
            respond(userCreds);
            return;
          }
          var projectsResp = await fetchProjects(userCreds.parsed.apiRoot, userCreds.token, MAX_PAGES);
          if (!projectsResp.ok) {
            var pErr = classifyHttpError(projectsResp, userCreds.parsed.host, userCreds.parsed.isLocal, 'load projects');
            respond({ ok: false, stage: 'projects', error: pErr.message });
            return;
          }
          // Only merge previous aliases when targeting the same Vikunja server.
          var existingList = userCreds.sameServer
            ? (Array.isArray(message.existing_assignees) ? message.existing_assignees : userCreds.stored.assignees)
            : [];
          var discovered = await discoverAllUsers(
            userCreds.parsed.apiRoot,
            userCreds.token,
            projectsResp.projects,
            existingList
          );
          if (!discovered.ok) {
            var uErr = classifyHttpError(discovered, userCreds.parsed.host, userCreds.parsed.isLocal, 'load project users');
            respond({ ok: false, stage: 'users', error: apiErrorMessage(discovered, uErr.message) });
            return;
          }
          respond({ ok: true, users: discovered.users, truncated: discovered.truncated });
          return;
        }

        case 'save': {
          var saveCreds = await resolveConfigCredentials(message || {}, true);
          if (!saveCreds.ok) {
            respond({ ok: false, error: saveCreds.error });
            return;
          }

          var defaultProj = String(message.default_project_id || '').trim();
          if (defaultProj && (!/^\d+$/.test(defaultProj) || Number(defaultProj) <= 0)) {
            respond({ ok: false, error: 'Invalid default project ID.' });
            return;
          }

          var defaultAssignee = String(message.default_assignee_id || '').trim();
          if (defaultAssignee && (!/^\d+$/.test(defaultAssignee) || Number(defaultAssignee) <= 0)) {
            respond({ ok: false, error: 'Invalid default assignee ID.' });
            return;
          }

          var autoRemind = message.auto_remind !== false;
          var priority = Number(message.default_priority || 0);
          if (!isFinite(priority) || priority < 0 || priority > 5) {
            priority = 0;
          }
          var autoCreateLabels = message.auto_create_labels === true;

          // Clear stale project/assignees only when switching from a previously saved server to a different one.
          var switchingServer = Boolean(saveCreds.stored.url) && !saveCreds.sameServer;
          var assigneesToSave = [];
          if (!switchingServer) {
            assigneesToSave = Array.isArray(message.assignees)
              ? sanitizeAssignees(message.assignees)
              : saveCreds.stored.assignees;
          }
          var savedDefaultAssignee = switchingServer ? '' : defaultAssignee;

          await setApiToken(saveCreds.token);
          setLocal(URL_KEY, saveCreds.parsed.webRoot);
          setLocal(ALLOW_LOCAL_HTTP_KEY, saveCreds.allowLocal ? 'true' : 'false');
          setLocal(DEFAULT_PROJECT_KEY, switchingServer ? '' : defaultProj);
          setLocal(AUTO_REMIND_KEY, autoRemind ? 'true' : 'false');
          setLocal(DEFAULT_PRIORITY_KEY, String(Math.floor(priority)));
          setLocal(AUTO_CREATE_LABELS_KEY, autoCreateLabels ? 'true' : 'false');
          setLocal(ASSIGNEES_KEY, assigneesToSave.length > 0 ? JSON.stringify(assigneesToSave) : '');
          setLocal(DEFAULT_ASSIGNEE_KEY, savedDefaultAssignee);

          refreshPluginSources();
          respond({
            ok: true,
            configured: true,
            ready: true,
            url: saveCreds.parsed.webRoot,
            assignees: assigneesToSave,
            default_assignee_id: savedDefaultAssignee,
          });
          return;
        }

        case 'forget': {
          await clearAllSettings();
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
}
