// URL normalization and local-network host validation for self-hosted Vikunja instances.

export function isLocalHostname(hostname) {
  var host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1') return true;
  if (/\.local$|\.lan$|\.home$|\.internal$|\.ts\.net$/.test(host)) return true;

  // Reject leading zeros on IPv4 octets (e.g. 010.0.0.1) so decimal parsing never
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

export function normalizeServerUrl(rawUrl, allowLocalHttp) {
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

export function projectUrl(webRoot, projectId) {
  return webRoot + '/projects/' + encodeURIComponent(String(projectId));
}

export function taskUrl(webRoot, taskId) {
  return webRoot + '/tasks/' + encodeURIComponent(String(taskId));
}
