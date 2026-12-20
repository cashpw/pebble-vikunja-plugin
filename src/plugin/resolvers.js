// Pure domain parsers, resolvers, and Vikunja task payload builders.

export var MAX_NOTIFY_BEFORE_MS = 2147483647;  // ~24.8 days (fits 32-bit Int in AgentNenya)
export var MAX_REPEAT_DAYS = 3650;             // ~10 years
export var MAX_REPEAT_HOURS = 87600;           // ~10 years
export var MAX_ITEMS_PER_ARRAY = 10;

export function hasArg(args, key) {
  return Object.prototype.hasOwnProperty.call(args, key) &&
    args[key] !== undefined && args[key] !== null;
}

export function validPositiveInt(value, max) {
  return typeof value === 'number' && isFinite(value) &&
    Math.floor(value) === value && value >= 1 &&
    (max === undefined || value <= max);
}

export function validWholeMilliseconds(value) {
  return typeof value === 'number' && isFinite(value) &&
    Math.floor(value) === value && value >= 0 && value <= MAX_NOTIFY_BEFORE_MS;
}

/**
 * Parse RFC3339 timestamps. When allowNaiveLocal is true (used by create_vikunja_task),
 * also accepts naive local wall-clock 'YYYY-MM-DDTHH:MM:SS' and converts using the phone's
 * local timezone so LLMs never have to guess UTC offsets or mistakenly append 'Z'.
 */
export function parseDueIso(value, allowNaiveLocal) {
  var match = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))?$/.exec(value);
  if (!match) return null;

  var hasZone = match[8] !== undefined || match[9] !== undefined;
  if (!hasZone && !allowNaiveLocal) return null;

  var year = Number(match[1]);
  var month = Number(match[2]);
  var day = Number(match[3]);
  var hour = Number(match[4]);
  var minute = Number(match[5]);
  var second = Number(match[6]);
  var ms = match[7] ? Number((match[7] + '000').slice(0, 3)) : 0;
  var offsetHour = match[10] === undefined ? 0 : Number(match[10]);
  var offsetMinute = match[11] === undefined ? 0 : Number(match[11]);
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

  var date = hasZone
    ? new Date(value)
    : new Date(year, month - 1, day, hour, minute, second, ms);
  if (isNaN(date.getTime())) return null;
  return date.toISOString();
}

