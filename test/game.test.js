import assert from 'node:assert/strict';
import { createHash, createVerify, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { createRepository, migrate } from '../src/db.js';
import { buildState, defaultPartyName } from '../src/game.js';
import { createNotificationWorker } from '../src/notifications.js';
import { createLocalStorage, createS3Storage, processPhoto } from '../src/photos.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const skip = databaseUrl ? false : 'set TEST_DATABASE_URL (see README) to run party tests';
let admin;
let pool;
let schema;

before(async () => {
  if (skip) return;
  schema = `test_${randomBytes(6).toString('hex')}`;
  admin = new pg.Pool({ connectionString: databaseUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  await migrate(pool);
  await migrate(pool);
});

after(async () => {
  if (skip) return;
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});

async function serve(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'santa-media-'));
  const mail = new Map();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const app = await createApp({ ...readConfig({}), rateLimitEnabled: false, ...options.config }, {
    checkDatabase: () => pool.query('SELECT 1'),
    repository: createRepository(pool),
    storage: createLocalStorage({ directory, secret: 'test-secret' }),
    sendLoginCode: Object.hasOwn(options, 'sendLoginCode') ? options.sendLoginCode : async ({ email, code }) => mail.set(email, code),
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { token, cookie, json, body, headers = {} } = {}) => {
    const sessionCookie = cookie ?? (token?.startsWith('santa-session=') ? token : undefined);
    const response = await fetch(base + path, {
      method,
      headers: {
        'X-Santa-Request': '1',
        ...(token && !token.startsWith('santa-session=') && { Authorization: `Bearer ${token}` }),
        ...(sessionCookie && { Cookie: sessionCookie }),
        ...(json && { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: json ? JSON.stringify(json) : body,
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : undefined };
  };
  const signIn = async (email = `${randomBytes(8).toString('hex')}@example.com`, parties = []) => {
    const sent = await call('POST', '/api/auth/code', { json: { email } });
    assert.equal(sent.status, 200);
    const challenge = sent.headers.getSetCookie().find((value) => value.startsWith('santa-login=')).split(';')[0];
    const verified = await call('POST', '/api/auth/verify', {
      cookie: challenge, json: { code: mail.get(email.trim().toLowerCase()), parties },
    });
    assert.equal(verified.status, 200);
    return {
      ...verified,
      cookie: verified.headers.getSetCookie().find((value) => value.startsWith('santa-session=')).split(';')[0],
    };
  };
  const createHost = async (json) => {
    const { cookie } = await signIn();
    const result = await call('POST', '/api/parties', { cookie, json });
    // Existing game cases use `token` for credentials; hosts now authenticate with a cookie.
    if (result.status === 201) result.body.token = cookie;
    return result;
  };
  return { base, call, directory, createHost, signIn, mail };
}

const photo = (background) => sharp({
  create: { width: 64, height: 64, channels: 3, background },
}).jpeg().toBuffer();

function photoForm(buffer, fields = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries({ source: 'photos', shareConsent: true, ...fields })) form.append(key, String(value));
  form.append('photo', new Blob([buffer], { type: 'image/jpeg' }), 'me.jpg');
  return form;
}

async function party(call, createHost) {
  const host = (await createHost({ name: 'Mom' })).body;
  const ava = (await call('POST', `/api/parties/${host.code}/players`, { json: { name: 'Ava', email: 'ava@example.com' } })).body;
  const ben = (await call('POST', `/api/parties/${host.code.toLowerCase()}/players`, { json: { name: 'Ben', email: 'ben@example.com' } })).body;
  for (const player of [host, ava, ben]) await allowPhotos(call, host.code, player.token);
  return { code: host.code, host, ava, ben };
}

async function allowPhotos(call, code, token, as) {
  const result = await call('PUT', `/api/parties/${code}/media-consent${as ? `?as=${as}` : ''}`, {
    token, json: { kind: 'photos', granted: true },
  });
  assert.equal(result.status, 200);
}

test('migration assigns the Santa pack to existing parties without changing their data', { skip }, async (t) => {
  const legacySchema = `test_legacy_${randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE SCHEMA ${legacySchema}`);
  const legacyPool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${legacySchema}` });
  t.after(async () => {
    await legacyPool.end();
    await admin.query(`DROP SCHEMA ${legacySchema} CASCADE`);
  });
  await legacyPool.query(`
    CREATE TABLE parties (
      id uuid PRIMARY KEY, code text NOT NULL UNIQUE,
      phase text NOT NULL DEFAULT 'lobby', version integer NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL DEFAULT now(), name text
    );
    CREATE TABLE players (
      id uuid PRIMARY KEY, party_id uuid NOT NULL REFERENCES parties (id) ON DELETE CASCADE,
      name text NOT NULL, token_hash bytea NOT NULL UNIQUE, is_host boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE photos (
      id uuid PRIMARY KEY, party_id uuid NOT NULL REFERENCES parties (id) ON DELETE CASCADE,
      player_id uuid NOT NULL UNIQUE REFERENCES players (id) ON DELETE CASCADE,
      eyes_key text NOT NULL, face_key text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    )`);
  const id = randomUUID();
  const lobbyId = randomUUID();
  const playerId = randomUUID();
  const photoId = randomUUID();
  const token = randomBytes(32).toString('base64url');
  const eyesKey = `media/${lobbyId}/${photoId}.webp`;
  const faceKey = `reveals/${lobbyId}/${photoId}.webp`;
  await legacyPool.query("INSERT INTO parties (id, code, name, phase, version) VALUES ($1, 'ABCDEF', 'Family', 'guessing', 7)", [id]);
  await legacyPool.query("INSERT INTO parties (id, code, name) VALUES ($1, 'GHJ234', 'Old party')", [lobbyId]);
  await legacyPool.query('INSERT INTO players (id, party_id, name, token_hash, is_host) VALUES ($1, $2, $3, $4, true)',
    [playerId, lobbyId, 'Old host', createHash('sha256').update(token).digest()]);
  await legacyPool.query('INSERT INTO photos (id, party_id, player_id, eyes_key, face_key) VALUES ($1, $2, $3, $4, $5)',
    [photoId, lobbyId, playerId, eyesKey, faceKey]);

  await migrate(legacyPool);
  await migrate(legacyPool);
  const party = await createRepository(legacyPool).findParty('ABCDEF');
  assert.deepEqual(
    { id: party.id, name: party.name, phase: party.phase, version: party.version, pack: party.pack_id, packVersion: party.pack_version },
    { id, name: 'Family', phase: 'guessing', version: 7, pack: 'santa', packVersion: 1 },
  );
  const directory = await mkdtemp(join(tmpdir(), 'santa-legacy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = createLocalStorage({ directory, secret: 'legacy-test' });
  const image = await sharp({ create: { width: 420, height: 96, channels: 3, background: 'red' } }).webp().toBuffer();
  await storage.put(eyesKey, image);
  const app = await createApp({ ...readConfig({}), rateLimitEnabled: false }, {
    repository: createRepository(legacyPool), storage,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const invite = await fetch(`${base}/api/parties/GHJ234/invite`);
  assert.deepEqual(await invite.json(), { code: 'GHJ234', name: 'Old party', open: true });
  const stateResponse = await fetch(`${base}/api/parties/GHJ234`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(stateResponse.status, 200);
  const state = await stateResponse.json();
  assert.deepEqual(state.pack, { id: 'santa', version: 1 });
  assert.equal(state.me.id, playerId);
  assert.equal(state.players[0].disguise, 'happy');
  const storedEyes = await fetch(`${base}${state.myEyesUrl}`);
  assert.deepEqual(Buffer.from(await storedEyes.arrayBuffer()), image);
  const joinResponse = await fetch(`${base}/api/parties/GHJ234/players`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'New guest' }),
  });
  assert.equal(joinResponse.status, 201);
});

test('new parties persist their Santa pack and reject unavailable packs', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  assert.deepEqual((await call('GET', '/api/packs')).body, { packs: [{ id: 'santa', version: 1, label: 'Santa' }] });
  for (const pack of [undefined, 'santa']) {
    const created = await createHost({ name: 'Host', ...(pack && { pack }) });
    assert.equal(created.status, 201);
    const state = await call('GET', `/api/parties/${created.body.code}`, { token: created.body.token });
    assert.deepEqual(state.body.pack, { id: 'santa', version: 1 });
    const oldEtag = state.headers.get('etag').replace('-santa-1-', '-');
    assert.equal((await call('GET', `/api/parties/${created.body.code}`, {
      token: created.body.token, headers: { 'If-None-Match': oldEtag },
    })).status, 200);
  }
  for (const pack of ['missing', 'year-round', '__proto__', null, { id: 'santa' }]) {
    const response = await createHost({ name: 'Host', pack });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, 'Choose an available disguise pack');
  }
});

test('disabling a seasonal pack stops new parties without breaking existing parties', { skip }, async (t) => {
  const enabled = await serve(t, { config: { siteBrand: 'mask', seasonalPacks: ['santa'] } });
  const disabled = await serve(t, { config: { siteBrand: 'mask', seasonalPacks: [] } });
  const createdCodes = [];
  t.after(() => pool.query('DELETE FROM parties WHERE code = ANY($1::text[])', [createdCodes]));

  assert.deepEqual((await enabled.call('GET', '/api/packs')).body, {
    packs: [{ id: 'year-round', version: 1, label: 'Year-Round' }, { id: 'santa', version: 1, label: 'Santa' }],
  });
  assert.deepEqual((await disabled.call('GET', '/api/packs')).body, {
    packs: [{ id: 'year-round', version: 1, label: 'Year-Round' }],
  });
  const host = (await enabled.createHost({ name: 'Host', pack: 'santa' })).body;
  createdCodes.push(host.code);
  assert.equal((await disabled.createHost({ name: 'Host', pack: 'santa' })).status, 400);
  assert.deepEqual((await disabled.call('GET', `/api/parties/${host.code}`, { token: host.token })).body.pack, {
    id: 'santa', version: 1,
  });
  await allowPhotos(disabled.call, host.code, host.token);
  const upload = await disabled.call('PUT', `/api/parties/${host.code}/photo`, {
    token: host.token, body: photoForm(await photo('red'), { disguise: 'happy' }),
  });
  assert.equal(upload.status, 201);
  assert.equal(upload.body.players.find((player) => player.id === host.playerId).disguise, 'happy');
});

test('Mask parties retain their selected pack through uploading, guessing, and reveal', { skip }, async (t) => {
  const { base, call, createHost } = await serve(t, { config: { siteBrand: 'mask', seasonalPacks: ['santa'] } });
  const createdCodes = [];
  t.after(() => pool.query('DELETE FROM parties WHERE code = ANY($1::text[])', [createdCodes]));
  const defaultParty = await createHost({ name: 'Default host' });
  createdCodes.push(defaultParty.body.code);
  assert.deepEqual((await call('GET', `/api/parties/${defaultParty.body.code}`, {
    token: defaultParty.body.token,
  })).body.pack, { id: 'year-round', version: 1 });
  const seasonalParty = await createHost({ name: 'Santa host', pack: 'santa' });
  createdCodes.push(seasonalParty.body.code);
  assert.deepEqual((await call('GET', `/api/parties/${seasonalParty.body.code}`, {
    token: seasonalParty.body.token,
  })).body.pack, { id: 'santa', version: 1 });

  const host = (await createHost({ name: 'Host', pack: 'year-round' })).body;
  createdCodes.push(host.code);
  const guest = (await call('POST', `/api/parties/${host.code}/players`, { json: { name: 'Guest' } })).body;
  for (const player of [host, guest]) await allowPhotos(call, host.code, player.token);
  const noPhoto = (await call('GET', `/api/parties/${host.code}`, { token: host.token })).body;
  assert.equal(noPhoto.players.find((player) => player.id === host.playerId).disguise, 'detective');
  assert.equal((await call('POST', `/api/parties/${host.code}/start`, { token: host.token })).body.error, 'At least 2 players need photos to start');
  assert.equal((await call('PUT', `/api/parties/${host.code}/photo`, {
    token: host.token, body: photoForm(await photo('red'), { disguise: 'happy' }),
  })).body.error, 'Choose a valid disguise for this party');
  await allowPhotos(call, seasonalParty.body.code, seasonalParty.body.token);
  assert.equal((await call('PUT', `/api/parties/${seasonalParty.body.code}/photo`, {
    token: seasonalParty.body.token, body: photoForm(await photo('red'), { disguise: 'detective' }),
  })).body.error, 'Choose a valid disguise for this party');

  for (const disguise of ['headliner', 'inventor', 'host', 'entertainer', 'golfer', 'trailblazer']) {
    const uploaded = await call('PUT', `/api/parties/${host.code}/photo`, {
      token: host.token, body: photoForm(await photo('red'), { disguise }),
    });
    assert.equal(uploaded.status, 201);
    assert.equal(uploaded.body.players.find((player) => player.id === host.playerId).disguise, disguise);
  }
  for (const [player, color, disguise] of [[host, 'red', 'trailblazer'], [guest, 'blue', 'golfer']]) {
    const uploaded = await call('PUT', `/api/parties/${host.code}/photo`, {
      token: player.token, body: photoForm(await photo(color), { disguise }),
    });
    assert.equal(uploaded.status, 201);
  }
  assert.equal((await call('POST', `/api/parties/${host.code}/start`, { token: host.token })).status, 200);
  const guessing = (await call('GET', `/api/parties/${host.code}`, { token: guest.token })).body;
  assert.deepEqual(guessing.pack, { id: 'year-round', version: 1 });
  assert.deepEqual(new Set(guessing.santas.map((item) => item.disguise)), new Set(['trailblazer', 'golfer']));
  assert.ok(guessing.santas.every((disguise) => !disguise.faceUrl && !disguise.playerId));
  assert.ok(!JSON.stringify(guessing).includes('reveals/'));
  const eyes = await fetch(base + guessing.santas[0].eyesUrl);
  assert.equal(eyes.status, 200);
  assert.deepEqual(await sharp(Buffer.from(await eyes.arrayBuffer())).metadata().then(({ width, height }) => [width, height]), [420, 96]);

  const target = guessing.santas.find((disguise) => !disguise.isMine);
  const own = guessing.santas.find((disguise) => disguise.isMine);
  assert.equal((await call('PUT', `/api/parties/${host.code}/guesses/not-an-id`, {
    token: guest.token, json: { playerId: host.playerId },
  })).body.error, 'Disguise not found');
  assert.equal((await call('PUT', `/api/parties/${host.code}/guesses/${own.id}`, {
    token: guest.token, json: { playerId: host.playerId },
  })).body.error, "That's you! Guess the other disguises");
  assert.equal((await call('PUT', `/api/parties/${host.code}/guesses/${target.id}`, {
    token: guest.token, json: { playerId: host.playerId },
  })).status, 200);
  assert.equal((await call('PUT', `/api/parties/${host.code}/guesses/${target.id}`, {
    token: guest.token, json: { playerId: host.playerId },
  })).body.error, 'You already guessed this disguise');
  const revealed = (await call('POST', `/api/parties/${host.code}/reveal`, { token: guest.token })).body;
  assert.equal(revealed.santas.find((disguise) => disguise.playerId === host.playerId).disguise, 'trailblazer');
  assert.equal(revealed.leaderboard.find((player) => player.playerId === guest.playerId).score, 1);
});

test('fallback party names match the site without exposing a host name', () => {
  assert.equal(defaultPartyName(null), 'Santa party');
  assert.equal(defaultPartyName(null, 'mask'), 'Disguise party');
  assert.equal(defaultPartyName('Alex', 'mask'), 'Alex’s party');
  assert.equal(defaultPartyName('a'.repeat(40), 'mask'), 'Disguise party');
});

test('sharing requires reveal and works for account, guest, notification, and managed players', { skip }, async (t) => {
  const { base, call, createHost } = await serve(t, { config: { siteBrand: 'mask' } });
  const host = (await createHost({ name: 'Host' })).body;
  const { code } = host;
  t.after(() => pool.query('DELETE FROM parties WHERE code = $1', [code]));
  const guest = (await call('POST', `/api/parties/${code}/players`, { json: { name: 'Guest' } })).body;
  const child = await call('POST', `/api/parties/${code}/added-players`, { token: host.token, json: { name: 'Child' } });
  assert.equal(child.status, 201);
  const childId = child.body.players.find((player) => player.name === 'Child').id;
  for (const [player, color] of [[host, '#00ff00'], [guest, '#ff00ff']]) {
    await allowPhotos(call, code, player.token);
    assert.equal((await call('PUT', `/api/parties/${code}/photo`, {
      token: player.token, body: photoForm(await photo(color), { disguise: 'detective' }),
    })).status, 201);
  }
  assert.equal((await call('POST', `/api/parties/${code}/start`, { token: host.token })).status, 200);
  const notificationToken = randomBytes(32).toString('base64url');
  await pool.query('INSERT INTO notification_links (token_hash, player_id) VALUES ($1, $2)',
    [createHash('sha256').update(notificationToken).digest(), guest.playerId]);
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#292443' } }).png().toBuffer();
  const publish = (token, as) => {
    const body = new FormData();
    body.append('image', new Blob([image], { type: 'image/png' }), 'result.png');
    return call('POST', `/api/parties/${code}/share-cards${as ? `?as=${as}` : ''}`, { token, body });
  };
  for (const [token, as] of [[host.token], [guest.token], [notificationToken], [host.token, childId]]) {
    assert.equal((await publish(token, as)).status, 409);
  }
  assert.equal((await publish(host.token, guest.playerId)).status, 404);
  const guessing = (await call('GET', `/api/parties/${code}`, { token: guest.token })).body;
  const target = guessing.santas.find((item) => !item.isMine);
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${target.id}`, {
    token: guest.token, json: { playerId: host.playerId },
  })).status, 200);
  for (const [token, as] of [[host.token], [guest.token], [host.token, childId]]) {
    assert.equal((await call('POST', `/api/parties/${code}/reveal${as ? `?as=${as}` : ''}`, { token })).status, 200);
  }
  for (const [token, as, expectedColor] of [[host.token, undefined, 'green'], [guest.token, undefined, 'pink'], [notificationToken, undefined, 'pink'], [host.token, childId, 'none']]) {
    const result = await publish(token, as);
    assert.equal(result.status, 201);
    const url = new URL(result.body.imageUrl);
    const response = await fetch(`${base}${url.pathname}${url.search}`);
    assert.equal(response.status, 200);
    const { data, info } = await sharp(Buffer.from(await response.arrayBuffer())).extract({ left: 84, top: 112, width: 330, height: 386 }).raw().toBuffer({ resolveWithObject: true });
    const counts = { green: 0, pink: 0 };
    for (let i = 0; i < data.length; i += info.channels) {
      if (data[i] < 60 && data[i + 1] > 200 && data[i + 2] < 60) counts.green += 1;
      if (data[i] > 200 && data[i + 1] < 60 && data[i + 2] > 200) counts.pink += 1;
    }
    assert.equal(counts.green > 100, expectedColor === 'green');
    assert.equal(counts.pink > 100, expectedColor === 'pink');
  }

  const partyId = (await pool.query('SELECT id FROM parties WHERE code = $1', [code])).rows[0].id;
  let signalRead;
  let resumeRead;
  const started = new Promise((resolve) => { signalRead = resolve; });
  const resume = new Promise((resolve) => { resumeRead = resolve; });
  const delayedPool = {
    async connect() {
      const client = await pool.connect();
      let partyRead = false;
      return {
        async query(sql, ...args) {
          if (partyRead && !['COMMIT', 'ROLLBACK'].includes(sql)) {
            signalRead();
            await resume;
          }
          const result = await client.query(sql, ...args);
          if (sql.includes('SELECT id, code, name, phase, version, pack_id, pack_version FROM parties')) partyRead = true;
          return result;
        },
        release: () => client.release(),
      };
    },
  };
  const reading = createRepository(delayedPool).shareSnapshot(partyId);
  await started;
  try {
    assert.equal((await call('POST', `/api/parties/${code}/reopen-submissions`, { token: host.token })).status, 200);
  } finally {
    resumeRead();
  }
  const consistent = await reading;
  assert.equal(consistent.party.phase, 'reveal');
  assert.ok(consistent.snapshot.players.every((player) => player.revealed_at));
  assert.equal(consistent.snapshot.guesses.length, 1);
  assert.equal((await createRepository(pool).shareSnapshot(partyId)).party.phase, 'lobby');
});

test('each managed player gets a stable shuffled order and their own reveal', () => {
  const players = Array.from({ length: 10 }, (_, i) => ({
    id: `player-${i}`, name: `Player ${i}`, is_host: i === 0,
    added_by: i === 1 ? 'player-0' : null, revealed_at: i === 1 ? new Date() : null,
  }));
  const photos = players.map((player, i) => ({
    id: `photo-${i}`, player_id: player.id, eyes_key: `eyes/${i}`, face_key: `faces/${i}`,
    ...(i === 0 && { disguise: 'sneezy' }),
  }));
  const args = {
    me: players[0], party: { code: 'ABCDEF', phase: 'guessing', version: 1, pack_id: 'santa', pack_version: 1 },
    snapshot: { players, photos, guesses: [] }, storage: { url: (key) => key }, now: 0,
  };
  const state = buildState(args).state;
  const mine = state.views['player-0'];
  const added = state.views['player-1'];
  assert.notDeepEqual(mine.santas.map((santa) => santa.id), added.santas.map((santa) => santa.id));
  assert.deepEqual(mine.santas.map((santa) => santa.id), buildState(args).state.views['player-0'].santas.map((santa) => santa.id));
  assert.equal(mine.santas.filter((santa) => santa.isMine).length, 1);
  assert.equal(state.players[0].disguise, 'sneezy');
  assert.equal(state.players[1].disguise, 'happy');
  assert.equal(Object.hasOwn(state.players[2], 'disguise'), false);
  assert.equal(mine.santas.find((santa) => santa.isMine).disguise, 'sneezy');
  assert.equal(added.santas.find((santa) => santa.playerId === 'player-0').disguise, 'sneezy');
  assert.ok(mine.santas.every((santa) => !santa.faceUrl && !santa.playerId));
  assert.ok(added.santas.every((santa) => santa.faceUrl && santa.playerId));
});

test('final badges compare complete guessing speeds and reward accurate guesses and tricky Santas', () => {
  const players = ['A', 'B', 'C', 'D'].map((id) => ({
    id, name: id, is_host: id === 'A', added_by: id === 'D' ? 'A' : null, revealed_at: new Date(),
  }));
  const photos = ['A', 'B', 'C'].map((id) => ({
    id: `photo-${id}`, player_id: id, eyes_key: `eyes/${id}`, face_key: `faces/${id}`,
  }));
  const guess = (guesser, photo, choice, seconds) => ({
    guesser_id: guesser, photo_id: `photo-${photo}`, guessed_player_id: choice,
    created_at: new Date(seconds * 1000),
  });
  const guesses = [
    guess('A', 'B', 'B', 0), guess('A', 'C', 'C', 10),
    guess('B', 'A', 'C', 0), guess('B', 'C', 'C', 20),
    guess('C', 'A', 'B', 0), guess('C', 'B', 'A', 10),
    guess('D', 'A', 'C', 0), guess('D', 'B', 'B', 1),
  ];
  const args = { me: players[0], party: { code: 'ABCDEF', phase: 'reveal', version: 1, pack_id: 'santa', pack_version: 1 },
    snapshot: { players, photos, guesses }, storage: { url: (key) => key }, now: 0 };
  const state = buildState(args).state;
  const badges = Object.fromEntries(state.leaderboard.map((row) => [row.playerId, row.badges]));
  assert.deepEqual(badges.A, ['perfect-detective', 'fastest', 'master-of-disguise', 'sneakiest-santa']);
  assert.deepEqual(badges.B, ['slowest']);
  assert.deepEqual(badges.C, ['fastest']);
  assert.deepEqual(badges.D, [], 'incomplete players do not qualify for speed or perfect badges');
  assert.deepEqual(state.views.D.leaderboard, state.views.A.leaderboard);

  guesses.push(guess('D', 'C', 'C', 10));
  const completed = buildState(args).state.leaderboard;
  assert.ok(completed.find((row) => row.playerId === 'D').badges.includes('fastest'),
    'compare average intervals when a player has more Santas to guess');
  guesses[guesses.length - 1].created_at = undefined;
  assert.ok(!buildState(args).state.leaderboard.find((row) => row.playerId === 'D').badges.includes('fastest'),
    'missing timing data does not qualify for speed badges');

  args.party.phase = 'guessing';
  const provisional = buildState(args).state;
  assert.ok(provisional.leaderboard.every((row) => !Object.hasOwn(row, 'badges')));
  assert.ok(provisional.views.D.leaderboard.every((row) => !Object.hasOwn(row, 'badges')));
});

test('badges handle tied or insufficient results without inventing awards', () => {
  const players = ['A', 'B', 'C'].map((id) => ({
    id, name: id, is_host: id === 'A', added_by: null, revealed_at: new Date(),
  }));
  const photos = players.map(({ id }) => ({
    id: `photo-${id}`, player_id: id, eyes_key: `eyes/${id}`, face_key: `faces/${id}`,
  }));
  const guess = (guesser, photo, choice, seconds) => ({
    guesser_id: guesser, photo_id: `photo-${photo}`, guessed_player_id: choice,
    created_at: new Date(seconds * 1000),
  });
  const args = { me: players[0], party: { code: 'ABCDEF', phase: 'reveal', version: 1, pack_id: 'santa', pack_version: 1 },
    snapshot: { players, photos, guesses: [guess('A', 'B', 'C', 0), guess('B', 'A', 'C', 0)] },
    storage: { url: (key) => key }, now: 0 };
  let badges = Object.fromEntries(buildState(args).state.leaderboard.map((row) => [row.playerId, row.badges]));
  assert.deepEqual(badges, { A: ['sneakiest-santa'], B: ['sneakiest-santa'], C: [] });

  args.snapshot.guesses = [
    guess('A', 'B', 'B', 0), guess('A', 'C', 'C', 10),
    guess('B', 'A', 'A', 0), guess('B', 'C', 'C', 10),
  ];
  badges = Object.fromEntries(buildState(args).state.leaderboard.map((row) => [row.playerId, row.badges]));
  assert.deepEqual(badges, { A: ['perfect-detective'], B: ['perfect-detective'], C: [] },
    'equal speeds and no incorrect guesses do not produce speed or disguise badges');
});

test('new Santa submissions notify the host, persist, and retry after guessing starts', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  const { code, host, ava } = await party(call, createHost);
  t.after(() => pool.query('DELETE FROM parties WHERE code = $1', [code]));
  const hostEmail = (await call('GET', '/api/auth/session', { token: host.token })).body.user.email;
  const child = (await call('POST', `/api/parties/${code}/added-players`, {
    token: host.token, json: { name: 'Child' },
  })).body.players.find((player) => player.name === 'Child');
  await allowPhotos(call, code, host.token, child.id);
  const upload = (token, as) => call('PUT', `/api/parties/${code}/photo${as ? `?as=${as}` : ''}`, {
    token, body: photoForm(image),
  });
  const image = await photo('red');
  assert.equal((await upload(host.token)).status, 201);
  assert.deepEqual((await call('GET', `/api/parties/${code}`, { token: host.token })).body.submissions, []);
  assert.equal((await upload(ava.token)).status, 201);
  assert.equal((await upload(ava.token)).status, 201, 'replacing a photo is not a new submission');
  assert.equal((await upload(host.token, child.id)).status, 201);
  const lobby = (await call('GET', `/api/parties/${code}`, { token: host.token })).body;
  assert.deepEqual(new Set(lobby.submissions.map((entry) => entry.name)), new Set(['Ava', 'Child']));
  assert.ok(lobby.submissions.every((entry) => entry.emailStatus === 'pending'));
  assert.equal((await call('GET', `/api/parties/${code}`, { token: ava.token })).body.submissions, undefined);

  const { rows: [hostRow] } = await pool.query('SELECT account_id FROM players WHERE id = $1', [host.playerId]);
  await pool.query('UPDATE players SET account_id = NULL WHERE id = $1', [host.playerId]);
  const repository = createRepository(pool);
  assert.equal(await repository.claimSubmissionNotification({ tokenHash: randomBytes(32), leaseId: randomUUID() }), null,
    'submissions wait when the host has no email address');
  await pool.query('UPDATE players SET account_id = $2 WHERE id = $1', [host.playerId, hostRow.account_id]);

  const messages = [];
  let failAva = true;
  const worker = createNotificationWorker({
    repository, clientOrigin: 'https://example.com',
    sendGuessEmail: async () => {},
    sendSubmissionEmail: async (message) => {
      if (message.playerName === 'Ava' && failAva) throw new Error('test failure');
      messages.push(message);
    },
  });
  await worker.run();
  const pending = (await call('GET', `/api/parties/${code}`, { token: host.token })).body;
  assert.equal(pending.submissions.find((entry) => entry.name === 'Ava').emailStatus, 'retrying');
  assert.equal(pending.submissions.find((entry) => entry.name === 'Child').emailStatus, 'sent');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].email, hostEmail);
  const link = new URL(messages[0].link);
  const token = new URLSearchParams(link.hash.slice(1)).get('access');
  assert.equal(link.pathname, `/p/${code}`);
  assert.equal((await call('GET', `/api/parties/${code}/notification-access`, { token })).body.me.id, host.playerId);
  assert.equal((await call('POST', `/api/parties/${code}/start`, { token: host.token })).status, 200);
  failAva = false;
  await pool.query("UPDATE submission_notifications SET next_attempt = now() WHERE player_id = $1", [ava.playerId]);
  await worker.run();
  await worker.run();
  assert.deepEqual(messages.map((message) => message.playerName).sort(), ['Ava', 'Child']);
  const final = (await call('GET', `/api/parties/${code}`, { token: host.token })).body;
  assert.ok(final.submissions.every((entry) => entry.emailStatus === 'sent'));
});

