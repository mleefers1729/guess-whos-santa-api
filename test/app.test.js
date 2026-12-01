import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { createLocalStorage } from '../src/photos.js';

let server;
let baseUrl;
let uploadDir;
let photo;

before(async () => {
  uploadDir = await mkdtemp(join(tmpdir(), 'santa-test-'));
  const app = await createApp({
    ...readConfig({}),
    uploadDir,
    enableLocalUploads: true,
    maxUploadBytes: 1024,
  });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  photo = await sharp({
    create: { width: 16, height: 12, channels: 3, background: '#ff0000' },
  }).png().withMetadata({ exif: { IFD0: { Artist: 'Private name' } } }).toBuffer();
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (uploadDir) await rm(uploadDir, { recursive: true, force: true });
});

function sendPhoto(data = photo, type = 'image/png', field = 'photo') {
  const body = new FormData();
  body.append(field, new Blob([data], { type }), '../../unsafe.png');
  return fetch(`${baseUrl}/api/uploads`, { method: 'POST', body });
}

async function isolatedApp(t) {
  const directory = await mkdtemp(join(tmpdir(), 'santa-limits-'));
  const app = await createApp({ ...readConfig({}), uploadDir: directory, enableLocalUploads: true });
  const instance = app.listen(0, '127.0.0.1');
  await once(instance, 'listening');
  t.after(async () => {
    await new Promise((resolve) => instance.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${instance.address().port}`;
}

test('health endpoint supports the configured React origin and security headers', async () => {
  const response = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: 'http://localhost:5173' },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-powered-by'), null);
  assert.deepEqual(await response.json(), { status: 'ok', database: 'not-configured' });
});

test('CORS does not grant access to another origin', async () => {
  const response = await fetch(`${baseUrl}/health`, { headers: { Origin: 'https://other.example' } });
  assert.notEqual(response.headers.get('access-control-allow-origin'), 'https://other.example');
});

test('React can preflight an upload request', async () => {
  const response = await fetch(`${baseUrl}/api/uploads`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5173');
});

test('uploads normalize images, strip metadata, use generated names, and stay private', async () => {
  const response = await sendPhoto();
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.match(result.id, /^[0-9a-f-]{36}$/);
  assert.equal(result.contentType, 'image/webp');
  assert.equal(result.width, 16);
  assert.equal(result.height, 12);
  const stored = await readFile(join(uploadDir, `${result.id}.webp`));
  const metadata = await sharp(stored).metadata();
  assert.equal(metadata.format, 'webp');
  assert.equal(metadata.exif, undefined);
  assert.equal(result.size, stored.length);
  assert.deepEqual(await readdir(join(uploadDir, '.incoming')), []);
  assert.equal((await fetch(`${baseUrl}/uploads/${result.id}.webp`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/uploads/${result.id}`)).status, 404);
});

test('uploads reject missing files', async () => {
  const response = await fetch(`${baseUrl}/api/uploads`, { method: 'POST' });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'A photo file is required' });
});

test('uploads reject unsupported file types', async () => {
  const response = await sendPhoto('not an image', 'image/svg+xml');
  assert.equal(response.status, 415);
});

test('uploads reject corrupt content and MIME spoofing without keeping files', async () => {
  const before = await readdir(uploadDir);
  for (const [data, type] of [['not an image', 'image/png'], [photo, 'image/jpeg']]) {
    const response = await sendPhoto(data, type);
    assert.equal(response.status, 422);
  }
  assert.deepEqual(await readdir(uploadDir), before);
  assert.deepEqual(await readdir(join(uploadDir, '.incoming')), []);
});

test('uploads enforce file size and field limits and clean temporary files', async () => {
  const before = await readdir(uploadDir);
  assert.equal((await sendPhoto(Buffer.alloc(1025))).status, 413);
  assert.equal((await sendPhoto(photo, 'image/png', 'wrong')).status, 400);
  const body = new FormData();
  body.append('photo', new Blob([photo], { type: 'image/png' }), 'one.png');
  body.append('photo', new Blob([photo], { type: 'image/png' }), 'two.png');
  assert.equal((await fetch(`${baseUrl}/api/uploads`, { method: 'POST', body })).status, 400);
  assert.deepEqual(await readdir(uploadDir), before);
  assert.deepEqual(await readdir(join(uploadDir, '.incoming')), []);
});

