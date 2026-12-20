// Pebble action handlers: create_reminder and create_vikunja_task.

import {
  buildTaskPayload,
  hasArg,
  parseTaskFields,
  pickDefaultProjectId,
  resolveAssigneeQuery,
  resolveProjectByNameOrId,
} from '../resolvers.js';
import { getConnection } from '../storage.js';
import { taskUrl } from '../url.js';
import {
  attachAssignee,
  attachLabel,
  createLabel,
  createTask,
  fetchLabels,
  fetchProjects,
  fetchProjectUsers,
  MAX_PAGES,
  respondWithHttpError,
} from '../vikunja-client.js';

async function attachLabelsBestEffort(conn, taskId, requestedLabels) {
  var warnings = [];
  if (!requestedLabels || requestedLabels.length === 0) return warnings;

  var labelsResp = await fetchLabels(conn.apiRoot, conn.token, MAX_PAGES);
  if (!labelsResp.ok) {
    warnings.push(
      labelsResp.status === 403
        ? 'labels skipped (token lacks Labels: Read permission)'
        : 'labels skipped (could not load labels)'
    );
    return warnings;
  }

  var byTitle = {};
  for (var i = 0; i < labelsResp.labels.length; i += 1) {
    byTitle[labelsResp.labels[i].title.trim().toLowerCase()] = labelsResp.labels[i];
  }

  var seenAttached = {};
  var createForbidden = false;
  for (var j = 0; j < requestedLabels.length; j += 1) {
    var rawName = requestedLabels[j];
    var key = rawName.toLowerCase();
    var label = byTitle[key];

    if (!label && conn.prefs.autoCreateLabels) {
      if (createForbidden) {
        warnings.push('label "' + rawName + '" skipped (missing Labels: Create permission)');
        continue;
      }
      var createLbl = await createLabel(conn.apiRoot, conn.token, rawName);
      if (createLbl.ok && createLbl.json && typeof createLbl.json.id === 'number') {
        label = createLbl.json;
        byTitle[key] = label;
      } else if (createLbl.status === 403) {
        createForbidden = true;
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

    var attachResp = await attachLabel(conn.apiRoot, conn.token, taskId, label.id);
    if (!attachResp.ok) {
      if (attachResp.status === 403) {
        warnings.push('could not attach labels (missing Task Labels permission)');
        return warnings;
      }
      warnings.push('could not attach label "' + rawName + '"');
    }
  }
  return warnings;
}

async function attachAssigneesBestEffort(conn, projectId, taskId, requestedAssignees) {
  var warnings = [];
  if (!requestedAssignees || requestedAssignees.length === 0) return warnings;

  // Avoid an extra network round-trip if saved assignees already resolve every requested person.
  var needsLiveLookup = false;
  for (var c = 0; c < requestedAssignees.length; c += 1) {
    var preMatch = resolveAssigneeQuery(requestedAssignees[c], conn.prefs.assignees, []);
    if (!preMatch || !preMatch.ok) {
      needsLiveLookup = true;
      break;
    }
  }

  var liveUsers = [];
  var liveLookupForbidden = false;
  if (needsLiveLookup) {
    var liveResp = await fetchProjectUsers(conn.apiRoot, conn.token, projectId);
    if (liveResp.ok) {
      liveUsers = liveResp.users;
    } else if (liveResp.status === 403) {
      liveLookupForbidden = true;
    }
  }

  var seenUser = {};
  for (var i = 0; i < requestedAssignees.length; i += 1) {
    var rawQuery = requestedAssignees[i];
    var match = resolveAssigneeQuery(rawQuery, conn.prefs.assignees, liveUsers);
    if (!match || !match.ok) {
      if (liveLookupForbidden) {
        warnings.push('could not resolve assignee "' + rawQuery + '" (missing Project Users: Read permission)');
      } else {
        warnings.push(match ? match.reason : 'unknown assignee "' + rawQuery + '"');
      }
      continue;
    }
    if (seenUser[match.user.id]) continue;
    seenUser[match.user.id] = true;

    var assignResp = await attachAssignee(conn.apiRoot, conn.token, taskId, match.user.id);
    if (!assignResp.ok) {
      if (assignResp.status === 403) {
        warnings.push('could not assign task (missing Task Assignees permission)');
        return warnings;
      }
      warnings.push('could not assign "' + rawQuery + '"');
    }
  }
  return warnings;
}

async function resolveTargetProject(conn, args, isRich, respond) {
  if (!isRich && hasArg(args, 'instanceId')) {
    var rawInstance = String(args.instanceId).trim();
    if (!/^\d+$/.test(rawInstance) || Number(rawInstance) <= 0) {
      respond.error('INVALID_ARGS', 'instanceId must be a positive numeric Vikunja project ID.');
      return null;
    }
    return { id: Number(rawInstance), title: '' };
  }

  if (isRich && hasArg(args, 'project_name') && String(args.project_name).trim()) {
    var projList = await fetchProjects(conn.apiRoot, conn.token, MAX_PAGES);
    if (!projList.ok) {
      respondWithHttpError(projList, conn.host, conn.isLocal, respond, 'load projects');
      return null;
    }
    var resolved = resolveProjectByNameOrId(projList.projects, args.project_name);
    if (!resolved.ok) {
      respond.error('INVALID_ARGS', resolved.error);
      return null;
    }
    return { id: resolved.project.id, title: resolved.project.title.trim() };
  }

  if (conn.prefs.defaultProjectId) {
    return { id: Number(conn.prefs.defaultProjectId), title: '' };
  }

  var projectLookup = await fetchProjects(conn.apiRoot, conn.token, MAX_PAGES);
  if (!projectLookup.ok) {
    respondWithHttpError(projectLookup, conn.host, conn.isLocal, respond, 'resolve default project');
    return null;
  }
  var defaultId = pickDefaultProjectId(projectLookup.projects);
  if (!defaultId) {
    respond.error('PLUGIN_UNAVAILABLE', 'No active Vikunja projects were found for this account.');
    return null;
  }
  var matched = projectLookup.projects.find(function (p) { return p.id === defaultId; });
  return { id: defaultId, title: matched ? matched.title.trim() : '' };
}

async function executeCreate(conn, args, isRich, respond) {
  var parsed = parseTaskFields(args, isRich);
  if (!parsed.ok) {
    respond.error('INVALID_ARGS', parsed.error);
    return;
  }

  var project = await resolveTargetProject(conn, args, isRich, respond);
  if (!project) return;

  var payload = buildTaskPayload(parsed.fields, conn.prefs);
  var createResp = await createTask(conn.apiRoot, conn.token, project.id, payload);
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
  if (isRich && parsed.fields.labels.length > 0) {
    warnings = warnings.concat(await attachLabelsBestEffort(conn, taskId, parsed.fields.labels));
  }
  if (isRich && parsed.fields.assignees.length > 0) {
    warnings = warnings.concat(await attachAssigneesBestEffort(conn, project.id, taskId, parsed.fields.assignees));
  }

  // Point of no return: the task is already saved in Vikunja, so always respond.ok
  // with any non-fatal warnings rather than triggering an LLM retry that creates duplicates.
  var where = project.title ? ' in ' + project.title : ' in Vikunja';
  var text = 'Created "' + parsed.fields.title + '"' + where + '.';
  if (warnings.length > 0) {
    text += ' Note: ' + warnings.join('; ') + '.';
  }
  respond.ok({
    text: text,
    url: taskUrl(conn.webRoot, taskId),
  });
}

var ACTION_HANDLERS = {
  create_reminder: function (conn, args, respond) {
    return executeCreate(conn, args, false, respond);
  },
  create_vikunja_task: function (conn, args, respond) {
    return executeCreate(conn, args, true, respond);
  },
};

export function registerActions() {
  Pebble.registerActionHandler(async function (request, respond) {
    try {
      var handler = request && ACTION_HANDLERS[request.action];
      if (!handler) {
        respond.error('INVALID_REQUEST', 'Unsupported Vikunja action.');
        return;
      }

      var conn = await getConnection();
      if (!conn.configured) {
        respond.error('AUTH_REQUIRED', 'Configure Vikunja in plugin settings.');
        return;
      }

      await handler(conn, request.args || {}, respond);
    } catch (e) {
      console.error('Vikunja action handler failed: ' + (e && e.message ? e.message : 'unknown error'));
      respond.error('PLUGIN_UNAVAILABLE', 'Unexpected error creating Vikunja task.');
    }
  });
}
