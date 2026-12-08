import { isIP } from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { URL, pathToFileURL } from 'node:url';

const MAX_CLIENTS = 50;
const MAX_AUTH_CODES = 50;
const MAX_ACCESS_TOKENS = 50;
const MAX_CSRF_TOKENS = 100;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const CSRF_TTL_MS = 10 * 60 * 1000;
const ACCESS_TOKEN_TTL_HOURS = 8;
const ACCESS_TOKEN_TTL_MS = ACCESS_TOKEN_TTL_HOURS * 60 * 60 * 1000;
const RATE_WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILED_AUTH = 10;

function safeEqual(a = '', b = '') {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, HEAD, OPTIONS',
  'access-control-allow-headers': 'Authorization, Content-Type, Mcp-Session-Id, Last-Event-ID, MCP-Protocol-Version',
  'access-control-expose-headers': 'Mcp-Session-Id, WWW-Authenticate, MCP-Protocol-Version',
};

function getClientKey(req, trustProxy) {
  const ip = trustProxy && req.headers['cf-connecting-ip'];
  return (ip && isIP(ip) ? ip : req.socket.remoteAddress) || 'unknown';
}

function getOrigin(req, listenPort, trustProxy, publicOrigin = '') {
  const host = (req.headers.host || '').toLowerCase();
  if (trustProxy) {
    if (publicOrigin) {
      const publicHost = new URL(publicOrigin).host.toLowerCase();
      if (host === publicHost) return publicOrigin;
    }
    if (/^[a-z0-9-]+\.trycloudflare\.com$/i.test(host)) {
      return `https://${host}`;
    }
  }
  return `http://127.0.0.1:${listenPort}`;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
  }
  return out;
}

function readBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...CORS_HEADERS,
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}

function pruneMap(map, maxSize, now = Date.now()) {
  for (const [k, v] of map.entries()) {
    if (v && typeof v.expiresAt === 'number' && v.expiresAt <= now) {
      map.delete(k);
    }
  }
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function isValidHttpUrl(raw) {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname))) &&
      !parsed.username && !parsed.password && !raw.includes('#') &&
      raw === raw.trim() && !/[\s\\]/.test(raw);
  } catch {
    return false;
  }
}

function resolveRoute(routes, reqUrl) {
  const parsed = new URL(reqUrl || '/', 'http://127.0.0.1');
  const pathname = parsed.pathname;
  const search = parsed.search || '';

  const sorted = [...routes].sort((a, b) => b.prefix.length - a.prefix.length);
  for (const route of sorted) {
    if (!route.prefix) {
      return { route, forwardPath: `${pathname}${search}` };
    }
    if (pathname === route.prefix || pathname.startsWith(`${route.prefix}/`)) {
      const stripped = pathname.slice(route.prefix.length) || '/';
      return { route, forwardPath: `${stripped}${search}` };
    }
  }
  return null;
}

/**
 * Start the hardened OAuth 2.1 + Bearer Token reverse proxy for one or more Serena MCP backends.
 *
 * @param {object} options
 * @param {number} [options.listenPort=9122]
 * @param {string} options.masterToken
 * @param {Array<{ prefix: string, targetPort: number, name?: string }>} options.routes
 * @returns {Promise<http.Server>}
 */