test('seen submission updates stay hidden across host sessions without cancelling emails', { skip }, async (t) => {
  const { call, createHost, signIn } = await serve(t);
  const { code, host, ava, ben } = await party(call, createHost);
  t.after(() => pool.query('DELETE FROM parties WHERE code = $1', [code]));
  const image = await photo('red');
  const upload = (player) => call('PUT', `/api/parties/${code}/photo`, {
    token: player.token, body: photoForm(image),
  });
  assert.equal((await upload(ava)).status, 201);
  const path = `/api/parties/${code}/submission-notifications/seen`;
  const json = { playerIds: [ava.playerId] };
  assert.equal((await call('POST', path, { token: ava.token, json })).status, 403);
  assert.equal((await call('POST', path, { token: host.token, json: { playerIds: [] } })).status, 400);
  assert.equal((await call('POST', path, {
    token: host.token, json: { playerIds: [ava.playerId, randomUUID()] },
  })).status, 404);
  const before = await call('GET', `/api/parties/${code}`, { token: host.token });
  assert.equal(before.body.submissions.length, 1, 'invalid batches do not mark any update seen');
  const seen = await call('POST', path, { token: host.token, json });
  assert.equal(seen.status, 200);
  assert.deepEqual(seen.body.submissions, []);
  assert.notEqual(seen.headers.get('etag'), before.headers.get('etag'));
  const repeated = await call('POST', path, { token: host.token, json });
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.version, seen.body.version, 'repeated acknowledgements are idempotent');
  const email = (await call('GET', '/api/auth/session', { token: host.token })).body.user.email;
  await pool.query("UPDATE login_codes SET sent_at = now() - interval '2 minutes' WHERE email = $1", [email]);
  const otherDevice = await signIn(email);
  assert.deepEqual((await call('GET', `/api/parties/${code}`, { cookie: otherDevice.cookie })).body.submissions, []);
  assert.equal((await upload(ava)).status, 201);
  assert.equal((await upload(ben)).status, 201);
  const current = (await call('GET', `/api/parties/${code}`, { token: host.token })).body;
  assert.deepEqual(current.submissions.map((entry) => entry.playerId), [ben.playerId],
    'photo replacements stay hidden but new submissions appear');
  const repository = createRepository(pool);
  const claim = await repository.claimSubmissionNotification({ tokenHash: randomBytes(32), leaseId: randomUUID() });
  assert.equal(claim.player_name, 'Ava', 'seen in-app updates still queue host emails');
});