export function pickDefaultProjectId(projects) {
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

export function resolveProjectByNameOrId(projects, query) {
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
  var exact = [];
  var prefix = [];
  var substring = [];

  for (var j = 0; j < projects.length; j += 1) {
    var titleLower = projects[j].title.trim().toLowerCase();
    if (titleLower === lower) {
      exact.push(projects[j]);
    } else if (titleLower.indexOf(lower) === 0) {
      prefix.push(projects[j]);
    } else if (titleLower.indexOf(lower) !== -1) {
      substring.push(projects[j]);
    }
  }

  if (exact.length === 1) return { ok: true, project: exact[0] };
  if (exact.length > 1) {
    return {
      ok: false,
      error: 'Multiple projects named "' + raw + '" exist (IDs: ' +
        exact.map(function (p) { return '#' + p.id; }).join(', ') + '). Specify the numeric project ID.',
    };
  }
  if (prefix.length === 1) return { ok: true, project: prefix[0] };
  if (prefix.length > 1) {
    return {
      ok: false,
      error: 'Ambiguous project "' + raw + '". Matches: ' +
        prefix.map(function (p) { return p.title.trim(); }).join(', ') + '.',
    };
  }
  if (substring.length === 1) return { ok: true, project: substring[0] };
  if (substring.length > 1) {
    return {
      ok: false,
      error: 'Ambiguous project "' + raw + '". Matches: ' +
        substring.map(function (p) { return p.title.trim(); }).join(', ') + '.',
    };
  }

  var names = projects.slice(0, 10).map(function (p) { return p.title.trim(); }).join(', ');
  return { ok: false, error: 'Unknown project "' + raw + '". Available projects: ' + (names || 'none') + '.' };
}

function mergeAssigneePools(savedAssignees, liveUsers) {
  var byId = {};
  var pool = [];
  var saved = savedAssignees || [];
  var live = liveUsers || [];

  for (var i = 0; i < saved.length; i += 1) {
    var s = saved[i];
    if (!s || !s.id) continue;
    byId[s.id] = {
      id: s.id,
      username: s.username || '',
      name: s.name || '',
      aliases: Array.isArray(s.aliases) ? s.aliases.slice() : [],
    };
    pool.push(byId[s.id]);
  }
  for (var j = 0; j < live.length; j += 1) {
    var l = live[j];
    if (!l || !l.id) continue;
    if (byId[l.id]) {
      if (l.username) byId[l.id].username = l.username;
      if (l.name) byId[l.id].name = l.name;
    } else {
      byId[l.id] = {
        id: l.id,
        username: l.username || '',
        name: l.name || '',
        aliases: [],
      };
      pool.push(byId[l.id]);
    }
  }
  return pool;
}

export function resolveAssigneeQuery(query, savedAssignees, liveUsers) {
  var raw = String(query || '').trim();
  var lower = raw.toLowerCase();
  if (!lower) return null;

  var pool = mergeAssigneePools(savedAssignees, liveUsers);
  var aliasMatches = [];
  var exactMatches = [];
  var firstNameMatches = [];

  for (var i = 0; i < pool.length; i += 1) {
    var user = pool[i];
    var aliases = user.aliases || [];
    var matchedAlias = false;
    for (var a = 0; a < aliases.length; a += 1) {
      if (String(aliases[a] || '').trim().toLowerCase() === lower) {
        matchedAlias = true;
        break;
      }
    }
    if (matchedAlias) {
      aliasMatches.push(user);
      continue;
    }

    var username = String(user.username || '').trim().toLowerCase();
    var fullName = String(user.name || '').trim().toLowerCase();
    if ((username && username === lower) || (fullName && fullName === lower)) {
      exactMatches.push(user);
      continue;
    }

    var firstName = fullName ? fullName.split(/\s+/)[0] : '';
    if (firstName && firstName === lower) {
      firstNameMatches.push(user);
    }
  }

  // Tiered precedence: explicit user-configured alias > exact username/full name > first name.
  var tiers = [aliasMatches, exactMatches, firstNameMatches];
  for (var t = 0; t < tiers.length; t += 1) {
    if (tiers[t].length === 1) return { ok: true, user: tiers[t][0] };
    if (tiers[t].length > 1) return { ok: false, reason: 'ambiguous assignee "' + raw + '"' };
  }
  return { ok: false, reason: 'unknown assignee "' + raw + '"' };
}

function validateStringArray(value, fieldName) {
  if (!Array.isArray(value)) {
    return { ok: false, error: fieldName + ' must be an array of strings.' };
  }
  if (value.length > MAX_ITEMS_PER_ARRAY) {
    return { ok: false, error: fieldName + ' supports at most ' + MAX_ITEMS_PER_ARRAY + ' items.' };
  }
  var clean = [];
  for (var i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== 'string') {
      return { ok: false, error: fieldName + ' entries must be strings.' };
    }
    var trimmed = value[i].trim();
    if (trimmed) clean.push(trimmed);
  }
  return { ok: true, values: clean };
}

