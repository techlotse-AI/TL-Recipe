import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { fetchPublicText, isBlockedAddress } from '../src/utils/safeFetch.js';
import { fetchRecipePage } from '../src/services/importService.js';
import { findInsecureConfig, assertSecureConfig } from '../src/config.js';
import { createBasicAuthMiddleware, createFailureLimiter } from '../src/middleware/basicAuth.js';
import { toAnonymousRecipe, isRecipeId } from '../src/services/recipeStore.js';
import { importRequestSchema, recipeInputSchema } from '../src/validation.js';
import { createApp } from '../src/app.js';

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, origin: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function basicHeader(email, password) {
  return `Basic ${Buffer.from(`${email}:${password}`).toString('base64')}`;
}

test('classifies private, loopback, link-local and mapped addresses as blocked', () => {
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '[::1]',
    'not-an-ip'
  ]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isBlockedAddress(address), false, address);
  }
});

test('import fetch refuses loopback and private targets by IP and by name', async () => {
  const { server, origin } = await listen((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<html>internal</html>');
  });
  try {
    await assert.rejects(fetchPublicText(origin), /private or internal/);
    await assert.rejects(fetchPublicText(origin.replace('127.0.0.1', 'localhost')), /private or internal/);
    await assert.rejects(fetchPublicText('http://[::ffff:127.0.0.1]/'), /private or internal/);
    await assert.rejects(fetchPublicText('http://169.254.169.254/latest/meta-data/'), /private or internal/);
    await assert.rejects(fetchRecipePage(origin), /private or internal/);
  } finally {
    server.close();
  }
});

test('import fetch rejects non-http schemes and embedded credentials', async () => {
  await assert.rejects(fetchPublicText('file:///etc/passwd'), /Only http and https/);
  await assert.rejects(fetchPublicText('ftp://example.com/x'), /Only http and https/);
  await assert.rejects(fetchPublicText('http://user:pass@example.com/'), /embedded credentials/);
});

test('import fetch follows redirects, decodes gzip, and enforces limits', async () => {
  const { server, origin } = await listen((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { Location: '/page' });
      res.end();
    } else if (req.url === '/page') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' });
      res.end(zlib.gzipSync('<html>recipe</html>'));
    } else if (req.url === '/loop') {
      res.writeHead(302, { Location: '/loop' });
      res.end();
    } else if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('x'.repeat(5000));
    } else if (req.url === '/bomb') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' });
      res.end(zlib.gzipSync(Buffer.alloc(200000)));
    } else if (req.url === '/escape') {
      res.writeHead(302, { Location: 'file:///etc/passwd' });
      res.end();
    }
  });
  const options = { allowPrivate: true };
  try {
    const page = await fetchPublicText(`${origin}/start`, options);
    assert.equal(page.status, 200);
    assert.equal(page.body, '<html>recipe</html>');

    await assert.rejects(fetchPublicText(`${origin}/loop`, options), /redirected too many times/);
    await assert.rejects(fetchPublicText(`${origin}/big`, { ...options, maxBytes: 1000 }), /too large/);
    await assert.rejects(fetchPublicText(`${origin}/bomb`, { ...options, maxBytes: 1000 }), /too large/);
    await assert.rejects(fetchPublicText(`${origin}/escape`, options), /Only http and https/);
  } finally {
    server.close();
  }
});

test('flags placeholder secrets and refuses to start with them in production', () => {
  const insecure = {
    appSecret: 'change-me-use-a-long-random-secret',
    basicAuth: { password: 'change-me' },
    nodeEnv: 'production',
    allowInsecureDefaults: false
  };
  assert.equal(findInsecureConfig(insecure).length, 2);
  assert.throws(() => assertSecureConfig(insecure), /Refusing to start/);
  assert.throws(() => assertSecureConfig({ ...insecure, appSecret: 'short' }), /APP_SECRET/);

  const secure = {
    appSecret: 'k3Jx9vQ2mZ8pL5wR7tY1uB4n',
    basicAuth: { password: 'a-real-password' },
    nodeEnv: 'production',
    allowInsecureDefaults: false
  };
  assert.deepEqual(findInsecureConfig(secure), []);
  assert.doesNotThrow(() => assertSecureConfig(secure));
});

test('login failures lock the client out after the limit and expire with the window', () => {
  let clock = 0;
  const limiter = createFailureLimiter({ max: 3, windowMs: 1000, now: () => clock });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(limiter.retryAfterSeconds('a'), 0);
    limiter.recordFailure('a');
  }
  assert.equal(limiter.retryAfterSeconds('a'), 1);
  assert.equal(limiter.retryAfterSeconds('b'), 0);
  clock = 1001;
  assert.equal(limiter.retryAfterSeconds('a'), 0);
});

