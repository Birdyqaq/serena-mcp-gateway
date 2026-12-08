import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

import { startAuthProxy } from '../auth-proxy.mjs';
const masterToken = 'test-token-'.repeat(4);
const verifier = 'v'.repeat(43);
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const redirect = 'https://example.org/回调';
let received;
const backend = http.createServer((req, res) => {
  received = req.headers;
  res.writeHead(200, { 'mcp-session-id': 'example', 'content-type': 'text/event-stream' });
  res.end('data: ok\n\n');
});
await new Promise((done) => backend.listen(0, '127.0.0.1', done));
const server = await startAuthProxy({ listenPort: 0, masterToken, routes: [{ prefix: '', targetPort: backend.address().port }] });
const base = 'http://127.0.0.1:' + server.address().port;
const request = (route, options) => fetch(base + route, { redirect: 'manual', ...options });
const submit = (route, params, headers) => request(route, { method: 'POST', body: new URLSearchParams(params), headers });
const register = (uris) => request('/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: uris }) });

try {
  assert.equal((await register([])).status, 400);
  assert.equal((await register(['http://example.org'])).status, 400);
  const payload = Buffer.from(JSON.stringify({ redirect_uris: [redirect] }));
  const split = payload.indexOf(Buffer.from('回')) + 1;
  const clientId = await new Promise((done, reject) => {
    const req = http.request(base + '/oauth/register', { method: 'POST' }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        assert.equal(res.statusCode, 201);
        const parsed = JSON.parse(data);
        assert.deepEqual(parsed.redirect_uris, [redirect]);
        done(parsed.client_id);
      });
    });
    req.on('error', reject);
    req.write(payload.subarray(0, split));
    setTimeout(() => req.end(payload.subarray(split)), 25);
  });

  const params = {
    client_id: clientId, redirect_uri: redirect, response_type: 'code',
    code_challenge: challenge, code_challenge_method: 'S256', state: 'client-state',
  };
  const authorize = (overrides) => request('/oauth/authorize?' + new URLSearchParams({ ...params, ...overrides }));
  for (const overrides of [
    { client_id: 'unknown' }, { redirect_uri: 'https://other.example/' },
    { code_challenge: '' }, { code_challenge_method: 'plain' },
  ]) assert.equal((await authorize(overrides)).status, 400);

  const page = await authorize();
  assert.equal(page.status, 200);
  const cookie = page.headers.get('set-cookie').split(';')[0];
  const pageBody = await page.text();
  assert.ok(pageBody.includes(redirect));
  assert.ok(pageBody.includes('8 小时'));
  const csrf = pageBody.match(/name="csrf_token" value="([^"]+)"/)[1];
  const form = { ...params, csrf_token: csrf, token: masterToken };
  assert.equal((await submit('/oauth/authorize', { ...form, client_id: 'fake' }, { cookie })).status, 400);
  assert.equal((await submit('/oauth/authorize', { ...form, state: 'modified' }, { cookie })).status, 403);
  const wrongToken = await submit('/oauth/authorize', { ...form, token: 'wrong-token' }, { cookie });
  assert.equal(wrongToken.status, 403);
  const wrongBody = await wrongToken.text();
  assert.ok(wrongBody.includes('Token 错误') && wrongBody.includes('Invalid Token'));
  assert.ok(wrongBody.includes(`name="csrf_token" value="${csrf}"`));
  const approved = await submit('/oauth/authorize', form, { cookie });
  assert.equal(approved.status, 302);
  const code = new URL(approved.headers.get('location')).searchParams.get('code');
  const exchange = {
    grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirect, code_verifier: verifier, code,
  };
  for (const overrides of [
    { client_id: '' }, { client_id: 'fake' }, { redirect_uri: '' }, { code_verifier: '' }, { code_verifier: 'z'.repeat(43) },
  ]) assert.equal((await submit('/oauth/token', { ...exchange, ...overrides })).status, 400);
  const exchanged = await submit('/oauth/token', exchange);
  assert.equal(exchanged.status, 200);
  const { access_token: accessToken, expires_in: expiresIn } = await exchanged.json();
  assert.equal(expiresIn, 8 * 60 * 60);
  assert.equal((await submit('/oauth/token', exchange)).status, 400);

  const preflight = await request('/mcp', { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization.*Mcp-Session-Id/);
  for (const token of [masterToken, accessToken]) {
    const forwarded = await request('/mcp', { headers: {
      origin: 'https://client.example', authorization: 'Bearer ' + token,
      cookie, 'proxy-authorization': 'foo', 'mcp-session-id': 'backend-session',
    } });
    assert.equal(forwarded.status, 200);
    assert.equal(forwarded.headers.get('access-control-allow-origin'), '*');
    assert.match(await forwarded.text(), /data: ok/);
    for (const name of ['authorization', 'cookie', 'proxy-authorization']) assert.ok(!(name in received));
    assert.equal(received['mcp-session-id'], 'backend-session');
  }

  const metadata = await request('/.well-known/oauth-authorization-server', {
    headers: { 'x-forwarded-host': 'spoof.example', 'x-forwarded-proto': 'https' },
  });
  const { issuer, code_challenge_methods_supported } = await metadata.json();
  assert.equal(issuer, base);
  assert.deepEqual(code_challenge_methods_supported, ['S256']);

  for (let i = 0; i < 20; i++) {
    const response = await authorize();
    if (response.status === 429) break;
    assert.equal(response.status, 200);
  }
  assert.equal((await authorize()).status, 429);
  for (let i = 0; i < 7; i++) assert.equal((await register([redirect])).status, 201);
  assert.equal((await register([redirect])).status, 429);
  for (let i = 0; i <= 10; i++) {
    const denied = await request('/mcp', { headers: {
      authorization: 'Bearer wrong', 'x-forwarded-for': '10.0.0.' + i, 'cf-connecting-ip': '10.0.1.' + i,
    } });
    assert.equal(denied.status, i < 9 ? 401 : 429);
  }
  console.log('PASS: OAuth binding, PKCE, replay, UTF-8 splitting, headers, CORS, local spoofing and rate limits');

  const publicOrigin = 'https://mcp.example.com';
  const tunnelProxy = await startAuthProxy({
    listenPort: 0,
    masterToken,
    routes: [{ prefix: '', targetPort: backend.address().port }],
    trustProxy: true,
    publicOrigin,
  });
  try {
    const tunnelBase = 'http://127.0.0.1:' + tunnelProxy.address().port;
    const tunnelMeta = await new Promise((done, reject) => {
      const req = http.request(tunnelBase + '/.well-known/oauth-authorization-server', {
        headers: { host: 'mcp.example.com' },
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => done(JSON.parse(data)));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(tunnelMeta.issuer, publicOrigin);

    const reg = await fetch(tunnelBase + '/oauth/register', {
      method: 'POST',
      body: JSON.stringify({ redirect_uris: [redirect] }),
    });
    const { client_id: tunnelClientId } = await reg.json();
    const authRes = await new Promise((done, reject) => {
      const query = new URLSearchParams({
        client_id: tunnelClientId, redirect_uri: redirect, response_type: 'code',
        code_challenge: challenge, code_challenge_method: 'S256',
      });
      const req = http.request(`${tunnelBase}/oauth/authorize?${query}`, {
        headers: { host: 'mcp.example.com' },
      }, (res) => {
        res.resume();
        done({ setCookie: res.headers['set-cookie'], csp: res.headers['content-security-policy'] });
      });
      req.on('error', reject);
      req.end();
    });
    assert.ok(Array.isArray(authRes.setCookie) && authRes.setCookie[0].includes('; Secure'));
    assert.match(authRes.csp, /default-src 'none'/);
    assert.match(authRes.csp, /frame-ancestors 'none'/);
    assert.ok(!authRes.csp.includes('form-action'), 'CSP must not set form-action which blocks cross-origin 302 redirects in Chrome');
    console.log('PASS: custom publicOrigin issuer, Secure cookie and OAuth redirect CSP');
  } finally {
    tunnelProxy.closeAllConnections();
    tunnelProxy.close();
  }
} finally {
  server.closeAllConnections();
  backend.closeAllConnections();
  server.close();
  backend.close();
}