export function parseTaskFields(args, allowRich) {
  var title = typeof args.title === 'string' ? args.title.trim() : '';
  if (!title) {
    return { ok: false, error: 'title must not be empty.' };
  }

  var dueIsoUtc = null;
  if (hasArg(args, 'due_iso')) {
    if (typeof args.due_iso !== 'string' || !args.due_iso) {
      return { ok: false, error: 'due_iso must be a valid date-time.' };
    }
    dueIsoUtc = parseDueIso(args.due_iso, allowRich);
    if (!dueIsoUtc) {
      return {
        ok: false,
        error: allowRich
          ? 'due_iso must be local YYYY-MM-DDTHH:MM:SS or RFC3339 with a numeric UTC offset.'
          : 'due_iso must be a valid absolute RFC3339 date-time with Z or a numeric offset.',
      };
    }
  }

  var hasNotifyBefore = hasArg(args, 'notify_before_ms');
  if (hasNotifyBefore && !validWholeMilliseconds(args.notify_before_ms)) {
    return { ok: false, error: 'notify_before_ms must be a non-negative integer within 365 days.' };
  }

  var parsed = {
    title: title,
    description: '',
    dueIsoUtc: dueIsoUtc,
    hasNotifyBefore: hasNotifyBefore,
    notifyBeforeMs: hasNotifyBefore ? args.notify_before_ms : 0,
    hasPriority: false,
    priority: 0,
    repeatMonthly: false,
    repeatAfterSec: 0,
    repeatFrom: 'due_date',
    labels: [],
    assignees: [],
  };

  if (!allowRich) {
    return { ok: true, fields: parsed };
  }

  if (hasArg(args, 'description')) {
    if (typeof args.description !== 'string') {
      return { ok: false, error: 'description must be a string.' };
    }
    parsed.description = args.description.trim();
  }

  if (hasArg(args, 'priority')) {
    if (typeof args.priority !== 'number' || !isFinite(args.priority) ||
        Math.floor(args.priority) !== args.priority || args.priority < 0 || args.priority > 5) {
      return { ok: false, error: 'priority must be an integer between 0 and 5.' };
    }
    parsed.hasPriority = true;
    parsed.priority = args.priority;
  }

  var hasDays = hasArg(args, 'repeat_every_days');
  var hasHours = hasArg(args, 'repeat_every_hours');
  var hasMonthly = hasArg(args, 'repeat_monthly') && args.repeat_monthly === true;
  if (hasArg(args, 'repeat_monthly') && typeof args.repeat_monthly !== 'boolean') {
    return { ok: false, error: 'repeat_monthly must be a boolean.' };
  }

  var repeatModesCount = (hasDays ? 1 : 0) + (hasHours ? 1 : 0) + (hasMonthly ? 1 : 0);
  if (repeatModesCount > 1) {
    return { ok: false, error: 'Specify only one of repeat_every_days, repeat_every_hours, or repeat_monthly.' };
  }
  if (repeatModesCount > 0 && !dueIsoUtc) {
    return { ok: false, error: 'due_iso is required when creating a recurring task.' };
  }

  if (hasDays) {
    if (!validPositiveInt(args.repeat_every_days, MAX_REPEAT_DAYS)) {
      return { ok: false, error: 'repeat_every_days must be an integer between 1 and ' + MAX_REPEAT_DAYS + '.' };
    }
    parsed.repeatAfterSec = args.repeat_every_days * 86400;
  } else if (hasHours) {
    if (!validPositiveInt(args.repeat_every_hours, MAX_REPEAT_HOURS)) {
      return { ok: false, error: 'repeat_every_hours must be an integer between 1 and ' + MAX_REPEAT_HOURS + '.' };
    }
    parsed.repeatAfterSec = args.repeat_every_hours * 3600;
  } else if (hasMonthly) {
    parsed.repeatMonthly = true;
  }

  if (hasArg(args, 'repeat_from')) {
    if (args.repeat_from !== 'due_date' && args.repeat_from !== 'completion') {
      return { ok: false, error: 'repeat_from must be "due_date" or "completion".' };
    }
    if (parsed.repeatMonthly && args.repeat_from === 'completion') {
      return { ok: false, error: 'repeat_from="completion" cannot be combined with repeat_monthly.' };
    }
    parsed.repeatFrom = args.repeat_from;
  }

  if (hasArg(args, 'labels')) {
    var labelsCheck = validateStringArray(args.labels, 'labels');
    if (!labelsCheck.ok) return labelsCheck;
    parsed.labels = labelsCheck.values;
  }

  if (hasArg(args, 'assignees')) {
    var assigneesCheck = validateStringArray(args.assignees, 'assignees');
    if (!assigneesCheck.ok) return assigneesCheck;
    parsed.assignees = assigneesCheck.values;
  }

  return { ok: true, fields: parsed };
}

export function buildTaskPayload(fields, prefs) {
  var task = { title: fields.title };
  if (fields.description) {
    task.description = fields.description;
  }
  if (fields.dueIsoUtc) {
    task.due_date = fields.dueIsoUtc;
    if (fields.hasNotifyBefore || prefs.autoRemind) {
      var leadSec = fields.hasNotifyBefore ? Math.round(fields.notifyBeforeMs / 1000) : 0;
      // Vikunja uses Go's zero-date sentinel when relative_to is set, and negative
      // relative_period (in seconds) for reminders before the anchor date.
      task.reminders = [{
        reminder: '0001-01-01T00:00:00Z',
        relative_period: leadSec > 0 ? -leadSec : 0,
        relative_to: 'due_date',
      }];
    }
  }
  var priority = fields.hasPriority ? fields.priority : prefs.defaultPriority;
  if (priority > 0) {
    task.priority = priority;
  }
  if (fields.repeatMonthly) {
    // Vikunja repeat_mode 1 = same calendar day every month (ignores repeat_after).
    task.repeat_mode = 1;
  } else if (fields.repeatAfterSec > 0) {
    task.repeat_after = fields.repeatAfterSec;
    task.repeat_mode = fields.repeatFrom === 'completion' ? 2 : 0;
  }
  return task;
}

