const http = require('node:http');
const { randomBytes, createHash, createHmac, timingSafeEqual } = require('node:crypto');
const { readFileSync, mkdirSync, writeFileSync, linkSync, renameSync, unlinkSync } = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { WebSocket, WebSocketServer } = require('ws');
const { runSession, restoreUrl } = require('./session');
const { siteStorage } = require('./site-storage');

const loopback = new Set(['127.0.0.1', '[::1]', '::1', 'localhost']);
const authCookie = 'retrobrowse_session';
const loginLifetime = 365 * 24 * 60 * 60;
const digest = (value) => createHash('sha256').update(value).digest();
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/client.js', ['client.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
const csp = "default-src 'self'; img-src 'self' blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

function httpHost(req) {
  try {
    const url = new URL('http://' + req.headers.host);
    return url.host === req.headers.host || url.host + ':80' === req.headers.host ? url : null;
  } catch {
    return null;
  }
}

function sameOrigin(req, source = req.headers.origin) {
  try {
    const url = new URL(source);
    const defaultPort = url.protocol === 'https:' ? ':443' : ':80';
    return ['http:', 'https:'].includes(url.protocol) &&
      (url.host === req.headers.host || url.host + defaultPort === req.headers.host);
  } catch {
    return false;
  }
}

function signingKey(dataDir, password) {
  const filename = path.join(dataDir, 'login.key');
  const fingerprint = (secret) => createHmac('sha256', secret).update('password fingerprint\0').update(password).digest();
  let record;
  try {
    record = readFileSync(filename);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!password) return null;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }
  if (record && record.length !== 32 && record.length !== 64) {
    throw new Error('Invalid RetroBrowse login key in ' + dataDir);
  }
  let secret = record?.subarray(0, 32);
  if (record?.length !== 64 || !timingSafeEqual(record.subarray(32), fingerprint(secret))) {
    secret = randomBytes(32);
    const temporary = filename + '.' + randomBytes(8).toString('hex');
    writeFileSync(temporary, Buffer.concat([secret, fingerprint(secret)]), { mode: 0o600, flag: 'wx' });
    if (record) {
      try {
        renameSync(temporary, filename);
      } catch (error) {
        unlinkSync(temporary);
        throw error;
      }
    } else {
      try {
        linkSync(temporary, filename);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        return signingKey(dataDir, password);
      } finally {
        unlinkSync(temporary);
      }
    }
  }
  return password ? createHmac('sha256', secret).update('cookie signing\0').update(password).digest() : null;
}

function createBookmarkStore(dataDir) {
  const filename = path.join(dataDir, 'bookmarks.json');
  const limit = 100;
  const clients = new Set();
  const normalize = (value) => value === 'about:blank' ? null : restoreUrl(value);
  let entries = [];
  try {
    const saved = JSON.parse(readFileSync(filename, 'utf8'));
    if (!Array.isArray(saved)) throw new Error('Invalid RetroBrowse bookmarks file');
    for (const item of saved) {
      const url = normalize(item?.url);
      if (url && !entries.some((entry) => entry.url === url)) {
        entries.push({ url, title: typeof item.title === 'string' ? item.title.slice(0, 200) : '' });
      }
      if (entries.length >= limit) break;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const send = (ws) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'bookmarks', entries }));
  };
  function save(next) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const temporary = filename + '.' + randomBytes(8).toString('hex');
    writeFileSync(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
    try {
      renameSync(temporary, filename);
    } catch (error) {
      unlinkSync(temporary);
      throw error;
    }
    entries = next;
    for (const ws of clients) send(ws);
  }
  const has = (url) => entries.some((entry) => entry.url === url);
  return {
    subscribe(ws) {
      clients.add(ws);
      ws.once('close', () => clients.delete(ws));
      send(ws);
    },
    has,
    add(value, title) {
      const url = normalize(value);
      if (!url || has(url)) return true;
      if (entries.length >= limit) return false;
      save([...entries, { url, title: title.trim().slice(0, 200) }]);
      return true;
    },
    remove(url) {
      if (has(url)) save(entries.filter((entry) => entry.url !== url));
    },
  };
}

