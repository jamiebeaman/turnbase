'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { handleApi } = require('./api');
const { parseMultipart, parseContentTypeBoundary } = require('./multipart');
const {
  parseCookieHeader,
  serializeCookie,
  expiredCookie,
  createAuthState,
  SESSION_COOKIE,
  SESSION_MAX_AGE_SECONDS,
} = require('./auth');
const { resolveProfileRoot } = require('../core/paths');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const DEFAULT_PORT = 7777;
const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1MB is generous for anything this app sends as JSON
const MAX_MULTIPART_BODY_BYTES = 25 * 1024 * 1024; // Lore file uploads need real headroom

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/**
 * A browser can be made to send a request to localhost just by visiting any
 * page — that page's own JS can `fetch("http://127.0.0.1:7777/...")`
 * regardless of what site it's on ("DNS rebinding" / drive-by localhost
 * attacks). The Origin header on a cross-origin request always reflects the
 * *page's* origin, not wherever the request is aimed, so rejecting anything
 * but an absent or loopback Origin closes that off regardless of port, and
 * this check runs on every mutation regardless of content type. Together
 * with binding to 127.0.0.1 only (see serve() below), that's the app's
 * primary cross-origin defense — deliberately not more than that, since
 * this is a single-user local tool, not a hosted service.
 *
 * Login (see auth.js) adds a courtesy gate on top of this, not a
 * replacement for it: it stops the wrong profile from being edited by
 * mistake, but the SQLite files themselves are still plain-readable on
 * disk by anyone with local access, exactly as before there were profiles
 * at all. Real access control was never the goal.
 *
 * Content-Type is a secondary layer on top of that, not instead of it: a
 * plain HTML form can't set Content-Type: application/json at all, so
 * requiring JSON used to close the classic cross-origin-form-POST route as
 * well. Lore's file upload needs multipart/form-data though, and a form
 * *can* send that cross-origin — so for multipart specifically, the Origin
 * check above is what's actually doing the work; letting the content type
 * through doesn't reopen anything Origin wasn't already covering.
 */
function isSafeOrigin(originHeader) {
  if (!originHeader) return true;
  try {
    const { hostname } = new URL(originHeader);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  } catch {
    return false;
  }
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readRawBody(req, MAX_JSON_BODY_BYTES);
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw Object.assign(new Error('invalid JSON body'), { statusCode: 400 });
  }
}