test('guessing notifications retry and provide private party-scoped access', { skip }, async (t) => {
  const { call, createHost, signIn } = await serve(t);
  const { code, host, ava, ben } = await party(call, createHost);
  const noEmail = await call('POST', `/api/parties/${code}/players`, { json: { name: 'No email' } });
  assert.equal(noEmail.status, 201);
  const noEmailState = await call('GET', `/api/parties/${code}`, { token: noEmail.body.token });
  assert.equal(noEmailState.body.players.find((player) => player.id === noEmail.body.playerId).canNotify, false);
  assert.equal((await call('POST', `/api/parties/${code}/players`, { json: { name: 'Bad email', email: 'invalid' } })).status, 400);
  await pool.query('UPDATE players SET notification_email = NULL WHERE id = $1', [ava.playerId]);
  const child = (await call('POST', `/api/parties/${code}/added-players`, {
    token: ben.token, json: { name: 'Child' },
  })).body.players.find((player) => player.name === 'Child');
  for (const [player, color] of [[host, 'red'], [ben, 'blue']]) {
    assert.equal((await call('PUT', `/api/parties/${code}/photo`, {
      token: player.token, body: photoForm(await photo(color)),
    })).status, 201);
  }
  const lobby = (await call('GET', `/api/parties/${code}`, { token: host.token })).body;
  assert.equal(lobby.players.find((player) => player.id === ava.playerId).canNotify, false);
  assert.equal(lobby.players.find((player) => player.id === child.id).canNotify, true);
  assert.ok(!JSON.stringify(lobby.players).includes('ben@example.com'));
  assert.equal((await call('POST', `/api/parties/${code}/start`, { token: host.token })).status, 200);
  const queued = await pool.query('SELECT player_id FROM guess_notifications ORDER BY player_id');
  assert.deepEqual(new Set(queued.rows.map((row) => row.player_id)), new Set([host.playerId, ben.playerId]));

  const abandonedToken = randomBytes(32).toString('base64url');
  const repository = createRepository(pool);
  const abandoned = await repository.claimGuessNotification({
    tokenHash: createHash('sha256').update(abandonedToken).digest(), leaseId: randomUUID(),
  });
  assert.ok(abandoned);
  await pool.query("UPDATE guess_notifications SET lease_until = now() - interval '1 second' WHERE player_id = $1", [abandoned.player_id]);
  const messages = [];
  let failBen = true;
  const worker = createNotificationWorker({
    repository, clientOrigin: 'https://example.com',
    sendSubmissionEmail: async () => {},
    sendGuessEmail: async (message) => {
      if (message.email === 'ben@example.com' && failBen) throw new Error('test failure');
      messages.push(message);
    },
  });
  await worker.run();
  assert.equal((await call('GET', `/api/parties/${code}`, { token: abandonedToken })).body.me.id, abandoned.player_id,
    'a link sent before a worker crash remains valid after retry');
  const pending = (await call('GET', `/api/parties/${code}`, { token: host.token })).body;
  assert.equal(pending.players.find((player) => player.id === ben.playerId).notificationStatus, 'retrying');
  assert.equal(pending.players.find((player) => player.id === host.playerId).notificationStatus, 'sent');
  assert.equal(messages.length, 1);
  const hostLink = new URL(messages[0].link);
  const hostToken = new URLSearchParams(hostLink.hash.slice(1)).get('access');
  assert.equal(hostLink.pathname, `/p/${code}`);
  assert.equal((await call('GET', `/api/parties/${code}`, { token: hostToken })).body.me.id, host.playerId);
  assert.equal((await call('GET', '/api/auth/session', { token: hostToken })).body.user, null);
  const otherHost = (await createHost({ name: 'Other host' })).body;
  assert.equal((await call('GET', `/api/parties/${otherHost.code}`, { token: hostToken })).status, 401);

  failBen = false;
  await pool.query("UPDATE guess_notifications SET next_attempt = now() WHERE player_id = $1", [ben.playerId]);
  await worker.run();
  const benToken = new URLSearchParams(new URL(messages.find((message) => message.email === 'ben@example.com').link).hash.slice(1)).get('access');
  const benState = await call('GET', `/api/parties/${code}`, { token: benToken, cookie: host.token });
  assert.equal(benState.body.me.id, ben.playerId, 'the link selects its own player even in another account session');
  assert.ok(benState.body.views[child.id], 'the link retains access to managed players');
  assert.equal((await call('GET', `/api/parties/${code}/notification-access`, {
    token: 'x'.repeat(43), cookie: host.token,
  })).status, 401, 'an account session cannot validate an invalid notification link');
  assert.equal((await call('GET', `/api/parties/${code}/notification-access`, {
    token: benToken, cookie: host.token,
  })).body.me.id, ben.playerId);
  assert.equal((await call('GET', `/api/parties/${code}`, { token: 'x'.repeat(43) })).status, 401);
  const benAccount = await signIn('ben@example.com', [{ code, token: benToken }]);
  assert.deepEqual(benAccount.body.claimed, [code], 'a notification link can be linked after email verification');
  await worker.run();
  assert.equal(messages.length, 2, 'sent notifications are not sent again');

  const changed = await call('PUT', `/api/parties/${code}/notification-email`, {
    token: benToken, json: { email: 'new-ben@example.com' },
  });
  assert.equal(changed.status, 200);
  assert.equal((await call('GET', `/api/parties/${code}`, { token: benToken })).status, 401, 'changing email revokes old links');
  assert.equal((await call('GET', `/api/parties/${code}`, { token: changed.body.replacementToken })).body.me.id, ben.playerId);
  const unchanged = await call('PUT', `/api/parties/${code}/notification-email`, {
    token: changed.body.replacementToken, json: { email: 'new-ben@example.com' },
  });
  assert.equal(unchanged.body.replacementToken, undefined, 'saving the same email preserves access');
  assert.equal((await call('GET', `/api/parties/${code}`, { token: changed.body.replacementToken })).status, 200);
  await worker.run();
  assert.ok(messages.some((message) => message.email === 'new-ben@example.com'));
  assert.equal((await call('PUT', `/api/parties/${code}/notification-email`, {
    token: ava.token, json: { email: 'ava@example.com' },
  })).status, 200);
  await worker.run();
  assert.ok(messages.some((message) => message.email === 'ava@example.com'), 'late email is notified during guessing');
  await pool.query("UPDATE parties SET created_at = now() - interval '31 days' WHERE code = $1", [code]);
  assert.equal((await call('GET', `/api/parties/${code}`, { token: hostToken })).status, 401);
});