test('unknown routes and malformed JSON return JSON errors', async () => {
  const missing = await fetch(`${baseUrl}/missing`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'Route not found' });
  const malformed = await fetch(`${baseUrl}/api/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{',
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'Invalid JSON body' });
});

test('configuration validates ports, upload limits, and exact client origins', () => {
  assert.equal(readConfig({}).port, 3000);
  assert.equal(readConfig({ PORT: '4567' }).port, 4567);
  assert.equal(readConfig({}).siteBrand, 'santa');
  assert.equal(readConfig({ SITE_BRAND: 'mask' }).siteBrand, 'mask');
  assert.deepEqual(readConfig({ SITE_BRAND: 'mask', ENABLED_SEASONAL_PACKS: 'santa' }).seasonalPacks, ['santa']);
  for (const env of [
    { PORT: '0' }, { PORT: '65536' }, { PORT: 'abc' },
    { MAX_UPLOAD_BYTES: '-1' }, { MAX_UPLOAD_BYTES: '1.5' },
    { CLIENT_ORIGIN: '*' }, { CLIENT_ORIGIN: 'https://example.com/path' },
    { SITE_BRAND: 'other' },
    { ENABLED_SEASONAL_PACKS: 'santa' }, { SITE_BRAND: 'mask', ENABLED_SEASONAL_PACKS: 'unknown' },
    { SITE_BRAND: 'mask', ENABLED_SEASONAL_PACKS: 'santa,santa' },
  ]) {
    assert.throws(() => readConfig(env));
  }
});

test('uploads resize large images and reject excessive decoded pixel counts', async (t) => {
  const url = await isolatedApp(t);
  for (const [width, height, status] of [[2500, 100, 201], [5000, 4001, 422]]) {
    const data = await sharp({
      create: { width, height, channels: 3, background: '#ff0000' },
    }).png().toBuffer();
    const body = new FormData();
    body.append('photo', new Blob([data], { type: 'image/png' }), 'large.png');
    const response = await fetch(`${url}/api/uploads`, { method: 'POST', body });
    assert.equal(response.status, status);
    if (status === 201) {
      const result = await response.json();
      assert.equal(result.width, 2048);
      assert.ok(result.height <= 2048);
    }
  }
});

test('uploads are rate limited with a JSON error', async (t) => {
  const url = await isolatedApp(t);
  let response;
  for (let attempt = 0; attempt < 21; attempt++) {
    response = await fetch(`${url}/api/uploads`, { method: 'POST' });
    assert.equal(response.status, attempt < 20 ? 400 : 429);
    await response.arrayBuffer();
  }
  assert.ok(response.headers.has('retry-after'));
  response = await fetch(`${url}/api/uploads`, { method: 'POST' });
  assert.deepEqual(await response.json(), { error: 'Too many uploads; try again later' });
});

for (const siteBrand of ['santa', 'mask']) test(`${siteBrand} share cards publish a signed, expiring branded social preview`, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'santa-share-'));
  const storage = createLocalStorage({ directory, secret: 'share-test-secret' });
  const playerId = '123e4567-e89b-42d3-a456-426614174000';
  const token = 'party-share-test-token-123456789';
  const tokenHash = createHash('sha256').update(token).digest();
  const player = { id: playerId, name: 'Player', is_host: true, code: 'ABC234', party_id: 'party-id', phase: 'guessing', revealed_at: new Date() };
  let snapshotRevealed = true;
  const repository = {
    findNotificationPlayer: async () => null,
    findPlayer: async (code, hash) => code === player.code && hash.equals(tokenHash) ? player : null,
    findAddedPlayer: async () => null,
    shareSnapshot: async () => ({
      party: { code: player.code, name: 'Friends', phase: 'guessing', version: 1, pack_id: 'santa', pack_version: 1 },
      snapshot: { players: [{ ...player, revealed_at: snapshotRevealed ? player.revealed_at : null }], photos: [], guesses: [], submissions: [] },
    }),
  };
  const app = await createApp({
    ...readConfig({ CLIENT_ORIGIN: 'https://game.example', SITE_BRAND: siteBrand }),
    rateLimitEnabled: false,
  }, { storage, repository });
  const instance = app.listen(0, '127.0.0.1');
  await once(instance, 'listening');
  t.after(async () => {
    await new Promise((resolve) => instance.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });

  const image = await sharp({
    create: { width: 120, height: 80, channels: 3, background: '#214e3c' },
  }).png().toBuffer();
  const body = new FormData();
  body.append('image', new Blob([image], { type: 'image/png' }), 'leaderboard.png');
  const path = `/api/parties/${player.code}/share-cards?as=${playerId}`;
  const baseUrl = `http://127.0.0.1:${instance.address().port}`;
  const capabilities = await fetch(`${baseUrl}/api/capabilities`);
  assert.equal(capabilities.status, 200);
  assert.match(capabilities.headers.get('cache-control'), /no-store/);
  assert.deepEqual(await capabilities.json(), { serverGeneratedShareCards: 1, guestHostingAndFunnel: 1 });
  assert.equal((await fetch(`${baseUrl}${path}`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  })).status, 403);
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    body,
    headers: { 'X-Santa-Request': '1', Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.ok(Date.parse(result.expiresAt) > Date.now() + 29 * 24 * 60 * 60 * 1000);
  assert.equal(result.score, 0);
  assert.equal(result.total, 0);

  const shareUrl = new URL(result.url);
  const page = await fetch(`${baseUrl}${shareUrl.pathname}${shareUrl.search}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('cache-control'), /max-age=300/);
  const html = await page.text();
  assert.match(html, /property="og:title"/);
  assert.match(html, /property="og:image"/);
  assert.match(html, siteBrand === 'mask' ? /Who's Behind the Mask\? Party leaderboard/ : /Guess Who's Santa\? Party leaderboard/);
  assert.match(html, siteBrand === 'mask' ? /sharer's disguise/ : /sharer's Santa disguise/);
  if (siteBrand === 'mask') assert.doesNotMatch(html, /Santa/);
  const imageUrl = new URL(html.match(/property="og:image" content="([^"]+)"/)[1].replaceAll('&amp;', '&'));
  const sharedImage = await fetch(`${baseUrl}${imageUrl.pathname}${imageUrl.search}`);
  assert.equal(sharedImage.status, 200);
  assert.equal(sharedImage.headers.get('content-type'), 'image/png');
  const metadata = await sharp(Buffer.from(await sharedImage.arrayBuffer())).metadata();
  assert.deepEqual({ format: metadata.format, width: metadata.width, height: metadata.height }, { format: 'png', width: 1200, height: 758 });
  assert.equal(new URL(result.imageUrl).href, imageUrl.href);

  const bodyless = await fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'X-Santa-Request': '1', Authorization: `Bearer ${token}` },
  });
  assert.equal(bodyless.status, 201);
  const bodylessResult = await bodyless.json();
  const bodylessUrl = new URL(bodylessResult.imageUrl);
  const withoutUpload = Buffer.from(await (await fetch(`${baseUrl}${bodylessUrl.pathname}${bodylessUrl.search}`)).arrayBuffer());
  const withUpload = Buffer.from(await (await fetch(`${baseUrl}${imageUrl.pathname}${imageUrl.search}`)).arrayBuffer());
  assert.deepEqual(withUpload, withoutUpload, 'the legacy client image must not affect published output');

  snapshotRevealed = false;
  assert.equal((await fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'X-Santa-Request': '1', Authorization: `Bearer ${token}` },
  })).status, 409);
  snapshotRevealed = true;
  player.revealed_at = null;
  const unrevealedBody = new FormData();
  unrevealedBody.append('image', new Blob([image], { type: 'image/png' }), 'leaderboard.png');
  assert.equal((await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    body: unrevealedBody,
    headers: { 'X-Santa-Request': '1', Authorization: `Bearer ${token}` },
  })).status, 409);

  shareUrl.searchParams.set('signature', 'invalid');
  assert.equal((await fetch(`${baseUrl}${shareUrl.pathname}${shareUrl.search}`)).status, 404);
  shareUrl.searchParams.set('expires', '1');
  assert.equal((await fetch(`${baseUrl}${shareUrl.pathname}${shareUrl.search}`)).status, 410);
});
