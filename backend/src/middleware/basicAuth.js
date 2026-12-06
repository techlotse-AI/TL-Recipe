import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';

function hashValue(value) {
  return createHash('sha256').update(String(value)).digest();
}

function safeEqual(actual, expected) {
  return timingSafeEqual(hashValue(actual), hashValue(expected));
}

export function parseBasicAuthHeader(header = '') {
  const [scheme, encoded] = String(header).split(' ');
  if (scheme?.toLowerCase() !== 'basic' || !encoded) return null;

  try {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const separatorIndex = decoded.indexOf(':');
    if (separatorIndex < 0) return null;

    return {
      email: decoded.slice(0, separatorIndex),
      password: decoded.slice(separatorIndex + 1)
    };
  } catch {
    return null;
  }
}

export function isProtectedApiRequest(req) {
  const method = String(req.method || 'GET').toUpperCase();
  const path = String(req.path || req.url || '').split('?')[0];
  const mutates = !['GET', 'HEAD', 'OPTIONS'].includes(method);

  if (path.startsWith('/api/settings')) return true;
  if (path.startsWith('/api/imports')) return true;
  if (path.startsWith('/api/backups')) return true;
  if (path.startsWith('/api/recipes')) return mutates;
  if (path.startsWith('/api/tags')) return mutates;
  return false;
}

export function validBasicCredentials(credentials) {
  if (!credentials) return false;
  return (
    safeEqual(credentials.email, config.basicAuth.email) &&
    safeEqual(credentials.password, config.basicAuth.password)
  );
}

// Failed-login throttle. Basic Auth has no lockout of its own, so without this
// the password can be guessed at network speed. Counted per client address;
// once the limit is hit, credentials from that address are ignored until the
// window passes.
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_CLIENTS = 10000;

export function createFailureLimiter({ max = MAX_FAILURES, windowMs = FAILURE_WINDOW_MS, now = Date.now } = {}) {
  const failures = new Map();

  function current(key) {
    const entry = failures.get(key);
    if (!entry) return null;
    if (entry.resetAt <= now()) {
      failures.delete(key);
      return null;
    }
    return entry;
  }

  return {
    retryAfterSeconds(key) {
      const entry = current(key);
      if (!entry || entry.count < max) return 0;
      return Math.max(1, Math.ceil((entry.resetAt - now()) / 1000));
    },
    recordFailure(key) {
      const entry = current(key);
      if (entry) {
        entry.count += 1;
        return;
      }
      if (failures.size >= MAX_TRACKED_CLIENTS) {
        for (const [storedKey, stored] of failures) {
          if (stored.resetAt <= now()) failures.delete(storedKey);
        }
        if (failures.size >= MAX_TRACKED_CLIENTS) failures.delete(failures.keys().next().value);
      }
      failures.set(key, { count: 1, resetAt: now() + windowMs });
    }
  };
}

const loginFailures = createFailureLimiter();

function clientKey(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

// Runs for every request. Protected routes need valid credentials; public
// routes pass through, but valid credentials still mark the request as
// authenticated (req.isAuthenticated) so read routes can return the full record.
export function createBasicAuthMiddleware(limiter = loginFailures) {
  return function requireBasicAuth(req, res, next) {
    const protectedRequest = isProtectedApiRequest(req);
    const credentials = parseBasicAuthHeader(req.headers.authorization);
    const key = clientKey(req);
    req.isAuthenticated = false;

    if (credentials) {
      const retryAfter = limiter.retryAfterSeconds(key);
      if (retryAfter > 0) {
        if (protectedRequest) {
          res.setHeader('Retry-After', String(retryAfter));
          res.status(429).json({
            error: { message: 'Too many failed login attempts. Try again later.' }
          });
          return;
        }
      } else if (validBasicCredentials(credentials)) {
        req.isAuthenticated = true;
      } else {
        limiter.recordFailure(key);
      }
    }

    if (!protectedRequest || req.isAuthenticated) {
      next();
      return;
    }

    res.setHeader('WWW-Authenticate', `Basic realm="${config.basicAuth.realm}", charset="UTF-8"`);
    res.status(401).json({
      error: {
        message: 'Authentication required'
      }
    });
  };
}

export const requireBasicAuth = createBasicAuthMiddleware();