test('only the host can reopen submissions and restart notifications safely', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  const { code, host, ava } = await party(call, createHost);
  t.after(() => pool.query('DELETE FROM parties WHERE code = $1', [code]));
  const image = await photo('red');
  for (const player of [host, ava]) {
    assert.equal((await call('PUT', `/api/parties/${code}/photo`, { token: player.token, body: photoForm(image) })).status, 201);
  }
  assert.equal((await call('POST', `/api/parties/${code}/reopen-submissions`, { token: host.token })).status, 409);
  const started = await call('POST', `/api/parties/${code}/start`, { token: host.token });
  assert.equal(started.status, 200);
  assert.equal((await call('POST', `/api/parties/${code}/reopen-submissions`, { token: ava.token })).status, 403);

  const oldToken = randomBytes(32).toString('base64url');
  const leaseId = randomUUID();
  await pool.query('INSERT INTO notification_links (token_hash, player_id) VALUES ($1, $2)',
    [createHash('sha256').update(oldToken).digest(), ava.playerId]);
  await pool.query("UPDATE guess_notifications SET status = 'sending', lease_id = $2 WHERE player_id = $1", [ava.playerId, leaseId]);
  const reopened = await call('POST', `/api/parties/${code}/reopen-submissions`, { token: host.token });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.phase, 'lobby');
  assert.equal(reopened.body.players.find((player) => player.id === ava.playerId).hasPhoto, true);
  assert.notEqual(reopened.headers.get('etag'), started.headers.get('etag'));
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM guess_notifications WHERE player_id = $1', [ava.playerId])).rows[0].n, 0);
  assert.equal((await call('GET', `/api/parties/${code}/notification-access`, { token: oldToken })).body.phase, 'lobby');
  assert.equal((await call('PUT', `/api/parties/${code}/photo`, { token: ava.token, body: photoForm(image) })).status, 201);
  const newPlayer = await call('POST', `/api/parties/${code}/players`, { json: { name: 'New', email: 'new@example.com' } });
  assert.equal(newPlayer.status, 201);

  const restarted = await call('POST', `/api/parties/${code}/start`, { token: host.token });
  assert.equal(restarted.body.phase, 'guessing');
  const partyId = (await pool.query('SELECT id FROM parties WHERE code = $1', [code])).rows[0].id;
  await createRepository(pool).finishGuessNotification({ playerId: ava.playerId, partyId, leaseId, sent: true });
  const notification = (await pool.query('SELECT status, lease_id FROM guess_notifications WHERE player_id = $1', [ava.playerId])).rows[0];
  assert.deepEqual(notification, { status: 'pending', lease_id: null }, 'an old in-flight send cannot mark a new notification as sent');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM guess_notifications WHERE player_id = $1', [newPlayer.body.playerId])).rows[0].n, 1);
  const view = (await call('GET', `/api/parties/${code}`, { token: ava.token })).body;
  const target = view.santas.find((santa) => !santa.isMine);
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${target.id}`, {
    token: ava.token, json: { playerId: host.playerId },
  })).status, 200);
  const reset = await call('POST', `/api/parties/${code}/reopen-submissions`, { token: host.token });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.phase, 'lobby');
  assert.ok(reset.body.players.every((player) => player.guessCount === 0 && !player.revealed));
  assert.equal((await call('PUT', `/api/parties/${code}/photo`, { token: ava.token, body: photoForm(image) })).status, 201);
  await call('POST', `/api/parties/${code}/start`, { token: host.token });
  const replay = (await call('GET', `/api/parties/${code}`, { token: ava.token })).body;
  assert.ok(replay.santas.every((santa) => !santa.myGuess), 'restarted guessing has no old guesses');
});

test('reopening a fully revealed party resets guesses and managed-player reveals', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  const { code, host, ava, ben } = await party(call, createHost);
  t.after(() => pool.query('DELETE FROM parties WHERE code = $1', [code]));
  const image = await photo('green');
  for (const player of [host, ava]) await call('PUT', `/api/parties/${code}/photo`, { token: player.token, body: photoForm(image) });
  const child = (await call('POST', `/api/parties/${code}/added-players`, {
    token: host.token, json: { name: 'Child' },
  })).body.players.find((player) => player.name === 'Child');
  await call('POST', `/api/parties/${code}/start`, { token: host.token });
  const revealed = await call('POST', `/api/parties/${code}/reveal?as=${child.id}`, { token: host.token });
  assert.equal(revealed.status, 200);
  assert.equal(revealed.body.players.find((player) => player.id === child.id).guessCount, 0);
  const view = (await call('GET', `/api/parties/${code}`, { token: ava.token })).body;
  const target = view.santas.find((santa) => !santa.isMine);
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${target.id}`, {
    token: ava.token, json: { playerId: host.playerId },
  })).status, 200);
  for (const player of [host, ava, ben]) {
    const result = await call('POST', `/api/parties/${code}/reveal`, { token: player.token });
    assert.equal(result.status, 200);
  }
  assert.equal((await call('GET', `/api/parties/${code}`, { token: host.token })).body.phase, 'reveal');
  const reopened = await call('POST', `/api/parties/${code}/reopen-submissions`, { token: host.token });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.phase, 'lobby');
  assert.ok(reopened.body.players.every((player) => !player.revealed && player.guessCount === 0));
  await call('POST', `/api/parties/${code}/start`, { token: host.token });
  const replay = (await call('GET', `/api/parties/${code}`, { token: host.token })).body;
  assert.equal(replay.views[child.id].revealed, false);
  assert.ok(replay.views[child.id].santas.every((santa) => !santa.faceUrl && !santa.playerId));
  assert.equal((await call('GET', `/api/parties/${code}`, { token: ava.token })).body.santas.find((santa) => santa.id === target.id).myGuess, null);
});

test('only the host can end guessing early and finalize saved scores for everyone', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  const { code, host, ava, ben } = await party(call, createHost);
  t.after(() => pool.query('DELETE FROM parties WHERE code = $1', [code]));
  const child = (await call('POST', `/api/parties/${code}/added-players`, {
    token: ava.token, json: { name: 'Not playing' },
  })).body.players.find((player) => player.name === 'Not playing');
  const image = await photo('green');
  for (const player of [host, ava]) {
    await call('PUT', `/api/parties/${code}/photo`, { token: player.token, body: photoForm(image) });
  }
  const endPath = `/api/parties/${code}/end-guessing`;
  assert.equal((await call('POST', endPath, { token: host.token })).status, 409);
  await call('POST', `/api/parties/${code}/start`, { token: host.token });
  assert.equal((await call('POST', endPath)).status, 401);
  assert.equal((await call('POST', endPath, { token: ava.token })).status, 403);
  const view = (await call('GET', `/api/parties/${code}`, { token: ava.token })).body;
  const target = view.santas.find((santa) => !santa.isMine);
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${target.id}`, {
    token: ava.token, json: { playerId: host.playerId },
  })).status, 200);
  await call('POST', `/api/parties/${code}/reveal`, { token: host.token });
  const before = (await call('GET', `/api/parties/${code}`, { token: host.token })).body;
  const ended = await call('POST', endPath, { token: host.token });
  assert.equal(ended.status, 200, 'host can end even after their own reveal');
  assert.equal(ended.body.phase, 'reveal');
  assert.equal(ended.body.version, before.version + 1);
  assert.ok(ended.body.players.every((player) => player.revealed));
  assert.equal(ended.body.leaderboard.find((row) => row.playerId === ava.playerId).score, 1);
  assert.equal(ended.body.leaderboard.find((row) => row.playerId === child.id).score, 0);
  assert.ok(ended.body.leaderboard.every((row) => Array.isArray(row.badges)));
  const avaFinal = (await call('GET', `/api/parties/${code}`, { token: ava.token })).body;
  assert.equal(avaFinal.views[child.id].revealed, true);
  assert.ok(avaFinal.views[child.id].santas.every((santa) => santa.faceUrl));
  assert.deepEqual(avaFinal.views[child.id].leaderboard, ended.body.leaderboard);
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${target.id}`, {
    token: ben.token, json: { playerId: host.playerId },
  })).status, 409);
  assert.equal((await call('POST', endPath, { token: host.token })).status, 409);
});

test('a concurrent guess and host finalization produce a locked, consistent score', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  const { code, host, ava } = await party(call, createHost);
  t.after(() => pool.query('DELETE FROM parties WHERE code = $1', [code]));
  const image = await photo('blue');
  for (const player of [host, ava]) {
    await call('PUT', `/api/parties/${code}/photo`, { token: player.token, body: photoForm(image) });
  }
  await call('POST', `/api/parties/${code}/start`, { token: host.token });
  const view = (await call('GET', `/api/parties/${code}`, { token: ava.token })).body;
  const target = view.santas.find((santa) => !santa.isMine);
  const [ended, guessed] = await Promise.all([
    call('POST', `/api/parties/${code}/end-guessing`, { token: host.token }),
    call('PUT', `/api/parties/${code}/guesses/${target.id}`, { token: ava.token, json: { playerId: host.playerId } }),
  ]);
  assert.equal(ended.status, 200);
  assert.ok([200, 409].includes(guessed.status));
  const final = (await call('GET', `/api/parties/${code}`, { token: ava.token })).body;
  assert.equal(final.phase, 'reveal');
  assert.ok(final.players.every((player) => player.revealed));
  assert.equal(final.leaderboard.find((row) => row.playerId === ava.playerId).score, guessed.status === 200 ? 1 : 0);
  assert.deepEqual(ended.body.leaderboard, final.leaderboard);
});

test('skipping local players preserves saved guesses and lets the party finish', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  const { code, host, ava, ben } = await party(call, createHost);
  t.after(() => pool.query('DELETE FROM parties WHERE code = $1', [code]));
  const children = [];
  for (const name of ['Partial player', 'Not playing']) {
    const added = await call('POST', `/api/parties/${code}/added-players`, { token: ava.token, json: { name } });
    children.push(added.body.players.find((player) => player.name === name));
  }
  const [partial, absent] = children;
  const image = await photo('red');
  for (const player of [host, ava]) {
    await call('PUT', `/api/parties/${code}/photo`, { token: player.token, body: photoForm(image) });
  }
  await call('POST', `/api/parties/${code}/start`, { token: host.token });
  const view = (await call('GET', `/api/parties/${code}`, { token: ava.token })).body;
  const target = view.santas.find((santa) => !santa.isMine);
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${target.id}?as=${partial.id}`, {
    token: ava.token, json: { playerId: host.playerId },
  })).status, 200);
  assert.equal((await call('POST', `/api/parties/${code}/reveal?as=${partial.id}`, { token: ben.token })).status, 404);
  const skipped = await call('POST', `/api/parties/${code}/reveal?as=${partial.id}`, { token: ava.token });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.body.views[partial.id].revealed, true);
  assert.equal(skipped.body.views[ava.playerId].revealed, false);
  assert.equal(skipped.body.views[partial.id].leaderboard.find((row) => row.playerId === partial.id).score, 1);
  const other = view.santas.find((santa) => santa.id !== target.id);
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${other.id}?as=${partial.id}`, {
    token: ava.token, json: { playerId: ava.playerId },
  })).status, 409);
  for (const player of [host, ava, ben]) {
    assert.equal((await call('POST', `/api/parties/${code}/reveal`, { token: player.token })).status, 200);
  }
  const final = await call('POST', `/api/parties/${code}/reveal?as=${absent.id}`, { token: ava.token });
  assert.equal(final.status, 200);
  assert.equal(final.body.phase, 'reveal', 'last skipped player no longer holds up the party');
  assert.ok(final.body.players.every((player) => player.revealed));
  assert.equal(final.body.views[absent.id].leaderboard.find((row) => row.playerId === absent.id).score, 0);
});

test('a concurrent guess cannot survive reopening submissions', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  const { code, host, ava } = await party(call, createHost);
  t.after(() => pool.query('DELETE FROM parties WHERE code = $1', [code]));
  const image = await photo('blue');
  for (const player of [host, ava]) await call('PUT', `/api/parties/${code}/photo`, { token: player.token, body: photoForm(image) });
  await call('POST', `/api/parties/${code}/start`, { token: host.token });
  const view = (await call('GET', `/api/parties/${code}`, { token: ava.token })).body;
  const target = view.santas.find((santa) => !santa.isMine);
  const [reopen, guess] = await Promise.all([
    call('POST', `/api/parties/${code}/reopen-submissions`, { token: host.token }),
    call('PUT', `/api/parties/${code}/guesses/${target.id}`, { token: ava.token, json: { playerId: host.playerId } }),
  ]);
  assert.equal(reopen.status, 200);
  assert.ok([200, 409].includes(guess.status));
  const state = (await call('GET', `/api/parties/${code}`, { token: host.token })).body;
  assert.equal(state.phase, 'lobby');
  assert.equal(state.players.find((player) => player.id === ava.playerId).guessCount, 0);
});

test('reopening and finishing an in-flight guessing email do not deadlock', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  const { code, host, ava } = await party(call, createHost);
  t.after(() => pool.query('DELETE FROM parties WHERE code = $1', [code]));
  const image = await photo('red');
  for (const player of [host, ava]) await call('PUT', `/api/parties/${code}/photo`, { token: player.token, body: photoForm(image) });
  await call('POST', `/api/parties/${code}/start`, { token: host.token });
  const partyId = (await pool.query('SELECT id FROM parties WHERE code = $1', [code])).rows[0].id;
  const leaseId = randomUUID();
  await pool.query("UPDATE guess_notifications SET status = 'sending', lease_id = $2 WHERE player_id = $1", [ava.playerId, leaseId]);
  const client = await pool.connect();
  let finishing;
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM parties WHERE id = $1 FOR UPDATE', [partyId]);
    finishing = createRepository(pool).finishGuessNotification({ playerId: ava.playerId, partyId, leaseId, sent: true });
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt += 1) {
      const result = await pool.query(`
        SELECT EXISTS (SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%parties%') AS waiting`);
      waiting = result.rows[0].waiting;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(waiting, 'the email completion must wait for the party lock');
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query('DELETE FROM guess_notifications WHERE player_id = $1', [ava.playerId]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
    if (finishing) await finishing;
  }
});

test('ad events persist totals and expose exactly 30 zero-filled UTC days only to the admin', { skip }, async (t) => {
  const { call, signIn } = await serve(t);
  t.after(() => pool.query('DELETE FROM monitor_ad_daily'));
  t.after(() => pool.query('DELETE FROM login_codes WHERE email = $1', ['mitchell.leefers@gmail.com']));
  const adminUser = await signIn('mitchell.leefers@gmail.com');
  const before = (await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie })).body;
  assert.ok(before.ad_started_at);
  assert.equal(before.ad_daily.length, 30);
  assert.ok(before.ad_daily.every((day) => day.impressions === 0 && day.clicks === 0));
  for (const placement of ['home', 'home-top', 'lobby', 'guessing', 'results']) {
    assert.equal((await call('POST', '/api/monitor/ad-events', { json: { placement, event: 'impression' } })).status, 204);
  }
  await Promise.all(['ios', 'android', 'website', 'website'].map(async (destination) => {
    assert.equal((await call('POST', '/api/monitor/ad-events', {
      json: { placement: 'home', event: 'click', destination },
    })).status, 204);
  }));
  const dates = (await pool.query(`
    INSERT INTO monitor_ad_daily (day, placement, impressions, clicks)
    VALUES ((now() AT TIME ZONE 'UTC')::date - 2, 'results', 7, 2),
      ((now() AT TIME ZONE 'UTC')::date - 29, 'results', 5, 1),
      ((now() AT TIME ZONE 'UTC')::date - 30, 'results', 8, 3)
    RETURNING to_char(day, 'YYYY-MM-DD') AS day`)).rows.map((row) => row.day);
  const stats = await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie });
  assert.equal(stats.headers.get('cache-control'), 'no-store');
  assert.equal(Number(stats.body.ad_impressions), 25);
  assert.equal(Number(stats.body.ad_clicks), 10);
  assert.equal(stats.body.ad_daily.length, 30);
  assert.deepEqual(stats.body.ad_daily[0], { day: dates[1], impressions: 5, clicks: 1 });
  const today = (await pool.query("SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day")).rows[0].day;
  assert.deepEqual(stats.body.ad_daily[29], { day: today, impressions: 5, clicks: 4 });
  assert.deepEqual(stats.body.ad_daily[27], { day: dates[0], impressions: 7, clicks: 2 });
  assert.ok(stats.body.ad_daily.filter((_, index) => ![0, 27, 29].includes(index))
    .every((day) => day.impressions === 0 && day.clicks === 0));
  assert.ok(!stats.body.ad_daily.some((day) => day.day === dates[2]), '30 days ago is outside the chart');
  await migrate(pool);
  const persisted = (await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie })).body;
  assert.deepEqual(persisted.ad_daily, stats.body.ad_daily);
  assert.equal(persisted.ad_started_at, before.ad_started_at, 'migration does not reset tracking start');
  assert.equal((await call('GET', '/api/monitor/stats')).status, 401);
  const other = await signIn();
  assert.equal((await call('GET', '/api/monitor/stats', { cookie: other.cookie })).status, 403);
});