function startServer({
  host = '127.0.0.1', port = 8080, password = '', secureCookie = false,
  dataDir = path.join(__dirname, '.retrobrowse-data'),
  maxSessions = 2, dpr = 1, executablePath,
} = {}) {
  if (!loopback.has(host) && !password) {
    throw new Error('RETROBROWSE_PASSWORD is required for a non-loopback bind');
  }
  if (!Number.isInteger(maxSessions) || maxSessions < 1) {
    throw new Error('RETROBROWSE_MAX_SESSIONS must be a positive integer');
  }
  if (![1, 2].includes(dpr)) throw new Error('RETROBROWSE_DPR must be 1 or 2');
  const key = signingKey(dataDir, password);
  const bookmarks = createBookmarkStore(dataDir);
  const openSiteStorage = siteStorage(dataDir);
  const signature = (expires) => createHmac('sha256', key).update(expires).digest();
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const passwordHash = digest(password);
  const loginFailures = new Map();
  const authorized = (req) => !key || (req.headers.cookie || '').split(';').some((part) => {
    const prefix = authCookie + '=';
    const cookie = part.trim();
    if (!cookie.startsWith(prefix)) return false;
    const match = /^(\d{1,12})\.([a-f0-9]{64})$/.exec(cookie.slice(prefix.length));
    return match && Number(match[1]) > nowSeconds() &&
      timingSafeEqual(signature(match[1]), Buffer.from(match[2], 'hex'));
  });
  const renew = (res) => {
    if (!key) return;
    const expires = String(nowSeconds() + loginLifetime);
    const token = expires + '.' + signature(expires).toString('hex');
    res.setHeader('Set-Cookie', authCookie + '=' + token +
      '; Max-Age=' + loginLifetime + '; Path=/; HttpOnly; SameSite=Strict' +
      (secureCookie ? '; Secure' : ''));
  };
  const validHost = (req) => {
    const url = httpHost(req);
    return url && (password || loopback.has(url.hostname));
  };
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    const finish = (status, body = '') => res.writeHead(status).end(body);
    const renderLogin = (status, error) => {
      const template = readFileSync(path.join(__dirname, 'public', 'login.html'), 'utf8');
      const alert = error ? '<p class="login-error" role="alert">' + error + '</p>' : '';
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return finish(status, template.replace('<!-- login-error -->', alert));
    };
    if (!validHost(req)) return finish(403);
    if (req.method === 'POST' && req.url === '/login' && password) {
      if (!sameOrigin(req, req.headers.origin || req.headers.referer)) return finish(403);
      const chunks = [];
      let size = 0;
      try {
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 4096) return finish(413);
          chunks.push(chunk);
        }
      } catch {
        return;
      }
      const ip = req.socket.remoteAddress;
      const now = Date.now();
      const previous = loginFailures.get(ip);
      const failures = previous && now - previous.lastFailure < 15 * 60 * 1000 ? previous.count : 0;
      if (failures && previous.retryAt > now) {
        res.setHeader('Retry-After', Math.ceil((previous.retryAt - now) / 1000));
        return renderLogin(429, 'Too many sign-in attempts. Try again later.');
      }
      const submitted = new URLSearchParams(Buffer.concat(chunks).toString()).get('password') || '';
      if (!timingSafeEqual(digest(submitted), passwordHash)) {
        const count = failures + 1;
        const cooldown = count < 5 ? 0 : Math.min(300, 10 * 2 ** Math.min(count - 5, 5));
        loginFailures.delete(ip);
        loginFailures.set(ip, { count, lastFailure: now, retryAt: now + cooldown * 1000 });
        if (loginFailures.size > 2048) loginFailures.delete(loginFailures.keys().next().value);
        res.setHeader('Location', '/login?error=1');
        return finish(303);
      }
      loginFailures.delete(ip);
      renew(res);
      res.setHeader('Location', '/');
      return finish(303);
    }
    if (req.method !== 'GET') return finish(405);
    const pathname = req.url.split('?')[0];
    if (pathname === '/session-status') {
      if (!authorized(req)) return finish(401);
      renew(res);
      return finish(204);
    }
    if (pathname === '/login') {
      return renderLogin(200, req.url === '/login?error=1' ? 'Incorrect password. Try again.' : '');
    }
    if (pathname === '/') {
      if (!authorized(req)) {
        res.setHeader('Location', '/login');
        return finish(303);
      }
      renew(res);
    }
    const asset = assets.get(pathname);
    if (!asset) return finish(404);
    res.setHeader('Content-Type', asset[1]);
    finish(200, readFileSync(path.join(__dirname, 'public', asset[0])));
  });

  const wsServer = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });
  const sessions = new Set();
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/session' || !validHost(req) || !sameOrigin(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!authorized(req)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    wsServer.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => ws.terminate());
      if (sessions.size >= maxSessions) {
        ws.send(JSON.stringify({ type: 'error', message: 'Connection limit reached. Close another RetroBrowse window.' }));
        ws.close(1013);
        return;
      }
      let alive = true;
      const heartbeat = setInterval(() => {
        if (!alive) return ws.terminate();
        alive = false;
        ws.ping();
      }, 30000);
      ws.on('pong', () => { alive = true; });
      ws.once('close', () => clearInterval(heartbeat));
      bookmarks.subscribe(ws);
      const session = runSession(ws, dpr, () => chromium.launch({ executablePath, chromiumSandbox: true }), bookmarks,
        openSiteStorage());
      sessions.add(session);
      session.finally(() => sessions.delete(session));
    });
  });
  const close = async () => {
    for (const ws of wsServer.clients) ws.terminate();
    await Promise.all([...sessions, new Promise((resolve) => server.close(resolve))]);
    wsServer.close();
  };
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({ server, close }));
  });
}

if (require.main === module) {
  startServer({
    host: process.env.RETROBROWSE_HOST || '127.0.0.1',
    port: Number(process.env.PORT || 8080),
    password: process.env.RETROBROWSE_PASSWORD,
    dataDir: process.env.RETROBROWSE_DATA_DIR || undefined,
    secureCookie: process.env.RETROBROWSE_SECURE_COOKIE === '1',
    maxSessions: Number(process.env.RETROBROWSE_MAX_SESSIONS || 2),
    dpr: Number(process.env.RETROBROWSE_DPR || 1),
    executablePath: process.env.RETROBROWSE_CHROMIUM || undefined,
  }).then(({ server, close }) => {
    console.log('RetroBrowse listening on', server.address());
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { startServer };