export function normalizeZeroDate(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (value.indexOf('0001-01-01') === 0) return null;
  var ms = Date.parse(value);
  if (isNaN(ms)) return null;
  var d = new Date(ms);
  if (d.getUTCFullYear() <= 1) return null;
  return d.toISOString();
}

export function filterTasks(tasks, opts) {
  var o = opts || {};
  var dueBeforeMs = o.dueBeforeIso ? Date.parse(o.dueBeforeIso) : null;
  var dueAfterMs = o.dueAfterIso ? Date.parse(o.dueAfterIso) : null;
  var labelLower = o.label ? String(o.label).trim().toLowerCase() : '';
  var minPriority = typeof o.minPriority === 'number' ? o.minPriority : 0;
  var includeDone = o.includeDone === true;

  var filtered = [];
  for (var i = 0; i < tasks.length; i += 1) {
    var t = tasks[i];
    if (!includeDone && t.done === true) continue;
    var dueIso = normalizeZeroDate(t.due_date);
    var dueMs = dueIso ? Date.parse(dueIso) : null;
    if (dueBeforeMs !== null && (dueMs === null || dueMs > dueBeforeMs)) continue;
    if (dueAfterMs !== null && (dueMs === null || dueMs < dueAfterMs)) continue;
    if (minPriority > 0 && Number(t.priority || 0) < minPriority) continue;
    if (labelLower) {
      var taskLabels = Array.isArray(t.labels) ? t.labels : [];
      var hasLabel = false;
      for (var j = 0; j < taskLabels.length; j += 1) {
        if (String((taskLabels[j] && taskLabels[j].title) || '').trim().toLowerCase() === labelLower) {
          hasLabel = true;
          break;
        }
      }
      if (!hasLabel) continue;
    }
    filtered.push({ task: t, dueIso: dueIso, dueMs: dueMs });
  }

  // Sort dated tasks chronologically first, then undated tasks by ID.
  filtered.sort(function (a, b) {
    if (a.dueMs !== null && b.dueMs !== null) return a.dueMs - b.dueMs;
    if (a.dueMs !== null) return -1;
    if (b.dueMs !== null) return 1;
    return a.task.id - b.task.id;
  });

  var limit = o.limit || 10;
  return {
    total: filtered.length,
    items: filtered.slice(0, limit),
  };
}

export function formatTaskListSummary(result, projectNamesById) {
  if (result.items.length === 0) {
    return 'No matching Vikunja tasks found.';
  }
  var lines = result.items.map(function (entry) {
    var t = entry.task;
    var parts = ['[#' + t.id + '] ' + t.title.trim()];
    var projName = projectNamesById && projectNamesById[t.project_id];
    if (projName) parts.push('(' + projName + ')');
    if (entry.dueIso) parts.push('due ' + entry.dueIso);
    if (Number(t.priority || 0) > 0) parts.push('P' + t.priority);
    if (t.done === true) parts.push('[done]');
    return parts.join(' ');
  });
  var header = result.total > result.items.length
    ? 'Showing ' + result.items.length + ' of ' + result.total + ' matching tasks:'
    : 'Found ' + result.items.length + ' task' + (result.items.length === 1 ? ':' : 's:');
  return header + '\n' + lines.join('\n');
}

export function matchTaskByTitle(tasks, query) {
  var raw = String(query || '').trim();
  var lower = raw.toLowerCase();
  if (!lower) return { ok: false, candidates: [] };

  var exact = [];
  var prefix = [];
  var substring = [];

  for (var i = 0; i < tasks.length; i += 1) {
    var t = tasks[i];
    if (t.done === true) continue;
    var titleLower = String(t.title || '').trim().toLowerCase();
    if (titleLower === lower) exact.push(t);
    else if (titleLower.indexOf(lower) === 0) prefix.push(t);
    else if (titleLower.indexOf(lower) !== -1) substring.push(t);
  }

  var tiers = [exact, prefix, substring];
  for (var k = 0; k < tiers.length; k += 1) {
    if (tiers[k].length === 1) return { ok: true, task: tiers[k][0] };
    if (tiers[k].length > 1) return { ok: false, ambiguous: true, candidates: tiers[k].slice(0, 5) };
  }
  return { ok: false, ambiguous: false, candidates: [] };
}