test('ad tracking rejects invalid or cross-site events without incrementing counts', { skip }, async (t) => {
  const { call, signIn } = await serve(t);
  t.after(() => pool.query('DELETE FROM login_codes WHERE email = $1', ['mitchell.leefers@gmail.com']));
  const adminUser = await signIn('mitchell.leefers@gmail.com');
  const before = (await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie })).body;
  for (const json of [
    {}, { placement: 'elsewhere', event: 'impression' }, { placement: 'home', event: 'view' },
    { placement: 'home', event: 'click' }, { placement: 'home', event: 'click', destination: 'arbitrary-url' },
    { placement: 'home', event: 'impression', destination: 'ios' },
  ]) {
    assert.equal((await call('POST', '/api/monitor/ad-events', { json })).status, 400);
  }
  const json = { placement: 'home', event: 'impression' };
  assert.equal((await call('POST', '/api/monitor/ad-events', {
    json, headers: { 'X-Santa-Request': '0' },
  })).status, 403);
  assert.equal((await call('POST', '/api/monitor/ad-events', {
    json, headers: { 'Sec-Fetch-Site': 'cross-site' },
  })).status, 403);
  const after = (await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie })).body;
  assert.equal(after.ad_impressions, before.ad_impressions);
  assert.equal(after.ad_clicks, before.ad_clicks);
});

test('monitor requires the admin session and counts visits and retained parties', { skip }, async (t) => {
  const { call, signIn } = await serve(t);
  t.after(() => pool.query('DELETE FROM login_codes WHERE email = $1', ['mitchell.leefers@gmail.com']));
  assert.equal((await call('GET', '/api/monitor/stats')).status, 401);
  const other = await signIn();
  assert.equal((await call('GET', '/api/monitor/stats', { cookie: other.cookie })).status, 403);
  const adminUser = await signIn('mitchell.leefers@gmail.com');
  const before = (await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie })).body;

  const visit = await call('POST', '/api/monitor/visit');
  assert.equal(visit.status, 204);
  const visitorCookie = visit.headers.getSetCookie().find((value) => value.startsWith('santa-visitor='));
  assert.match(visitorCookie, /HttpOnly/i);
  assert.match(visitorCookie, /SameSite=Lax/i);
  assert.equal((await call('POST', '/api/monitor/visit', { cookie: visitorCookie.split(';')[0] })).status, 204);
  assert.equal((await call('POST', '/api/monitor/visit', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const created = await call('POST', '/api/parties', { cookie: other.cookie, json: { name: 'Host' } });
  assert.equal(created.status, 201);
  assert.equal((await call('POST', `/api/parties/${created.body.code}/players`, { json: { name: 'Guest', email: 'guest@example.com' } })).status, 201);

  const stats = await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie });
  assert.equal(stats.headers.get('cache-control'), 'no-store');
  assert.equal(Number(stats.body.browsers), Number(before.browsers) + 1);
  assert.equal(Number(stats.body.page_loads), Number(before.page_loads) + 2);
  assert.equal(Number(stats.body.parties_created), Number(before.parties_created) + 1);
  assert.equal(Number(stats.body.active_parties), Number(before.active_parties) + 1);
  assert.equal(Number(stats.body.active_players), Number(before.active_players) + 2);
  const today = stats.body.history.at(-1);
  for (const metric of ['browsers_7d', 'active_parties', 'active_players']) {
    assert.equal(Number(today[metric]), Number(stats.body[metric]), `${metric} matches its card`);
  }
  const previousToday = before.history.at(-1);
  assert.equal(today.browsers, previousToday.browsers + 1, 'repeat loads from the same browser count once');
  assert.equal(today.page_loads, previousToday.page_loads + 2);
  assert.equal(today.parties_created, previousToday.parties_created + 1);
  await pool.query('DELETE FROM parties WHERE code = $1', [created.body.code]);
  const after = (await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie })).body;
  assert.equal(Number(after.parties_created), Number(stats.body.parties_created));
  assert.equal(Number(after.active_players), Number(before.active_players));
  assert.equal(Number(after.history.at(-1).active_players), Number(after.active_players));
});

test('monitor excludes admin-hosted parties and all their players from active cards, stages, and history', { skip }, async (t) => {
  const { call, signIn, createHost } = await serve(t);
  t.after(() => pool.query('DELETE FROM login_codes WHERE email = $1', ['mitchell.leefers@gmail.com']));
  const adminUser = await signIn('mitchell.leefers@gmail.com');
  const stats = async () => (await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie })).body;
  const before = await stats();
  const own = (await call('POST', '/api/parties', { cookie: adminUser.cookie, json: { name: 'Admin' } })).body;
  const publicParty = (await createHost({ name: 'Public host' })).body;
  const codes = [own.code, publicParty.code];
  t.after(() => pool.query('DELETE FROM parties WHERE code = ANY($1::text[])', [codes]));
  assert.equal((await call('POST', `/api/parties/${own.code}/players`, { json: { name: 'Guest' } })).status, 201);
  assert.equal((await call('POST', `/api/parties/${own.code}/added-players`, {
    cookie: adminUser.cookie, json: { name: 'Managed child' },
  })).status, 201);
  assert.equal((await call('POST', `/api/parties/${publicParty.code}/players`, {
    cookie: adminUser.cookie, json: { name: 'Visiting admin' },
  })).status, 201);

  const originalStart = (await pool.query('SELECT started_at FROM monitor_history')).rows[0].started_at;
  t.after(() => pool.query('UPDATE monitor_history SET started_at = $1', [originalStart]));
  const ownId = (await pool.query('SELECT id FROM parties WHERE code = $1', [own.code])).rows[0].id;
  await pool.query("UPDATE monitor_history SET started_at = now() - interval '2 days'");
  await pool.query(`UPDATE monitor_lifetimes SET started_at = now() - interval '1 day'
    WHERE party_id = $1`, [ownId]);
  // Simulate records created before host and membership metadata was introduced.
  await pool.query(`UPDATE monitor_lifetimes SET host_account_id = NULL, party_id = NULL
    WHERE party_id = $1`, [ownId]);
  await migrate(pool);
  await migrate(pool);
  for (const phase of ['lobby', 'guessing', 'reveal']) {
    await pool.query('UPDATE parties SET phase = $2 WHERE code = ANY($1::text[])', [codes, phase]);
    const result = await stats();
    assert.equal(Number(result.active_parties), Number(before.active_parties) + 1);
    assert.equal(Number(result.active_players), Number(before.active_players) + 2);
    for (const stage of ['lobby', 'guessing', 'reveal']) {
      assert.equal(Number(result[stage]), Number(before[stage]) + (stage === phase ? 1 : 0));
    }
    assert.equal(result.history.at(-1).active_parties, Number(result.active_parties));
    assert.equal(result.history.at(-1).active_players, Number(result.active_players));
    assert.equal(result.history.at(-2).active_parties, 0, 'admin party excluded from earlier days');
    assert.equal(result.history.at(-2).active_players, 0, 'all admin-party players excluded from earlier days');
    assert.equal(Number(result.parties_created), Number(before.parties_created) + 1, 'admin creation excluded');
    assert.equal(result.history.at(-1).parties_created, before.history.at(-1).parties_created + 1);
  }
  await pool.query('DELETE FROM parties WHERE id = $1', [ownId]);
  const deleted = await stats();
  assert.equal(Number(deleted.parties_created), Number(before.parties_created) + 1, 'exclusion survives party deletion');
  assert.equal(deleted.history.at(-1).parties_created, before.history.at(-1).parties_created + 1);
  assert.equal(deleted.history.at(-2).active_parties, 0);
  assert.equal(deleted.history.at(-2).active_players, 0, 'exclusion survives cascading party deletion');
});

test('monitor excludes a legacy party when its host links to the admin account', { skip }, async (t) => {
  const { call, signIn, createHost } = await serve(t);
  t.after(() => pool.query('DELETE FROM login_codes WHERE email = $1', ['mitchell.leefers@gmail.com']));
  const adminUser = await signIn('mitchell.leefers@gmail.com');
  const stats = async () => (await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie })).body;
  const before = await stats();
  const host = (await createHost({ name: 'Legacy host' })).body;
  t.after(() => pool.query('DELETE FROM parties WHERE code = $1', [host.code]));
  const guest = (await call('POST', `/api/parties/${host.code}/players`, { json: { name: 'Guest' } })).body;
  const originalStart = (await pool.query('SELECT started_at FROM monitor_history')).rows[0].started_at;
  t.after(() => pool.query('UPDATE monitor_history SET started_at = $1', [originalStart]));
  await pool.query("UPDATE monitor_history SET started_at = now() - interval '2 days'");
  await pool.query(`UPDATE monitor_lifetimes SET started_at = now() - interval '1 day'
    WHERE party_id = (SELECT id FROM parties WHERE code = $1)`, [host.code]);
  const unlinked = await stats();
  assert.equal(Number(unlinked.active_players), Number(before.active_players) + 2);
  assert.equal(Number(unlinked.parties_created), Number(before.parties_created) + 1);
  assert.equal(unlinked.history.at(-2).active_players, 2);
  await pool.query('DELETE FROM players WHERE id = $1', [guest.playerId]);
  await pool.query('UPDATE players SET account_id = $2 WHERE id = $1', [host.playerId, adminUser.body.user.id]);
  const linked = await stats();
  assert.equal(Number(linked.active_parties), Number(before.active_parties));
  assert.equal(Number(linked.active_players), Number(before.active_players));
  assert.equal(Number(linked.parties_created), Number(before.parties_created));
  assert.equal(linked.history.at(-1).parties_created, before.history.at(-1).parties_created);
  assert.equal(linked.history.at(-1).active_players, Number(before.active_players));
  assert.equal(linked.history.at(-2).active_players, 0, 'linking excludes historical players already removed');
});

test('monitor excludes every creator email from creation totals, daily counts, and active metrics after deletion', { skip }, async (t) => {
  const { call, signIn } = await serve(t);
  const emails = ['mitchell.leefers@gmail.com', 'mitch@gettapweave.com', 'mitch@cribbi.co'];
  t.after(() => pool.query('DELETE FROM login_codes WHERE email = ANY($1::text[])', [emails]));
  const adminUser = await signIn(emails[0]);
  const stats = async () => (await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie })).body;
  const before = await stats();
  const codes = [];
  t.after(() => pool.query('DELETE FROM parties WHERE code = ANY($1::text[])', [codes]));
  for (const email of emails) {
    const user = email === emails[0] ? adminUser : await signIn(email);
    if (email !== emails[0]) {
      assert.equal((await call('GET', '/api/monitor/stats', { cookie: user.cookie })).status, 403, 'exclusion does not grant admin access');
    }
    for (let index = 0; index < 2; index += 1) {
      const created = await call('POST', '/api/parties', { cookie: user.cookie, json: { name: 'Test host' } });
      assert.equal(created.status, 201);
      codes.push(created.body.code);
      assert.equal((await call('POST', `/api/parties/${created.body.code}/players`, { json: { name: 'Guest' } })).status, 201);
    }
  }
  const assertExcluded = async () => {
    const result = await stats();
    for (const metric of ['parties_created', 'active_parties', 'active_players', 'lobby', 'guessing', 'reveal']) {
      assert.equal(Number(result[metric]), Number(before[metric]), `${metric} excludes all three creators`);
    }
    assert.equal(result.history.at(-1).parties_created, before.history.at(-1).parties_created);
    assert.equal(result.history.at(-1).active_parties, before.history.at(-1).active_parties);
    assert.equal(result.history.at(-1).active_players, before.history.at(-1).active_players);
  };
  await assertExcluded();
  await pool.query('DELETE FROM parties WHERE code = ANY($1::text[])', [codes]);
  await migrate(pool);
  await assertExcluded();
});