export function startAuthProxy({
  listenPort = 9122,
  masterToken,
  routes,
  trustProxy = false,
  publicOrigin = '',
}) {
  if (!masterToken || masterToken.length < 32) {
    throw new Error('MCP_TOKEN must be at least 32 characters.');
  }
  if (!Array.isArray(routes) || routes.length === 0) {
    throw new Error('At least one target route is required.');
  }
  let normalizedPublicOrigin = '';
  if (publicOrigin) {
    const parsed = new URL(publicOrigin);
    if (parsed.protocol !== 'https:') {
      throw new Error('publicOrigin must use https://');
    }
    normalizedPublicOrigin = parsed.origin;
  }

  const registeredClients = new Map();
  const csrfTokens = new Map();
  const authCodes = new Map();
  const accessTokens = new Map();
  const failedAttempts = new Map();

  function isRateLimited(clientKey) {
    const now = Date.now();
    const rec = failedAttempts.get(clientKey);
    if (!rec) return false;
    if (rec.expiresAt <= now) {
      failedAttempts.delete(clientKey);
      return false;
    }
    return rec.count >= MAX_FAILED_AUTH;
  }

  function recordFailure(clientKey) {
    const now = Date.now();
    const rec = failedAttempts.get(clientKey);
    if (!rec || rec.expiresAt <= now) {
      failedAttempts.set(clientKey, { count: 1, expiresAt: now + RATE_WINDOW_MS });
    } else {
      rec.count += 1;
    }
    pruneMap(failedAttempts, 500, now);
  }

  function clearFailures(clientKey) {
    failedAttempts.delete(clientKey);
  }

  const registrationRequests = new Map();
  const authorizationRequests = new Map();

  function allowRequest(buckets, clientKey, limit) {
    const now = Date.now();
    pruneMap(buckets, 500, now);
    const prior = buckets.get(clientKey);
    if (!prior && buckets.size >= 500) return false;
    const timestamps = (prior?.timestamps || []).filter((time) => time > now - RATE_WINDOW_MS);
    if (timestamps.length >= limit) return false;
    timestamps.push(now);
    buckets.set(clientKey, { timestamps, expiresAt: now + RATE_WINDOW_MS });
    return true;
  }

  function validClient(clientId, redirectUri) {
    const client = registeredClients.get(clientId);
    return client && client.expiresAt > Date.now() && client.redirectUris.includes(redirectUri);
  }

  function validAuthorization(params) {
    return validClient(params.get('client_id'), params.get('redirect_uri')) &&
      /^[A-Za-z0-9_-]{43}$/.test(params.get('code_challenge') || '') &&
      params.get('code_challenge_method') === 'S256';
  }

  const grantFields = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method'];
  const server = http.createServer(async (req, res) => {
    const origin = getOrigin(req, server.address().port, trustProxy, normalizedPublicOrigin);
    let url;
    try {
      url = new URL(req.url || '/', origin);
    } catch {
      return sendJson(res, 400, { error: 'invalid_request' });
    }
    const pathname = url.pathname;
    const clientKey = getClientKey(req, trustProxy);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    // 1. OAuth 2.0 Protected Resource Metadata (RFC 9728)
    const prmPrefix = '/.well-known/oauth-protected-resource';
    if (pathname === prmPrefix || pathname.startsWith(`${prmPrefix}/`)) {
      const suffix = pathname.slice(prmPrefix.length);
      const resourcePath =
        suffix && suffix !== '/'
          ? suffix
          : `${routes[0].prefix}/mcp`;
      return sendJson(res, 200, {
        resource: `${origin}${resourcePath}`,
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
      });
    }

    // 2. OAuth 2.0 Authorization Server Metadata (RFC 8414)
    const asmPrefix = '/.well-known/oauth-authorization-server';
    if (pathname === asmPrefix || pathname.startsWith(`${asmPrefix}/`)) {
      return sendJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }

    // 3. Dynamic Client Registration (RFC 7591)
    if (pathname === '/oauth/register' && req.method === 'POST') {
      if (isRateLimited(clientKey) || !allowRequest(registrationRequests, clientKey, 10)) {
        return sendJson(res, 429, { error: 'too_many_requests' });
      }
      let body = {};
      try {
        const raw = await readBody(req);
        body = JSON.parse(raw || '{}');
      } catch {
        return sendJson(res, 400, { error: 'invalid_client_metadata' });
      }
      const redirectUris = body?.redirect_uris;
      if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 20 ||
          !redirectUris.every((uri) => typeof uri === 'string' && uri.length <= 2048 && isValidHttpUrl(uri))) {
        return sendJson(res, 400, { error: 'invalid_redirect_uri' });
      }
      const clientId = `mcp-client-${crypto.randomBytes(16).toString('hex')}`;
      pruneMap(registeredClients, MAX_CLIENTS);
      if (registeredClients.size >= MAX_CLIENTS) {
        return sendJson(res, 429, { error: 'too_many_requests' });
      }
      registeredClients.set(clientId, {
        redirectUris,
        expiresAt: Date.now() + ACCESS_TOKEN_TTL_MS,
      });
      return sendJson(res, 201, {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        redirect_uris: redirectUris,
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      });
    }

    // 4. OAuth Authorize Page (CSRF-protected, clickjacking-hardened, redirect_uri validated)
    if (pathname === '/oauth/authorize') {
      const renderAuthorizePage = ({
        csrf,
        clientId,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod,
        errorMessage = '',
      }) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Serena MCP OAuth Authorization / 授权</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#f6f8fa}
form{background:#fff;padding:24px;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,.08);width:380px;max-width:92vw}
h3{margin:0 0 6px;font-size:17px}
.sub{margin:0 0 12px;font-size:12px;color:#57606a;line-height:1.5}
.cb{margin:0 0 8px;font-size:12px;color:#24292f;overflow-wrap:anywhere;background:#f6f8fa;padding:8px 10px;border-radius:6px}
.err{margin:10px 0 0;padding:8px 10px;border-radius:6px;background:#ffebe9;color:#cf222e;font-size:12px;line-height:1.5}
input,button{width:100%;padding:10px;margin-top:12px;box-sizing:border-box;border-radius:6px;border:1px solid #d0d7de;font-size:14px}
button{background:#1a73e8;color:#fff;border:none;font-weight:600;cursor:pointer}</style></head>
<body><form method="POST" action="/oauth/authorize">
<h3>授权访问本地 Serena MCP<br><span style="font-size:13px;font-weight:500;color:#57606a">Authorize Local Serena MCP</span></h3>
<p class="sub">粘贴终端打印的本次会话 Token 完成验证（授权有效期 ${ACCESS_TOKEN_TTL_HOURS} 小时）。<br>Paste the session Token printed in your terminal (valid for ${ACCESS_TOKEN_TTL_HOURS} hours).</p>
<p class="cb"><strong>回调地址 / Callback:</strong><br>${escapeHtml(redirectUri)}</p>${
        errorMessage ? `<p class="err">${escapeHtml(errorMessage)}</p>` : ''
      }
<input type="password" name="token" placeholder="粘贴 MCP Token / Paste MCP Token" required autofocus />
<input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}" />
<input type="hidden" name="client_id" value="${escapeHtml(clientId)}" />
<input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
<input type="hidden" name="state" value="${escapeHtml(state)}" />
<input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
<input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}" />
<button type="submit">确认授权连接 / Approve Connection</button></form></body></html>`;

      const authorizeSecurityHeaders = {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      };

      if (req.method === 'GET') {
        const q = url.searchParams;
        if (!allowRequest(authorizationRequests, clientKey, 20)) {
          return sendJson(res, 429, { error: 'too_many_requests' });
        }
        if (q.get('response_type') !== 'code' || !validAuthorization(q)) {
          return sendJson(res, 400, { error: 'invalid_request' });
        }
        const csrf = crypto.randomBytes(24).toString('hex');
        pruneMap(csrfTokens, MAX_CSRF_TOKENS);
        if (csrfTokens.size >= MAX_CSRF_TOKENS) {
          return sendJson(res, 429, { error: 'too_many_requests' });
        }
        csrfTokens.set(csrf, {
          expiresAt: Date.now() + CSRF_TTL_MS,
          grant: grantFields.map((field) => q.get(field) || ''),
        });

        const isHttps = origin.startsWith('https://');
        const cookieFlags = [
          `mcp_csrf=${csrf}`,
          'HttpOnly',
          'SameSite=Strict',
          'Path=/oauth/authorize',
          `Max-Age=${Math.floor(CSRF_TTL_MS / 1000)}`,
          ...(isHttps ? ['Secure'] : []),
        ].join('; ');

        res.writeHead(200, {
          ...authorizeSecurityHeaders,
          'Set-Cookie': cookieFlags,
        });
        res.end(
          renderAuthorizePage({
            csrf,
            clientId: q.get('client_id') || '',
            redirectUri: q.get('redirect_uri') || '',
            state: q.get('state') || '',
            codeChallenge: q.get('code_challenge') || '',
            codeChallengeMethod: q.get('code_challenge_method') || '',
          })
        );
        return;
      }

      if (req.method === 'POST') {
        if (isRateLimited(clientKey)) {
          res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('尝试次数过多，请 5 分钟后再试。\nToo many attempts. Please try again in 5 minutes.');
          return;
        }

        let form;
        try {
          form = new URLSearchParams(await readBody(req));
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('请求体无效。\nInvalid request body.');
          return;
        }

        if (!validAuthorization(form)) {
          return sendJson(res, 400, { error: 'invalid_request' });
        }

        // Verify the form matches the request shown to the user.
        const formCsrf = form.get('csrf_token') || '';
        const cookieCsrf = parseCookies(req).mcp_csrf || '';
        const csrfRecord = csrfTokens.get(formCsrf);
        if (
          !formCsrf ||
          !csrfRecord ||
          csrfRecord.expiresAt <= Date.now() ||
          !safeEqual(formCsrf, cookieCsrf) ||
          grantFields.some((field, index) => (form.get(field) || '') !== csrfRecord.grant[index])
        ) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('授权页面已过期或校验失败，请回到客户端重新发起授权。\nAuthorization page expired or verification failed. Please restart authorization from your client.');
          return;
        }

        const token = (form.get('token') || '').trim();
        if (!safeEqual(token, masterToken)) {
          recordFailure(clientKey);
          // Keep CSRF token valid so the user can retry directly on this page without restarting OAuth.
          res.writeHead(403, authorizeSecurityHeaders);
          res.end(
            renderAuthorizePage({
              csrf: formCsrf,
              clientId: form.get('client_id') || '',
              redirectUri: form.get('redirect_uri') || '',
              state: form.get('state') || '',
              codeChallenge: form.get('code_challenge') || '',
              codeChallengeMethod: form.get('code_challenge_method') || '',
              errorMessage: 'Token 错误，请核对终端输出的 Token 后重试。 / Invalid Token. Please check the terminal output and try again.',
            })
          );
          return;
        }
        csrfTokens.delete(formCsrf);
        clearFailures(clientKey);

        const redirectUriRaw = form.get('redirect_uri');
        const clientId = form.get('client_id');

        const now = Date.now();
        pruneMap(authCodes, MAX_AUTH_CODES - 1, now);

        const code = crypto.randomBytes(24).toString('hex');
        authCodes.set(code, {
          codeChallenge: form.get('code_challenge') || '',
          redirectUri: redirectUriRaw,
          clientId,
          expiresAt: now + AUTH_CODE_TTL_MS,
        });

        const redirect = new URL(redirectUriRaw);
        redirect.searchParams.set('code', code);
        if (form.get('state')) redirect.searchParams.set('state', form.get('state'));
        res.writeHead(302, {
          Location: redirect.toString(),
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
    }

    // 5. OAuth Token Exchange (PKCE verification + expiring Access Token issuance)
    if (pathname === '/oauth/token' && req.method === 'POST') {
      if (isRateLimited(clientKey)) {
        return sendJson(res, 429, { error: 'too_many_requests' });
      }
      let form;
      try {
        form = new URLSearchParams(await readBody(req));
      } catch {
        return sendJson(res, 400, { error: 'invalid_request' });
      }
      const code = form.get('code') || '';
      const verifier = form.get('code_verifier') || '';
      const redirectUri = form.get('redirect_uri') || '';
      const record = authCodes.get(code);

      const now = Date.now();
      if (!record || record.expiresAt <= now) {
        recordFailure(clientKey);
        return sendJson(res, 400, { error: 'invalid_grant' });
      }
      const clientId = form.get('client_id');
      const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
      if (form.get('grant_type') !== 'authorization_code' ||
          clientId !== record.clientId || redirectUri !== record.redirectUri ||
          !validClient(clientId, redirectUri) ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
          !safeEqual(computed, record.codeChallenge)) {
        recordFailure(clientKey);
        return sendJson(res, 400, { error: 'invalid_grant' });
      }
      authCodes.delete(code);

      clearFailures(clientKey);
      pruneMap(accessTokens, MAX_ACCESS_TOKENS - 1, now);
      const accessToken = crypto.randomBytes(32).toString('hex');
      accessTokens.set(accessToken, {
        expiresAt: now + ACCESS_TOKEN_TTL_MS,
        clientId: record.clientId,
      });
      return sendJson(res, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      });
    }

    // 6. Verify Bearer Access Token (with TTL enforcement & brute-force rate limit)
    if (isRateLimited(clientKey)) {
      return sendJson(res, 429, { error: 'Too many failed authentication attempts' });
    }

    const auth = req.headers['authorization'] || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    let isAuthorized = false;

    if (bearer) {
      if (safeEqual(bearer, masterToken)) {
        isAuthorized = true;
      } else {
        const tokenRec = accessTokens.get(bearer);
        if (tokenRec) {
          if (tokenRec.expiresAt > Date.now()) {
            isAuthorized = true;
          } else {
            accessTokens.delete(bearer);
          }
        }
      }
    }

    if (!isAuthorized) {
      if (bearer) {
        recordFailure(clientKey);
      }
      const metadataPath = `${prmPrefix}${pathname === '/' ? '' : pathname}`;
      return sendJson(
        res,
        401,
        { error: 'Unauthorized' },
        {
          'WWW-Authenticate': `Bearer resource_metadata="${origin}${metadataPath}"`,
        }
      );
    }

    // 7. Route to matching local Serena MCP backend
    const matched = resolveRoute(routes, req.url);
    if (!matched) {
      return sendJson(res, 404, {
        error: 'Unknown MCP route',
        endpoints: routes.map((r) => `${r.prefix}/mcp`),
      });
    }

    const { route, forwardPath } = matched;
    const headers = { ...req.headers, host: `127.0.0.1:${route.targetPort}` };
    for (const name of [
      'authorization', 'cookie', 'proxy-authorization', 'connection',
      'keep-alive', 'upgrade', 'te', 'trailer', 'transfer-encoding',
      ...String(req.headers.connection || '').toLowerCase().split(',').map((value) => value.trim()),
    ]) {
      delete headers[name];
    }
    for (const name of Object.keys(headers)) {
      if (/^(cf-|x-forwarded-|forwarded$)/.test(name)) delete headers[name];
    }
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: route.targetPort,
        path: forwardPath,
        method: req.method,
        headers,
      },
      (proxyRes) => {
        if (!res.headersSent) {
          res.writeHead(proxyRes.statusCode || 502, { ...proxyRes.headers, ...CORS_HEADERS });
        }
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 502, {
          error: 'MCP backend unavailable',
          target: route.name || route.prefix || 'default',
        });
      } else {
        res.end();
      }
    });

    res.on('close', () => {
      if (!res.writableEnded) {
        proxyReq.destroy();
      }
    });

    req.pipe(proxyReq);
  });

  // Allow long-lived Streamable HTTP / SSE connections
  server.requestTimeout = 0;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => {
      server.off('error', reject);
      const summary = routes
        .map((r) => `${r.prefix || ''}/mcp -> 127.0.0.1:${r.targetPort}`)
        .join(', ');
      console.log(
        `[OK] OAuth 2.1 MCP proxy listening on http://127.0.0.1:${listenPort} (${summary})`
      );
      resolve(server);
    });
  });
}

// Allow standalone execution: `node auth-proxy.mjs`
const isDirectRun =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const listenPort = Number(process.env.LISTEN_PORT || 9122);
  const targetPort = Number(process.env.TARGET_PORT || 9121);
  const masterToken = process.env.MCP_TOKEN || '';

  let routes;
  if (process.env.MCP_ROUTES) {
    try {
      const parsed = JSON.parse(process.env.MCP_ROUTES);
      routes = Object.entries(parsed).map(([prefix, port]) => ({
        prefix: prefix === '/' ? '' : prefix.replace(/\/+$/, ''),
        targetPort: Number(port),
      }));
    } catch (err) {
      console.error('Error: Invalid MCP_ROUTES JSON:', err.message);
      process.exit(1);
    }
  } else {
    routes = [{ prefix: '', targetPort }];
  }

  startAuthProxy({ listenPort, masterToken, routes }).catch((err) => {
    console.error('Error starting auth-proxy:', err.message);
    process.exit(1);
  });
}