test('throttled clients get 429 on protected routes, even with the right password', () => {
  const middleware = createBasicAuthMiddleware(createFailureLimiter({ max: 2 }));
  function run(authorization, path = '/api/settings', method = 'GET') {
    const req = { method, path, headers: { authorization }, ip: '203.0.113.9' };
    const res = {
      headers: {},
      statusCode: 0,
      setHeader(name, value) {
        this.headers[name] = value;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      json() {
        return this;
      }
    };
    let passed = false;
    middleware(req, res, () => {
      passed = true;
    });
    return { req, res, passed };
  }

  const wrong = basicHeader('admin@example.com', 'wrong');
  const right = basicHeader('admin@example.com', 'change-me');
  assert.equal(run(wrong).res.statusCode, 401);
  assert.equal(run(wrong).res.statusCode, 401);

  const locked = run(right);
  assert.equal(locked.res.statusCode, 429);
  assert.ok(Number(locked.res.headers['Retry-After']) > 0);

  // Public reads still work while locked out, but as an anonymous visitor.
  const publicRead = run(right, '/api/recipes');
  assert.equal(publicRead.passed, true);
  assert.equal(publicRead.req.isAuthenticated, false);
});

test('valid credentials mark public reads as authenticated', () => {
  const middleware = createBasicAuthMiddleware(createFailureLimiter());
  const req = {
    method: 'GET',
    path: '/api/recipes',
    headers: { authorization: basicHeader('admin@example.com', 'change-me') },
    ip: '203.0.113.10'
  };
  let passed = false;
  middleware(req, {}, () => {
    passed = true;
  });
  assert.equal(passed, true);
  assert.equal(req.isAuthenticated, true);

  const anonymous = { method: 'GET', path: '/api/recipes', headers: {}, ip: '203.0.113.10' };
  middleware(anonymous, {}, () => {});
  assert.equal(anonymous.isAuthenticated, false);
});

test('anonymous recipe view drops source photos, archived source and usage', () => {
  const recipe = {
    id: 'r1',
    title: 'Soup',
    ingredients: [{ name: 'Water' }],
    sourcePhotos: [{ name: 'card.jpg', dataUrl: 'data:image/jpeg;base64,AAAA' }],
    sourceSnapshot: 'archived page text',
    llmUsage: { model: 'm', totalCostUsd: 1 }
  };
  const view = toAnonymousRecipe(recipe);
  assert.deepEqual(view.sourcePhotos, []);
  assert.equal(view.sourceSnapshot, '');
  assert.equal(view.llmUsage, null);
  assert.equal(view.title, 'Soup');
  assert.equal(recipe.sourceSnapshot, 'archived page text');
});

test('recognises recipe ids', () => {
  assert.equal(isRecipeId('3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b'), true);
  assert.equal(isRecipeId('not-a-uuid'), false);
  assert.equal(isRecipeId("1' OR '1'='1"), false);
});

test('recipe and import URLs must be http(s)', () => {
  const base = {
    title: 'Soup',
    ingredients: [{ name: 'Water' }],
    steps: [{ text: 'Boil.' }]
  };
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'file:///etc/passwd']) {
    assert.equal(recipeInputSchema.safeParse({ ...base, sourceUrl: bad }).success, false, bad);
    assert.equal(recipeInputSchema.safeParse({ ...base, videoUrl: bad }).success, false, bad);
    assert.equal(recipeInputSchema.safeParse({ ...base, imageUrl: bad }).success, false, bad);
    assert.equal(importRequestSchema.safeParse({ url: bad, mode: 'verbatim' }).success, false, bad);
  }
  const ok = recipeInputSchema.safeParse({
    ...base,
    sourceUrl: 'https://example.com/soup',
    videoUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
    imageUrl: 'data:image/png;base64,AAAA'
  });
  assert.equal(ok.success, true);
  assert.equal(recipeInputSchema.safeParse(base).success, true);
});

test('app sends security headers and ignores bodies on public routes', async () => {
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await fetch(`${origin}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('x-powered-by'), null);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.match(health.headers.get('content-security-policy'), /frame-ancestors 'none'/);

    // Malformed JSON would be a 400 if the body were parsed; it is not read at all.
    const unparsed = await fetch(`${origin}/api/health`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json'
    });
    assert.notEqual(unparsed.status, 400);

    const badId = await fetch(`${origin}/api/recipes/not-a-uuid`);
    assert.equal(badId.status, 404);

    const unauthenticated = await fetch(`${origin}/api/settings`);
    assert.equal(unauthenticated.status, 401);
  } finally {
    server.close();
  }
});