test('monitor subtracts creator parties only from creation periods that originally counted them', { skip }, async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const accountId = randomUUID();
    const email = `${accountId}@example.com`;
    await client.query('INSERT INTO accounts (id, email) VALUES ($1, $2)', [accountId, email]);
    await client.query("UPDATE monitor_totals SET started_at = now() - interval '20 days', parties_created = 10");
    await client.query("UPDATE monitor_history SET started_at = now() - interval '10 days'");
    await client.query(`INSERT INTO monitor_daily (day, parties_created)
      VALUES ((now() AT TIME ZONE 'UTC')::date, 4)
      ON CONFLICT (day) DO UPDATE SET parties_created = 4`);
    await client.query(`INSERT INTO monitor_lifetimes (id, kind, started_at, party_created_at, host_account_id)
      VALUES ($1, 'party', now(), now() - interval '30 days', $4),
        ($2, 'party', now(), now() - interval '15 days', $4),
        ($3, 'party', now(), now(), $4)`, [randomUUID(), randomUUID(), randomUUID(), accountId]);
    const result = await createRepository(client).monitorStats([email]);
    assert.equal(Number(result.parties_created), 8, 'pre-tracking party is not subtracted from the total');
    assert.equal(result.history.at(-1).parties_created, 3, 'baseline parties are not subtracted from daily activity');
    assert.equal(result.history.at(-2).parties_created, 0, 'inactive day stays zero');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('monitor history preserves daily counts, retention, and unavailable earlier values', { skip }, async (t) => {
  const { call, signIn } = await serve(t);
  const adminUser = await signIn('mitchell.leefers@gmail.com');
  const original = (await pool.query(`SELECT h.started_at AS history_started_at, m.started_at, m.ad_started_at
    FROM monitor_history h JOIN monitor_totals m USING (id)`)).rows[0];
  const partyId = randomUUID();
  const expiredPartyId = randomUUID();
  const visitorHash = randomBytes(32);
  const secondVisitorHash = randomBytes(32);
  t.after(async () => {
    await pool.query('DELETE FROM monitor_lifetimes WHERE id = ANY($1::uuid[])', [[partyId, expiredPartyId]]);
    await pool.query('DELETE FROM monitor_visitor_daily WHERE token_hash = ANY($1::bytea[])', [[visitorHash, secondVisitorHash]]);
    await pool.query("DELETE FROM monitor_daily WHERE day IN ((now() AT TIME ZONE 'UTC')::date - 80, (now() AT TIME ZONE 'UTC')::date - 79)");
    await pool.query("DELETE FROM monitor_ad_daily WHERE day IN ((now() AT TIME ZONE 'UTC')::date - 80, (now() AT TIME ZONE 'UTC')::date - 79)");
    await pool.query('UPDATE monitor_history SET started_at = $1', [original.history_started_at]);
    await pool.query('UPDATE monitor_totals SET started_at = $1, ad_started_at = $2', [original.started_at, original.ad_started_at]);
    await pool.query('DELETE FROM login_codes WHERE email = $1', ['mitchell.leefers@gmail.com']);
  });
  await pool.query("UPDATE monitor_history SET started_at = now() - interval '100 days'");
  await pool.query("UPDATE monitor_totals SET started_at = now() - interval '110 days', ad_started_at = now() - interval '90 days'");
  await pool.query(`INSERT INTO monitor_lifetimes (id, kind, started_at, party_created_at, ended_at)
    VALUES ($1, 'party', now() - interval '80 days', now() - interval '80 days', now() - interval '70 days')`, [partyId]);
  await pool.query(`INSERT INTO monitor_lifetimes (id, kind, started_at, party_created_at)
    VALUES ($1, 'party', now() - interval '60 days', now() - interval '60 days')`, [expiredPartyId]);
  await pool.query(`INSERT INTO monitor_visitor_daily (day, token_hash, last_seen)
    VALUES ((now() AT TIME ZONE 'UTC')::date - 80, $1, ((now() AT TIME ZONE 'UTC')::date - 80 + time '12:00') AT TIME ZONE 'UTC'),
      ((now() AT TIME ZONE 'UTC')::date - 80, $2, ((now() AT TIME ZONE 'UTC')::date - 80 + time '12:00') AT TIME ZONE 'UTC'),
      ((now() AT TIME ZONE 'UTC')::date - 79, $1, ((now() AT TIME ZONE 'UTC')::date - 79 + time '12:00') AT TIME ZONE 'UTC')`, [visitorHash, secondVisitorHash]);
  await pool.query(`INSERT INTO monitor_daily (day, page_loads, parties_created)
    VALUES ((now() AT TIME ZONE 'UTC')::date - 80, 5, 2),
      ((now() AT TIME ZONE 'UTC')::date - 79, 3, 1)`);
  await pool.query(`INSERT INTO monitor_ad_daily (day, placement, impressions, clicks)
    VALUES ((now() AT TIME ZONE 'UTC')::date - 80, 'home', 7, 2),
      ((now() AT TIME ZONE 'UTC')::date - 80, 'lobby', 3, 1),
      ((now() AT TIME ZONE 'UTC')::date - 79, 'home', 4, 1)`);
  const stats = (await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie })).body;
  assert.ok(stats.history.length >= 101, 'all-time history extends beyond 90 days');
  const firstDay = stats.history.at(-81);
  const nextDay = stats.history.at(-80);
  const noActivity = stats.history.at(-79);
  for (const [metric, first, next] of [
    ['browsers', 2, 1], ['page_loads', 5, 3], ['parties_created', 2, 1],
    ['ad_impressions', 10, 4], ['ad_clicks', 3, 1],
  ]) {
    assert.equal(firstDay[metric], first, `${metric} counts only the first day`);
    assert.equal(nextDay[metric], next, `${metric} is not cumulative`);
    assert.equal(noActivity[metric], 0, `${metric} is zero on an inactive day`);
    assert.equal(stats.history[0][metric], null, `${metric} is unavailable before tracking`);
  }
  assert.equal(nextDay.browsers_7d, 2, 'repeat visits count one browser in the rolling window');
  assert.equal(stats.history.at(-78).active_parties, 1);
  assert.equal(stats.history.at(-68).active_parties, 0, 'deleted parties stop being active');
  assert.equal(stats.history.at(-20).active_parties, 0, 'expired parties stop being active even before cleanup');
  assert.equal(stats.history[0].browsers_7d, null);
});

test('email accounts restore hosted parties across visits and API instances without local tokens', { skip }, async (t) => {
  const { call, signIn } = await serve(t);
  const login = await signIn();
  const cookie = login.cookie;
  assert.match(login.headers.getSetCookie().find((value) => value.startsWith('santa-session=')), /HttpOnly/i);
  assert.match(login.headers.getSetCookie().find((value) => value.startsWith('santa-session=')), /SameSite=Lax/i);
  const created = await call('POST', '/api/parties', { cookie, json: { name: 'Host', partyName: 'Saved party' } });
  assert.equal(created.status, 201);
  assert.equal(created.body.token, undefined, 'account credentials stay in an HttpOnly cookie');
  const code = created.body.code;
  assert.equal((await call('GET', `/api/parties/${code}`, { cookie })).body.me.isHost, true);
  assert.equal((await call('POST', '/api/parties', {
    cookie, json: { name: 'CSRF' }, headers: { 'X-Santa-Request': '' },
  })).status, 403);
  assert.equal((await call('POST', '/api/parties', {
    cookie, json: { name: 'Cross-site' }, headers: { 'Sec-Fetch-Site': 'cross-site' },
  })).status, 403);

  const restarted = await serve(t);
  const restored = await restarted.call('GET', '/api/auth/session', { cookie });
  assert.equal(restored.body.user.id, login.body.user.id);
  assert.equal(restored.body.parties.find((p) => p.code === code).name, 'Saved party');
  await pool.query("UPDATE login_codes SET sent_at = now() - interval '2 minutes' WHERE email = $1", [login.body.user.email]);
  const anotherDevice = await restarted.signIn(login.body.user.email);
  assert.equal(anotherDevice.body.user.id, login.body.user.id);
  assert.equal((await restarted.call('GET', `/api/parties/${code}`, { cookie: anotherDevice.cookie })).body.me.isHost, true);
  await call('POST', '/api/auth/logout', { cookie });
  assert.equal((await call('GET', '/api/auth/session', { cookie })).body.user, null);
  assert.equal((await call('GET', `/api/parties/${code}`, { cookie })).status, 401);
  assert.equal((await restarted.call('GET', `/api/parties/${code}`, { cookie: anotherDevice.cookie })).status, 200,
    'signing out revokes only this device');
});

test('a guest host retains host permissions and can link the party to an account', { skip }, async (t) => {
  const { call, signIn } = await serve(t);
  const created = await call('POST', '/api/parties', { json: { name: 'Guest host' } });
  assert.equal(created.status, 201);
  const { code, token, playerId } = created.body;
  assert.match(token, /^[\w-]{43}$/);
  assert.equal((await call('GET', `/api/parties/${code}`)).status, 401);
  assert.equal((await call('GET', `/api/parties/${code}`, { token })).body.me.isHost, true);
  const guest = (await call('POST', `/api/parties/${code}/players`, { json: { name: 'Guest' } })).body;
  assert.equal((await call('PATCH', `/api/parties/${code}`, { token: guest.token, json: { name: 'Unauthorized' } })).status, 403);
  const saved = await signIn(undefined, [{ code, token }]);
  assert.deepEqual(saved.body.claimed, [code]);
  const restored = await call('GET', `/api/parties/${code}`, { cookie: saved.cookie });
  assert.equal(restored.body.me.id, playerId);
  assert.equal(restored.body.me.isHost, true);
  assert.equal((await call('GET', `/api/parties/${code}`, { token })).status, 401);
});

test('funnel events persist only allowlisted aggregate fields', { skip }, async (t) => {
  const { call, signIn } = await serve(t);
  t.after(() => pool.query('DELETE FROM login_codes WHERE email = $1', ['mitchell.leefers@gmail.com']));
  const adminUser = await signIn('mitchell.leefers@gmail.com');
  const event = { event: 'host_submit', source: 'facebook', campaign: 'family', viewport: 'narrow' };
  const before = (await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie })).body.funnel
    .find((row) => row.event === event.event && row.source === event.source && row.campaign === event.campaign && row.viewport === event.viewport);
  assert.equal((await call('POST', '/api/monitor/funnel-events', { json: event })).status, 204);
  assert.equal((await call('POST', '/api/monitor/funnel-events', { json: { ...event, email: 'private@example.com' } })).status, 400);
  assert.equal((await call('POST', '/api/monitor/funnel-events', { json: { ...event, source: 'private' } })).status, 400);
  assert.equal((await call('POST', '/api/monitor/funnel-events', { json: event, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const after = (await call('GET', '/api/monitor/stats', { cookie: adminUser.cookie })).body.funnel
    .find((row) => row.event === event.event && row.source === event.source && row.campaign === event.campaign && row.viewport === event.viewport);
  assert.equal(Number(after.count), Number(before?.count ?? 0) + 1);
});

test('guest and legacy-host access link only with the original token and retain their player identity', { skip }, async (t) => {
  const { call, createHost, signIn } = await serve(t);
  const host = (await createHost({ name: 'Legacy host' })).body;
  const legacyToken = randomBytes(32).toString('base64url');
  await pool.query('UPDATE players SET account_id = NULL, token_hash = $2 WHERE id = $1', [
    host.playerId, createHash('sha256').update(legacyToken).digest(),
  ]);
  const guest = (await call('POST', `/api/parties/${host.code}/players`, { json: { name: 'Guest', email: 'guest@example.com' } })).body;
  assert.ok(guest.token);
  const saved = await signIn(undefined, [{ code: host.code, token: legacyToken }]);
  assert.deepEqual(saved.body.claimed, [host.code]);
  const returnedHost = await call('GET', `/api/parties/${host.code}`, { cookie: saved.cookie });
  assert.equal(returnedHost.body.me.id, host.playerId);
  assert.equal(returnedHost.body.me.isHost, true);
  assert.equal((await call('GET', `/api/parties/${host.code}`, { token: legacyToken })).status, 401,
    'a legacy token cannot bypass logout once linked');
  const stolen = await signIn(undefined, [{ code: host.code, token: legacyToken }]);
  assert.deepEqual(stolen.body.rejected, [host.code], 'a bound party cannot be moved to another account');
  assert.deepEqual(stolen.body.parties, []);
  const guestSaved = await signIn(undefined, [{ code: host.code, token: guest.token }]);
  assert.equal((await call('GET', `/api/parties/${host.code}`, { cookie: guestSaved.cookie })).body.me.id, guest.playerId);
  const rejoin = await call('POST', `/api/parties/${host.code}/players`, {
    cookie: guestSaved.cookie, json: { name: 'A new duplicate name' },
  });
  assert.equal(rejoin.status, 200);
  assert.equal(rejoin.body.playerId, guest.playerId);
  assert.equal(rejoin.body.token, undefined);
  const guessed = await signIn(undefined, [{ code: host.code, token: randomBytes(32).toString('base64url') }]);
  assert.deepEqual(guessed.body.claimed, []);
  assert.equal((await call('GET', `/api/parties/${host.code}`, { cookie: guessed.cookie })).status, 401);
});

test('email codes are browser-bound, single-use, time-limited, attempt-limited, and throttled per email', { skip }, async (t) => {
  const { call, mail } = await serve(t);
  const email = `${randomBytes(8).toString('hex')}@example.com`;
  const sent = await call('POST', '/api/auth/code', { json: { email } });
  assert.equal(sent.status, 200);
  assert.ok(!JSON.stringify(sent.body).includes(mail.get(email)), 'the API never returns the code');
  const cookie = sent.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await call('POST', '/api/auth/verify', { json: { code: mail.get(email) } })).status, 400);
  assert.equal((await call('POST', '/api/auth/code', { json: { email: email.toUpperCase() } })).status, 429);
  const wrong = mail.get(email) === '000000' ? '111111' : '000000';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await call('POST', '/api/auth/verify', { cookie, json: { code: wrong } })).status, 400);
  }
  assert.equal((await call('POST', '/api/auth/verify', { cookie, json: { code: mail.get(email) } })).status, 400);
  for (let sentCount = 1; sentCount < 5; sentCount += 1) {
    await pool.query("UPDATE login_codes SET sent_at = now() - interval '2 minutes' WHERE email = $1", [email]);
    assert.equal((await call('POST', '/api/auth/code', { json: { email } })).status, 200);
  }
  await pool.query("UPDATE login_codes SET sent_at = now() - interval '2 minutes' WHERE email = $1", [email]);
  assert.equal((await call('POST', '/api/auth/code', { json: { email } })).status, 429);
  await pool.query("UPDATE login_codes SET window_started_at = now() - interval '2 hours' WHERE email = $1", [email]);
  const fresh = await call('POST', '/api/auth/code', { json: { email } });
  const freshCookie = fresh.headers.getSetCookie()[0].split(';')[0];
  const verified = await call('POST', '/api/auth/verify', { cookie: freshCookie, json: { code: mail.get(email) } });
  assert.equal(verified.status, 200);
  assert.equal((await call('POST', '/api/auth/verify', { cookie: freshCookie, json: { code: mail.get(email) } })).status, 400);

  const expiringEmail = `${randomBytes(8).toString('hex')}@example.com`;
  const expiring = await call('POST', '/api/auth/code', { json: { email: expiringEmail } });
  await pool.query('UPDATE login_codes SET expires_at = now() WHERE email = $1', [expiringEmail]);
  assert.equal((await call('POST', '/api/auth/verify', {
    cookie: expiring.headers.getSetCookie()[0].split(';')[0], json: { code: mail.get(expiringEmail) },
  })).status, 400);
});

