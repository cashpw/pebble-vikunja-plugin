// Pebble data source handlers: reminders/configured and reminders/list.

import { getConnection } from '../storage.js';
import { projectUrl } from '../url.js';
import { fetchProjects, MAX_PAGES, respondWithHttpError } from '../vikunja-client.js';

export var REMINDER_SOURCES = ['reminders/list', 'reminders/configured'];
var PROJECT_REFRESH_MS = 15 * 60 * 1000;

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

export function registerSources() {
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
}