async function readMultipartBody(req, rawContentType) {
  const boundary = parseContentTypeBoundary(rawContentType);
  if (!boundary) {
    throw Object.assign(new Error('missing multipart boundary'), { statusCode: 400 });
  }
  const raw = await readRawBody(req, MAX_MULTIPART_BODY_BYTES);
  return parseMultipart(raw, boundary);
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

/**
 * Serves a generated document (an invoice's rendered HTML) inline, not as
 * a download — unlike Lore's sendFile(), this is trusted, server-authored
 * content (escaped at render time in src/render/), meant to open directly
 * in the browser so the user can print it.
 */
function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

/**
 * Streams a lore file to the client. Always `attachment`, never `inline` —
 * this is arbitrary user-uploaded content served from the app's own
 * origin, so letting the browser render it in-place (an uploaded .html or
 * .svg, say) would be a self-XSS route in through the front door. Forcing
 * a download instead of a render means the declared Content-Type never
 * gets a chance to matter in a way that's exploitable, and `nosniff`
 * closes the gap where a browser might guess a *different*, still
 * dangerous type on its own.
 */
function sendFile(res, { absolutePath, mimeType, filename }) {
  return new Promise((resolve) => {
    fs.stat(absolutePath, (err, stat) => {
      if (err) {
        sendJson(res, 404, { error: 'file not found on disk' });
        resolve();
        return;
      }

      const safeAsciiName = (filename || 'download').replace(/[\r\n"\\]/g, '_');
      const encodedName = encodeURIComponent(filename || 'download');

      res.writeHead(200, {
        'Content-Type': mimeType || 'application/octet-stream',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="${safeAsciiName}"; filename*=UTF-8''${encodedName}`,
        'X-Content-Type-Options': 'nosniff',
      });
      const stream = fs.createReadStream(absolutePath);
      stream.pipe(res);
      stream.on('close', resolve);
      stream.on('error', resolve);
    });
  });
}

function serveStatic(req, res) {
  const requestedPath = decodeURIComponent(req.url.split('?')[0]);
  const relative = requestedPath === '/' ? 'index.html' : requestedPath.replace(/^\/+/, '');
  const resolved = path.normalize(path.join(PUBLIC_DIR, relative));

  // Path-traversal guard: reject anything that resolves outside public/.
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' }).end('forbidden');
    return;
  }

  fs.readFile(resolved, (err, contents) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }
    const ext = path.extname(resolved);
    res.writeHead(200, { 'Content-Type': STATIC_TYPES[ext] || 'application/octet-stream' });
    res.end(contents);
  });
}

const AUTH_ROUTES = new Set(['/api/auth/login', '/api/auth/logout', '/api/auth/session', '/api/profiles']);

/**
 * Handles the auth-specific routes — reachable without a session, since
 * they're how a session gets created in the first place. Returns true if
 * `pathname` was one of these routes (whether or not it actually matched a
 * method too — an unmatched method still gets a 405 here, not a fall-through
 * to handleApi), false otherwise so the caller proceeds to the normal
 * session-gated flow.
 */
async function handleAuthRoute(auth, req, res, url, body) {
  const { pathname } = url;
  if (!AUTH_ROUTES.has(pathname)) return false;

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    const token = await auth.login(body.profile, body.password);
    if (!token) {
      sendJson(res, 401, { error: 'wrong profile name or password' });
      return true;
    }
    res.setHeader('Set-Cookie', serializeCookie(SESSION_COOKIE, token, { maxAge: SESSION_MAX_AGE_SECONDS }));
    sendJson(res, 200, { profile: body.profile });
    return true;
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    auth.logout(parseCookieHeader(req.headers.cookie)[SESSION_COOKIE]);
    res.setHeader('Set-Cookie', expiredCookie(SESSION_COOKIE));
    sendJson(res, 200, { loggedOut: true });
    return true;
  }

  if (pathname === '/api/auth/session' && req.method === 'GET') {
    const profile = auth.verifySession(parseCookieHeader(req.headers.cookie)[SESSION_COOKIE]);
    if (!profile) {
      sendJson(res, 401, { error: 'not logged in' });
      return true;
    }
    sendJson(res, 200, { profile });
    return true;
  }

  if (pathname === '/api/profiles' && req.method === 'GET') {
    sendJson(res, 200, auth.listProfiles());
    return true;
  }

  if (pathname === '/api/profiles' && req.method === 'POST') {
    const created = await auth.createProfile({ name: body.name, password: body.password });
    sendJson(res, 201, created);
    return true;
  }

  sendJson(res, 405, { error: 'method not allowed' });
  return true;
}

/**
 * `auth`, when present, is a src/web/auth.js createAuthState() object — the
 * server requires a valid session on every /api/ route except the auth
 * routes themselves. When `auth` is absent, there's no gate at all: every
 * /api/ request goes straight through to handleApi(db, ...) exactly as
 * before profiles existed. That's not a feature flag, it's dependency
 * injection — "this server instance has no auth configured" is a real,
 * currently-shipping shape (every test in test/api.test.js et al. builds a
 * server this way, to exercise the core API surface without needing to log
 * in first).
 */
function createServer({ db, auth } = {}) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname.startsWith('/api/')) {
      const isMutation = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method);

      if (isMutation && !isSafeOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: 'cross-origin requests are not allowed' });
        return;
      }

      let body = {};
      let files = [];
      // A bodyless mutation (a plain DELETE, or any request sent with no
      // body at all) has no Content-Length and no Content-Type — nothing
      // to require or to parse. Content-Length "0" counts as bodyless too;
      // only a real, non-empty body needs its Content-Type checked.
      const contentLength = Number(req.headers['content-length'] || 0);
      const hasBody = isMutation && contentLength > 0;

      if (hasBody) {
        const rawContentType = req.headers['content-type'] || '';
        const contentType = rawContentType.toLowerCase();

        try {
          if (contentType.startsWith('application/json')) {
            body = await readJsonBody(req);
          } else if (contentType.startsWith('multipart/form-data')) {
            const parsed = await readMultipartBody(req, rawContentType);
            body = parsed.fields;
            files = parsed.files;
          } else {
            sendJson(res, 415, { error: 'expected Content-Type: application/json or multipart/form-data' });
            return;
          }
        } catch (err) {
          sendJson(res, err.statusCode || 400, { error: err.message });
          return;
        }
      }

      try {
        if (auth) {
          const handled = await handleAuthRoute(auth, req, res, url, body);
          if (handled) return;

          const profile = auth.verifySession(parseCookieHeader(req.headers.cookie)[SESSION_COOKIE]);
          if (!profile) {
            sendJson(res, 401, { error: 'not logged in' });
            return;
          }
        }

        const activeDb = auth ? auth.context.db : db;
        const result = handleApi(activeDb, {
          method: req.method,
          pathname: url.pathname,
          query: url.searchParams,
          body,
          files,
        });
        if (result.file) {
          await sendFile(res, result.file);
        } else if (result.html != null) {
          sendHtml(res, result.status, result.html);
        } else {
          sendJson(res, result.status, result.body);
        }
      } catch (err) {
        // Every TurnbaseError (see core/errors.js) carries the right HTTP
        // status; anything without one is a real bug, not bad input, so it
        // gets logged loudly server-side rather than just handed back as a
        // clean 400. There's no separate log file yet — stderr is it.
        if (!err.statusCode) console.error(err);
        sendJson(res, err.statusCode || 500, { error: err.message });
      }
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res);
      return;
    }

    res.writeHead(405, { 'Content-Type': 'text/plain' }).end('method not allowed');
  });
}

/**
 * Starts the server bound to 127.0.0.1 only — see isSafeOrigin() above for
 * why. Always wires up the real profile-based auth layer (unlike
 * createServer(), which leaves that to its caller) — `db` is the handle
 * already opened for whichever profile was active at process startup
 * (bin/turnbase.js's resolveActiveProfile()); auth.context takes ownership
 * of it from here and may replace it on a login that switches profiles.
 */
function serve(db, { port = DEFAULT_PORT, host = '127.0.0.1' } = {}) {
  const auth = createAuthState({ db, profileRoot: resolveProfileRoot() });
  const server = createServer({ db, auth });
  // A profile switch mid-process replaces auth.context.db with a new
  // handle — exposed here so a caller's shutdown path closes whichever db
  // is actually current, not whichever one it happened to open at startup.
  server.turnbaseAuth = auth;
  server.listen(port, host, () => {
    console.log(`Turnbase is running at http://${host}:${port}`);
  });
  return server;
}

module.exports = { createServer, serve, isSafeOrigin };