test('sessions renew active browsers, enforce idle and absolute expiry, and do not resurrect expired parties', { skip }, async (t) => {
  const { call, signIn } = await serve(t);
  const login = await signIn();
  const id = login.body.user.id;
  const host = (await call('POST', '/api/parties', { cookie: login.cookie, json: { name: 'Host' } })).body;
  await pool.query("UPDATE account_sessions SET expires_at = now() + interval '1 day' WHERE account_id = $1", [id]);
  const renewed = await call('GET', '/api/auth/session', { cookie: login.cookie });
  assert.equal(renewed.body.user.id, id);
  assert.ok(renewed.headers.getSetCookie().some((value) => /Max-Age=7776000/.test(value)));
  await pool.query("UPDATE parties SET created_at = now() - interval '31 days' WHERE code = $1", [host.code]);
  assert.deepEqual((await call('GET', '/api/auth/session', { cookie: login.cookie })).body.parties, []);
  await pool.query("UPDATE account_sessions SET created_at = now() - interval '366 days' WHERE account_id = $1", [id]);
  assert.equal((await call('GET', '/api/auth/session', { cookie: login.cookie })).body.user, null);
  const again = await signIn();
  await pool.query('UPDATE account_sessions SET expires_at = now() WHERE account_id = $1', [again.body.user.id]);
  assert.equal((await call('GET', '/api/auth/session', { cookie: again.cookie })).body.user, null);
});

test('email delivery failures are explicit and cannot produce a login session', { skip }, async (t) => {
  for (const sendLoginCode of [undefined, async () => { throw new Error('Simulated SendGrid outage'); }]) {
    const { call } = await serve(t, { sendLoginCode });
    const email = `${randomBytes(8).toString('hex')}@example.com`;
    const sent = await call('POST', '/api/auth/code', { json: { email } });
    assert.equal(sent.status, 503);
    assert.match(sent.body.error, /not configured|Could not send/);
    assert.equal(sent.headers.getSetCookie().length, 0);
    assert.equal((await call('GET', '/api/auth/session')).body.user, null);
    const records = await pool.query('SELECT expires_at <= now() AS expired FROM login_codes WHERE email = $1', [email]);
    if (records.rowCount) assert.equal(records.rows[0].expired, true);
  }
});

test('HTTPS sign-in issues host-only Secure HttpOnly cookies and rejects cross-site auth writes', { skip }, async (t) => {
  const { call, mail } = await serve(t, { config: { secureCookies: true } });
  const email = `${randomBytes(8).toString('hex')}@example.com`;
  assert.equal((await call('POST', '/api/auth/code', {
    json: { email }, headers: { 'X-Santa-Request': '' },
  })).status, 403);
  const sent = await call('POST', '/api/auth/code', { json: { email } });
  const challenge = sent.headers.getSetCookie()[0];
  assert.match(challenge, /^__Host-santa-login=/);
  const verified = await call('POST', '/api/auth/verify', {
    cookie: challenge.split(';')[0], json: { code: mail.get(email) },
  });
  assert.equal(verified.status, 200);
  const cookie = verified.headers.getSetCookie().find((value) => value.startsWith('__Host-santa-session='));
  assert.match(cookie, /;\s*Secure/i);
  assert.match(cookie, /;\s*HttpOnly/i);
  assert.match(cookie, /;\s*Path=\//i);
  assert.ok(!/;\s*Domain=/i.test(cookie));
});

test('media consent is explicit, persisted per player, private to their crew, and required for uploads', { skip }, async (t) => {
  const { call, directory, createHost } = await serve(t);
  const host = (await createHost({ name: 'Host' })).body;
  const code = host.code;
  const guest = (await call('POST', `/api/parties/${code}/players`, { json: { name: 'Guest', email: 'guest@example.com' } })).body;
  const path = `/api/parties/${code}/media-consent`;
  const upload = (fields = {}) => call('PUT', `/api/parties/${code}/photo`, {
    token: host.token, body: photoForm(image, fields),
  });
  const image = await photo('green');
  const initial = await call('GET', `/api/parties/${code}`, { token: host.token });
  assert.deepEqual(initial.body.players.find((p) => p.id === host.playerId).mediaConsent, {});
  assert.equal((await upload()).status, 403);
  assert.equal((await call('PUT', path, { json: { kind: 'photos', granted: true } })).status, 401);
  for (const json of [{ kind: 'photos', granted: 'true' }, { kind: 'sharing', granted: true }, {}]) {
    assert.equal((await call('PUT', path, { token: host.token, json })).status, 400);
  }
  const allowed = await call('PUT', path, { token: host.token, json: { kind: 'camera', granted: true } });
  assert.equal(allowed.status, 200);
  assert.equal((await call('GET', `/api/parties/${code}`, {
    token: host.token, headers: { 'If-None-Match': initial.headers.get('etag') },
  })).status, 200, 'consent changes invalidate polling state');
  const saved = (await call('GET', `/api/parties/${code}`, { token: host.token })).body.players
    .find((p) => p.id === host.playerId).mediaConsent.camera;
  assert.equal(saved.granted, true);
  assert.equal(saved.recordedBy, host.playerId);
  assert.equal(saved.version, 1);
  assert.ok(Number.isFinite(Date.parse(saved.recordedAt)));
  assert.equal((await upload({ source: 'camera', shareConsent: false })).status, 400);
  assert.equal((await upload({ source: 'camera', shareConsent: '' })).status, 400);
  assert.equal((await upload({ source: 'camera', disguise: 'not-a-santa' })).status, 400);
  assert.equal((await upload({ source: 'photos' })).status, 403, 'camera consent is not library consent');
  assert.equal((await readdir(directory, { recursive: true })).length, 0, 'unconsented photos never reach storage');
  const uploaded = await upload({ source: 'camera' });
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.body.players.find((p) => p.id === host.playerId).mediaConsent.sharing.granted, true);
  assert.equal(uploaded.body.players.find((p) => p.id === host.playerId).disguise, 'happy');
  for (const disguise of ['surprised', 'curious', 'mischievous', 'chill', 'winky', 'starstruck', 'doc']) {
    const replaced = await upload({ source: 'camera', disguise });
    assert.equal(replaced.status, 201);
    assert.equal(replaced.body.players.find((p) => p.id === host.playerId).disguise, disguise);
  }
  const restored = await call('GET', `/api/parties/${code}`, { token: host.token });
  assert.equal(restored.body.players.find((p) => p.id === host.playerId).disguise, 'doc');
  await call('PUT', path, { token: host.token, json: { kind: 'camera', granted: false } });
  assert.equal((await upload({ source: 'camera' })).status, 403, 'declining updates a previous grant');
  const stored = await pool.query('SELECT media_consent FROM players WHERE id = $1', [host.playerId]);
  assert.equal(stored.rows[0].media_consent.camera.granted, false);
  const outsiderView = (await call('GET', `/api/parties/${code}`, { token: guest.token })).body;
  assert.equal(Object.hasOwn(outsiderView.players.find((p) => p.id === host.playerId), 'mediaConsent'), false);

  const added = (await call('POST', `/api/parties/${code}/added-players`, {
    token: host.token, json: { name: 'Child' },
  })).body.players.find((p) => p.name === 'Child');
  assert.equal((await call('PUT', `${path}?as=${added.id}`, {
    token: guest.token, json: { kind: 'photos', granted: true },
  })).status, 404);
  await allowPhotos(call, code, host.token, added.id);
  const crew = (await call('GET', `/api/parties/${code}`, { token: host.token })).body;
  assert.equal(crew.players.find((p) => p.id === added.id).mediaConsent.photos.recordedBy, host.playerId);
  assert.equal(crew.players.find((p) => p.id === host.playerId).mediaConsent.photos, undefined);
});

test('a full party: masked eyes before reveal, real faces only for members after reveal', { skip }, async (t) => {
  const { base, call, directory, createHost } = await serve(t);
  const { code, host, ava, ben } = await party(call, createHost);
  assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal((await call('POST', `/api/parties/${code}/players`, { json: { name: 'ava ', email: 'ava@example.com' } })).status, 409);

  assert.equal((await call('GET', `/api/parties/${code}`)).status, 401);
  assert.equal((await call('GET', `/api/parties/${code}`, { token: 'x'.repeat(43) })).status, 401);
  assert.equal((await call('GET', `/api/parties/${code}`, { token: ben.token })).body.me.name, 'Ben');

  for (const [player, color] of [[host, 'red'], [ava, 'green'], [ben, 'blue']]) {
    const upload = await call('PUT', `/api/parties/${code}/photo`, {
      token: player.token, body: photoForm(await photo(color), { x: 0, y: 0, zoom: 1.5, disguise: player === ava ? 'doc' : 'happy' }),
    });
    assert.equal(upload.status, 201);
    assert.equal(upload.body.me.hasPhoto, true);
  }
  const stored = await readdir(directory, { recursive: true });
  assert.equal(stored.filter((file) => file.endsWith('.webp')).length, 6);

  assert.equal((await call('POST', `/api/parties/${code}/start`, { token: ava.token })).status, 403);
  assert.equal((await call('POST', `/api/parties/${code}/reveal`, { token: host.token })).status, 409);
  const started = await call('POST', `/api/parties/${code}/start`, { token: host.token });
  assert.equal(started.body.phase, 'guessing');
  assert.equal((await call('PUT', `/api/parties/${code}/media-consent`, {
    token: host.token, json: { kind: 'camera', granted: true },
  })).status, 409);
  assert.equal((await call('POST', `/api/parties/${code}/players`, { json: { name: 'Late', email: 'late@example.com' } })).status, 409);
  assert.equal((await call('PUT', `/api/parties/${code}/photo`, {
    token: ava.token, body: photoForm(await photo('pink')),
  })).status, 409);

  const guessing = (await call('GET', `/api/parties/${code}`, { token: ava.token })).body;
  const serialized = JSON.stringify(guessing);
  assert.ok(!serialized.includes('reveals/'), 'no face URLs before reveal');
  for (const santa of guessing.santas) {
    assert.deepEqual(Object.keys(santa).sort(), ['disguise', 'eyesUrl', 'id', 'isMine', 'myGuess', 'number']);
  }
  assert.equal(guessing.santas.find((santa) => santa.isMine).disguise, 'doc');
  const eyes = await fetch(base + guessing.santas[0].eyesUrl);
  assert.equal(eyes.status, 200);
  assert.deepEqual(await sharp(Buffer.from(await eyes.arrayBuffer())).metadata().then(({ width, height }) => [width, height]), [420, 96]);
  const tampered = guessing.santas[0].eyesUrl.replace('media/', 'reveals/');
  assert.equal((await fetch(base + tampered)).status, 404);

  // Ava learns which Santa is hers but nobody else's owner.
  const mine = guessing.santas.find((santa) => santa.isMine);
  const others = guessing.santas.filter((santa) => !santa.isMine);
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${mine.id}`, {
    token: ava.token, json: { playerId: host.playerId },
  })).status, 400);
  const first = await call('PUT', `/api/parties/${code}/guesses/${others[0].id}`, {
    token: ava.token, json: { playerId: host.playerId },
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.santas.find((santa) => santa.id === others[0].id).myGuess, host.playerId);
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${others[0].id}`, {
    token: ava.token, json: { playerId: ben.playerId },
  })).status, 409, 'only one guess per Santa');
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${others[1].id}`, {
    token: ava.token, json: { playerId: ava.playerId },
  })).status, 400);
  await call('PUT', `/api/parties/${code}/guesses/${others[1].id}`, {
    token: ava.token, json: { playerId: ben.playerId },
  });
  const { rows: [partyRow] } = await pool.query('SELECT id FROM parties WHERE code = $1', [code]);
  const snapshot = await createRepository(pool).snapshot(partyRow.id);
  assert.ok(snapshot.guesses.every((guess) => guess.created_at instanceof Date), 'snapshots include guess timestamps');

  const revealed = await call('POST', `/api/parties/${code}/reveal`, { token: host.token });
  assert.equal(revealed.body.phase, 'guessing');
  assert.equal(revealed.body.views[host.playerId].revealed, true);
  assert.ok(revealed.body.leaderboard.every((row) => !Object.hasOwn(row, 'badges')));
  const outsider = (await createHost({ name: 'Stranger' })).body;
  assert.equal((await call('GET', `/api/parties/${code}`, { token: outsider.token })).status, 401);

  const benBeforeReveal = (await call('GET', `/api/parties/${code}`, { token: ben.token })).body;
  assert.equal(benBeforeReveal.views[ben.playerId].revealed, false);
  assert.ok(!JSON.stringify(benBeforeReveal).includes('reveals/'));
  const benTarget = benBeforeReveal.santas.find((santa) => !santa.isMine);
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${benTarget.id}`, {
    token: ben.token, json: { playerId: host.playerId },
  })).status, 200, 'another player can still guess after a reveal');
  const reveal = (await call('POST', `/api/parties/${code}/reveal`, { token: ben.token })).body;
  assert.equal(reveal.phase, 'guessing');
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${others[0].id}`, {
    token: ben.token, json: { playerId: host.playerId },
  })).status, 409);
  assert.equal((await call('POST', `/api/parties/${code}/reveal`, { token: ben.token })).status, 409);
  const final = (await call('POST', `/api/parties/${code}/reveal`, { token: ava.token })).body;
  assert.equal(final.phase, 'reveal');
  assert.ok(final.leaderboard.every((row) => Array.isArray(row.badges)));
  const avaSanta = reveal.santas.find((santa) => santa.playerId === ava.playerId);
  assert.equal(avaSanta.disguise, 'doc');
  const face = await fetch(base + avaSanta.faceUrl);
  assert.equal(face.status, 200);
  assert.equal(face.headers.get('cache-control'), 'private, no-store');
  const faceInfo = await sharp(Buffer.from(await face.arrayBuffer())).metadata();
  assert.equal(faceInfo.format, 'webp');
  assert.equal(faceInfo.exif, undefined);
  const correct = Number(others[0].id === reveal.santas.find((s) => s.playerId === host.playerId).id)
    + Number(others[1].id === reveal.santas.find((s) => s.playerId === ben.playerId).id);
  assert.equal(reveal.leaderboard.find((row) => row.playerId === ava.playerId).score, correct);
  const expired = avaSanta.faceUrl.replace(/expires=\d+/, 'expires=1');
  assert.equal((await fetch(base + expired)).status, 404);
});

test('host manages the lobby and polling uses ETags', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  const { code, host, ava, ben } = await party(call, createHost);
  assert.equal((await call('DELETE', `/api/parties/${code}/players/${ben.playerId}`, { token: ava.token })).status, 403);
  assert.equal((await call('DELETE', `/api/parties/${code}/players/${host.playerId}`, { token: host.token })).status, 400);
  assert.equal((await call('DELETE', `/api/parties/${code}/players/not-a-uuid`, { token: host.token })).status, 404);
  const removed = await call('DELETE', `/api/parties/${code}/players/${ben.playerId}`, { token: host.token });
  assert.deepEqual(removed.body.players.map((player) => player.name), ['Mom', 'Ava']);
  assert.equal((await call('GET', `/api/parties/${code}`, { token: ben.token })).status, 401);

  const first = await call('GET', `/api/parties/${code}`, { token: ava.token });
  const etag = first.headers.get('etag');
  assert.equal((await call('GET', `/api/parties/${code}`, {
    token: ava.token, headers: { 'If-None-Match': etag },
  })).status, 304);
  await call('POST', `/api/parties/${code}/players`, { json: { name: 'Cy', email: 'cy@example.com' } });
  assert.equal((await call('GET', `/api/parties/${code}`, {
    token: ava.token, headers: { 'If-None-Match': etag },
  })).status, 200);
  assert.equal((await call('POST', `/api/parties/${code}/start`, { token: host.token })).status, 409,
    'needs at least two Santa photos');

  await pool.query("UPDATE parties SET created_at = now() - interval '31 days' WHERE code = $1", [code]);
  assert.equal((await call('GET', `/api/parties/${code}`, { token: host.token })).status, 401, 'expired party is inaccessible');
  assert.equal((await call('POST', `/api/parties/${code}/players`, { json: { name: 'Dee' } })).status, 404);
  assert.ok(await createRepository(pool).deleteExpiredParties(30) >= 1);
  assert.equal((await pool.query('SELECT 1 FROM players WHERE party_id IN (SELECT id FROM parties WHERE code = $1)', [code])).rowCount, 0);
});

test('rejects bad names, codes, images, and alignment', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  assert.equal((await createHost({ name: ' ' })).status, 400);
  assert.equal((await createHost({ name: '<b>' })).status, 400);
  assert.equal((await call('POST', '/api/parties/NOPE!!/players', { json: { name: 'A' } })).status, 404);
  const { code, host } = await party(call, createHost);
  const bad = await call('PUT', `/api/parties/${code}/photo`, {
    token: host.token, body: photoForm(Buffer.from('not an image')),
  });
  assert.equal(bad.status, 422);
  const offside = await call('PUT', `/api/parties/${code}/photo`, {
    token: host.token, body: photoForm(await photo('red'), { zoom: 9 }),
  });
  assert.equal(offside.status, 422);
});

test('eye strip contains only the eye-window region of the photo', async () => {
  // Top half white, bottom half black; eye window sits just above the vertical center.
  const source = await sharp({ create: { width: 400, height: 440, channels: 3, background: 'black' } })
    .composite([{ input: { create: { width: 400, height: 205, channels: 3, background: 'white' } }, left: 0, top: 0 }])
    .png().toBuffer();
  const { eyes, face } = await processPhoto(source, 'image/png', { x: 0, y: 0, zoom: 1 });
  const { data, info } = await sharp(eyes).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [420, 96]);
  const pixel = (x, y) => data[(y * info.width + x) * info.channels];
  assert.ok(pixel(200, 10) > 200, 'top of window is the white part of the photo');
  assert.ok(pixel(200, 90) < 50, 'bottom of window is the black part of the photo');
  assert.equal((await sharp(face).metadata()).width, 400);
});

test('production face URLs are CloudFront-signed, path-scoped, and short-lived', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const storage = createS3Storage({
    region: 'us-east-1', mediaBucket: 'm', revealBucket: 'r', publicOrigin: 'https://guesswhossanta.com',
    keyPairId: 'KTEST', privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }),
  });
  const expiresAt = new Date('2030-01-01T00:00:00Z');
  const url = new URL(storage.url('reveals/p/f.webp', expiresAt));
  assert.equal(url.origin + url.pathname, 'https://guesswhossanta.com/reveals/p/f.webp');
  assert.equal(url.searchParams.get('Key-Pair-Id'), 'KTEST');
  assert.equal(url.searchParams.get('Expires'), String(expiresAt.getTime() / 1000));
  const policy = JSON.stringify({ Statement: [{
    Resource: 'https://guesswhossanta.com/reveals/p/f.webp',
    Condition: { DateLessThan: { 'AWS:EpochTime': expiresAt.getTime() / 1000 } },
  }] });
  const signature = url.searchParams.get('Signature').replace(/-/g, '+').replace(/_/g, '=').replace(/~/g, '/');
  assert.ok(createVerify('RSA-SHA1').update(policy).verify(publicKey, signature, 'base64'));
});

test('members add players without phones and play for them', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  const { code, host, ava, ben } = await party(call, createHost);
  const added = await call('POST', `/api/parties/${code}/added-players`, { token: ava.token, json: { name: 'Tiny Tim' } });
  assert.equal(added.status, 201);
  const tim = added.body.players.find((p) => p.name === 'Tiny Tim');
  assert.equal(tim.addedBy, ava.playerId);
  assert.equal((await call('POST', `/api/parties/${code}/added-players`, { json: { name: 'Nope' } })).status, 401);
  assert.equal((await call('POST', `/api/parties/${code}/added-players`, { token: ben.token, json: { name: 'tiny tim' } })).status, 409);
  const ben2 = (await call('POST', `/api/parties/${code}/added-players`, { token: ben.token, json: { name: 'Baby Bo' } })).body
    .players.find((p) => p.name === 'Baby Bo');
  await allowPhotos(call, code, ava.token, tim.id);
  await allowPhotos(call, code, ben.token, ben2.id);

  const upload = (token, as, color) => call('PUT', `/api/parties/${code}/photo${as ? `?as=${as}` : ''}`, {
    token, body: photoForm(color),
  });
  assert.equal((await upload(ben.token, tim.id, await photo('red'))).status, 404, "can't act for someone else's player");
  const timPhoto = await upload(ava.token, tim.id, await photo('green'));
  assert.equal(timPhoto.status, 201);
  assert.equal(timPhoto.body.me.hasPhoto, false, 'photo belongs to Tim, not Ava');
  assert.ok(timPhoto.body.players.find((p) => p.id === tim.id).eyesUrl);
  assert.equal((await upload(host.token, null, await photo('blue'))).status, 201);
  assert.equal((await upload(ava.token, null, await photo('red'))).status, 201);
  assert.equal((await upload(ben.token, ben2.id, await photo('pink'))).status, 201);
  assert.equal((await call('POST', `/api/parties/${code}/start`, { token: host.token })).status, 200);

  const state = (await call('GET', `/api/parties/${code}`, { token: ava.token })).body;
  const timSanta = state.views[tim.id].santas.find((santa) => santa.isMine);
  assert.ok(timSanta);
  const other = state.views[tim.id].santas.find((santa) => !santa.isMine);
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${timSanta.id}`, {
    token: ava.token, json: { playerId: tim.id },
  })).status, 200, 'Ava can guess the Santa she uploaded');
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${timSanta.id}?as=${tim.id}`, {
    token: ava.token, json: { playerId: host.playerId },
  })).status, 400, 'Tim cannot guess his own Santa');
  const avaSanta = state.santas.find((santa) => santa.isMine);
  const guessed = await call('PUT', `/api/parties/${code}/guesses/${avaSanta.id}?as=${tim.id}`, {
    token: ava.token, json: { playerId: ava.playerId },
  });
  assert.equal(guessed.status, 200, 'a managed player can guess their adder');
  const card = guessed.body.views[tim.id].santas.find((santa) => santa.id === avaSanta.id);
  assert.equal(card.myGuess, ava.playerId);
  assert.equal(guessed.body.players.find((p) => p.id === tim.id).guessCount, 1);
  assert.equal((await call('PUT', `/api/parties/${code}/guesses/${other.id}?as=${tim.id}`, {
    token: ben.token, json: { playerId: host.playerId },
  })).status, 404);

  assert.equal((await call('POST', `/api/parties/${code}/reveal?as=${tim.id}`, { token: ben.token })).status, 404);
  const revealed = (await call('POST', `/api/parties/${code}/reveal?as=${tim.id}`, { token: ava.token })).body;
  assert.equal(revealed.views[tim.id].revealed, true);
  assert.equal(revealed.views[ava.playerId].revealed, false);
  assert.ok(revealed.views[tim.id].leaderboard.some((row) => row.playerId === tim.id));
  assert.ok(revealed.views[tim.id].santas.find((santa) => santa.playerId === tim.id).faceUrl.includes('reveals/'));
  assert.equal((await call('POST', `/api/parties/${code}/reveal`, { token: ava.token })).body.views[ava.playerId].revealed, true);
});

test('added players are removed by their adder or the host, and leave with their adder', { skip }, async (t) => {
  const { call, directory, createHost } = await serve(t);
  const { code, host, ava, ben } = await party(call, createHost);
  const add = async (token, name) => (await call('POST', `/api/parties/${code}/added-players`, { token, json: { name } }))
    .body.players.find((p) => p.name === name);
  const tim = await add(ava.token, 'Tim');
  const sue = await add(ava.token, 'Sue');
  const bo = await add(ben.token, 'Bo');
  await allowPhotos(call, code, ava.token, sue.id);
  assert.equal((await call('PUT', `/api/parties/${code}/photo?as=${sue.id}`, { token: ava.token, body: photoForm(await photo('red')) })).status, 201);

  assert.equal((await call('DELETE', `/api/parties/${code}/players/${bo.id}`, { token: ava.token })).status, 403);
  assert.equal((await call('DELETE', `/api/parties/${code}/players/${tim.id}`, { token: ava.token })).status, 200);
  assert.equal((await call('DELETE', `/api/parties/${code}/players/${bo.id}`, { token: host.token })).status, 200);
  const after = await call('DELETE', `/api/parties/${code}/players/${ava.playerId}`, { token: host.token });
  assert.deepEqual(after.body.players.map((p) => p.name), ['Mom', 'Ben'], "Ava's added players leave with her");
  assert.equal((await readdir(directory, { recursive: true })).filter((file) => file.endsWith('.webp')).length, 0);
});

test('hosts name and rename parties; invitees preview the name', { skip }, async (t) => {
  const { call, createHost } = await serve(t);
  const named = (await createHost({ name: 'Mom', partyName: '  Smith   Family Christmas ' })).body;
  assert.equal(named.name, 'Smith Family Christmas');
  const { code, host, ava } = await party(call, createHost);
  assert.equal((await call('GET', `/api/parties/${code}`, { token: ava.token })).body.name, 'Mom’s party');
  assert.deepEqual((await call('GET', `/api/parties/${code}/invite`)).body, { code, name: null, open: true }, 'host name stays private');
  assert.deepEqual((await call('GET', `/api/parties/${named.code}/invite`)).body, { code: named.code, name: 'Smith Family Christmas', open: true });
  assert.equal((await call('GET', '/api/parties/ZZZZZZ/invite')).status, 404);

  assert.equal((await call('PATCH', `/api/parties/${code}`, { token: ava.token, json: { name: 'Mine now' } })).status, 403);
  assert.equal((await call('PATCH', `/api/parties/${code}`, { token: host.token, json: { name: ' ' } })).status, 400);
  assert.equal((await call('PATCH', `/api/parties/${code}`, { token: host.token, json: { name: 'x'.repeat(41) } })).status, 400);
  const renamed = await call('PATCH', `/api/parties/${code}`, { token: host.token, json: { name: 'Work Holiday Party' } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.name, 'Work Holiday Party');
  assert.equal((await call('GET', `/api/parties/${code}`, { token: ava.token })).body.name, 'Work Holiday Party');
  assert.equal((await createHost({ name: 'Mom', partyName: '<b>' })).status, 400);

  await allowPhotos(call, named.code, named.token);
  await call('PUT', `/api/parties/${named.code}/photo`, { token: named.token, body: photoForm(await photo('red')) });
  const guest = (await call('POST', `/api/parties/${named.code}/players`, { json: { name: 'Ava', email: 'ava@example.com' } })).body;
  await allowPhotos(call, named.code, guest.token);
  await call('PUT', `/api/parties/${named.code}/photo`, { token: guest.token, body: photoForm(await photo('blue')) });
  assert.equal((await call('POST', `/api/parties/${named.code}/start`, { token: named.token })).status, 200);
  assert.deepEqual((await call('GET', `/api/parties/${named.code}/invite`)).body, { code: named.code, name: null, open: false });
});
