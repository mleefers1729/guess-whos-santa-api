import { createHash, createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import { ImageError, parseAlignment, photoKeys, processPhoto } from './photos.js';
import { renderShareCard } from './share-card.js';

const PACKS = {
  santa: { 1: {
    id: 'santa', version: 1, label: 'Santa', defaultDisguise: 'happy',
    disguises: new Set([
      'happy', 'surprised', 'curious', 'mischievous', 'chill', 'winky', 'starstruck',
      // Keep accepting uploads from clients using the previous lineup.
      'sneezy', 'sleepy', 'grumpy', 'bashful', 'doc', 'dopey',
    ]),
  } },
  'year-round': { 1: {
    id: 'year-round', version: 1, label: 'Year-Round', defaultDisguise: 'detective',
    disguises: new Set(['detective', 'headliner', 'inventor', 'host', 'entertainer', 'trailblazer', 'golfer']),
  } },
};
const AVAILABLE_PACKS = {
  santa: { santa: 1 },
  mask: { 'year-round': 1, santa: 1 },
};

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
// Signed photo URLs live 10-15 minutes; the ETag rolls every 5 minutes so polling clients refresh them.
const URL_TTL_MS = 15 * 60 * 1000;
const URL_BUCKET_MS = 5 * 60 * 1000;
const MIN_SANTAS = 2;
const SHARE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SHARE_IMAGE_BYTES = 8 * 1024 * 1024;
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);

const httpError = (status, message) => Object.assign(new Error(message), { status });
const hashToken = (token) => createHash('sha256').update(token).digest();

export function readEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(email)) {
    throw httpError(400, 'Enter a valid email address');
  }
  return email;
}

function readOptionalEmail(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  return readEmail(value);
}

function newCode() {
  return Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
}

function newPlayer(name, isHost = false) {
  const token = randomBytes(32).toString('base64url');
  return { id: randomUUID(), name, isHost, token, tokenHash: hashToken(token) };
}

function readName(body) {
  const name = typeof body?.name === 'string' ? body.name.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
  if (name.length < 1 || name.length > 30 || /[\p{Cc}<>]/u.test(name)) {
    throw httpError(400, 'Name must be 1-30 characters');
  }
  return name;
}

const PARTY_NAME_MAX = 40;
function readPartyName(value, { optional = false } = {}) {
  const name = typeof value === 'string' ? value.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
  if (!name && optional) return null;
  if (name.length < 1 || name.length > PARTY_NAME_MAX || /[\p{Cc}<>]/u.test(name)) {
    throw httpError(400, `Party name must be 1-${PARTY_NAME_MAX} characters`);
  }
  return name;
}

function availablePacks(siteBrand, seasonalPacks) {
  const versions = AVAILABLE_PACKS[siteBrand];
  const ids = siteBrand === 'mask' ? ['year-round', ...seasonalPacks] : ['santa'];
  return ids.map((id) => PACKS[id][versions[id]]);
}

function readPack(value, siteBrand, seasonalPacks) {
  const id = value === undefined ? (siteBrand === 'mask' ? 'year-round' : 'santa') : value;
  const pack = availablePacks(siteBrand, seasonalPacks).find((candidate) => candidate.id === id);
  if (!pack) throw httpError(400, 'Choose an available disguise pack');
  return pack;
}

function storedPack(party) {
  const versions = Object.hasOwn(PACKS, party.pack_id) ? PACKS[party.pack_id] : null;
  if (!versions || !Object.hasOwn(versions, party.pack_version)) throw new Error('Unsupported party disguise pack or version');
  return versions[party.pack_version];
}

// Unnamed parties store null; members see "<host>’s party", but the public invite never shows the host's name.
export function defaultPartyName(hostName, siteBrand = 'santa') {
  const fallback = siteBrand === 'mask' ? 'Disguise party' : 'Santa party';
  if (!hostName) return fallback;
  const full = `${hostName}’s party`;
  return full.length <= PARTY_NAME_MAX ? full : fallback;
}

function readCode(value) {
  const code = String(value ?? '').toUpperCase();
  if (code.length !== CODE_LENGTH || [...code].some((c) => !CODE_ALPHABET.includes(c))) {
    throw httpError(404, 'Party not found');
  }
  return code;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function readId(value, message) {
  if (typeof value !== 'string' || !UUID.test(value)) throw httpError(404, message);
  return value.toLowerCase();
}

function isUniqueViolation(error) {
  return error?.code === '23505';
}

// Stable for each player across polls and reveal, without exposing join order.
function santaOrder(photos, playerId) {
  const key = (photo) => createHash('sha256').update(`${playerId}:${photo.id}`).digest('hex');
  return [...photos].sort((a, b) => key(a).localeCompare(key(b)));
}

function awardBadges(snapshot, photoOwner, scores) {
  const badges = new Map(snapshot.players.map((player) => [player.id, []]));
  const speeds = [];
  for (const player of snapshot.players) {
    const guesses = snapshot.guesses.filter((guess) => guess.guesser_id === player.id);
    const possible = snapshot.photos.filter((photo) => photo.player_id !== player.id).length;
    if (guesses.length >= 2 && guesses.length === possible) {
      if (scores.get(player.id) === possible) badges.get(player.id).push('perfect-detective');
      const times = guesses.map((guess) => new Date(guess.created_at).getTime());
      if (times.every(Number.isFinite)) {
        const earliest = times.reduce((min, time) => Math.min(min, time), Infinity);
        const latest = times.reduce((max, time) => Math.max(max, time), -Infinity);
        speeds.push({ id: player.id, interval: (latest - earliest) / (times.length - 1) });
      }
    }
  }
  if (speeds.length >= 2) {
    const fastest = speeds.reduce((min, speed) => Math.min(min, speed.interval), Infinity);
    const slowest = speeds.reduce((max, speed) => Math.max(max, speed.interval), -Infinity);
    if (fastest !== slowest) {
      for (const speed of speeds) {
        if (speed.interval === fastest) badges.get(speed.id).push('fastest');
        if (speed.interval === slowest) badges.get(speed.id).push('slowest');
      }
    }
  }
  const wrongCounts = snapshot.photos.map((photo) => {
    const guesses = snapshot.guesses.filter((guess) => guess.photo_id === photo.id);
    const wrong = guesses.filter((guess) => photoOwner.get(guess.photo_id) !== guess.guessed_player_id).length;
    if (wrong >= 2 && wrong === guesses.length) badges.get(photo.player_id).push('master-of-disguise');
    return { playerId: photo.player_id, wrong };
  });
  const mostWrong = wrongCounts.reduce((max, entry) => Math.max(max, entry.wrong), 0);
  if (mostWrong > 0) {
    for (const entry of wrongCounts) {
      if (entry.wrong === mostWrong) badges.get(entry.playerId).push('sneakiest-santa');
    }
  }
  return badges;
}

export function buildState({ me, party, snapshot, storage, now = Date.now(), siteBrand = 'santa' }) {
  const pack = storedPack(party);
  const expiresAt = new Date(Math.floor(now / URL_BUCKET_MS) * URL_BUCKET_MS + URL_TTL_MS);
  const rolls = Math.floor(now / URL_BUCKET_MS);
  const photoOwner = new Map(snapshot.photos.map((photo) => [photo.id, photo.player_id]));
  // "Crew" = me plus the players I added; this device uploads and guesses for all of them.
  const crew = new Set([me.id, ...snapshot.players.filter((p) => p.added_by === me.id).map((p) => p.id)]);
  const players = snapshot.players.map((player) => {
    const photo = snapshot.photos.find((item) => item.player_id === player.id);
    return {
      id: player.id,
      name: player.name,
      isHost: player.is_host,
      addedBy: player.added_by,
      hasPhoto: Boolean(photo),
      guessCount: snapshot.guesses.filter((guess) => guess.guesser_id === player.id).length,
      revealed: Boolean(player.revealed_at),
      canNotify: Boolean(player.notification_email || player.added_by),
      ...(me.is_host && player.notification_status && {
        notificationStatus: player.notification_status === 'pending' && player.notification_attempts > 0
          ? 'retrying' : player.notification_status,
      }),
      ...(crew.has(player.id) && {
        eyesUrl: photo ? storage.url(photo.eyes_key, expiresAt) : null,
        disguise: photo?.disguise ?? pack.defaultDisguise,
        mediaConsent: player.media_consent,
      }),
    };
  });
  const myPhoto = snapshot.photos.find((photo) => photo.player_id === me.id);
  const state = {
    code: party.code,
    name: party.name ?? defaultPartyName(snapshot.players.find((player) => player.is_host)?.name, siteBrand),
    phase: party.phase,
    version: party.version,
    pack: { id: party.pack_id, version: party.pack_version },
    me: {
      id: me.id, name: me.name, isHost: me.is_host, hasPhoto: Boolean(myPhoto),
      notificationEmail: snapshot.players.find((player) => player.id === me.id)?.notification_email ?? null,
    },
    players,
    myEyesUrl: myPhoto ? storage.url(myPhoto.eyes_key, expiresAt) : null,
    ...(me.is_host && {
      submissions: (snapshot.submissions ?? []).map((submission) => ({
        playerId: submission.player_id, name: submission.name, createdAt: submission.created_at,
        emailStatus: submission.status === 'sent' ? 'sent'
          : submission.status === 'sending' ? 'sending' : submission.attempts > 0 ? 'retrying' : 'pending',
      })),
    }),
  };
  if (party.phase !== 'lobby') {
    const scores = new Map(snapshot.players.map((player) => [player.id, 0]));
    for (const guess of snapshot.guesses) {
      if (photoOwner.get(guess.photo_id) === guess.guessed_player_id) {
        scores.set(guess.guesser_id, scores.get(guess.guesser_id) + 1);
      }
    }
    const badges = party.phase === 'reveal' ? awardBadges(snapshot, photoOwner, scores) : null;
    const leaderboard = players
      .map((player) => ({ playerId: player.id, name: player.name, score: scores.get(player.id),
        ...(badges && { badges: badges.get(player.id) }) }))
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    state.views = Object.fromEntries(snapshot.players.filter((player) => crew.has(player.id)).map((player) => {
      const revealed = Boolean(player.revealed_at);
      const santas = santaOrder(snapshot.photos, player.id).map((photo, index) => {
        const guesses = snapshot.guesses.filter((guess) => guess.photo_id === photo.id);
        const myGuess = guesses.find((guess) => guess.guesser_id === player.id)?.guessed_player_id ?? null;
        const common = { id: photo.id, number: index + 1, eyesUrl: storage.url(photo.eyes_key, expiresAt), disguise: photo.disguise ?? pack.defaultDisguise, myGuess };
        return revealed ? {
          ...common, faceUrl: storage.url(photo.face_key, expiresAt), playerId: photo.player_id,
          correctCount: guesses.filter((guess) => guess.guessed_player_id === photo.player_id).length,
          guessCount: guesses.length,
        } : { ...common, isMine: photo.player_id === player.id };
      });
      return [player.id, { revealed, santas, ...(revealed && { leaderboard }) }];
    }));
    state.santas = state.views[me.id].santas;
    if (state.views[me.id].revealed) state.leaderboard = leaderboard;
  }
  return { state, etag: `W/"${party.version}-${party.pack_id}-${party.pack_version}-${me.id}-${rolls}"` };
}

export function createGameRouter({
  repository, storage, maxUploadBytes, rateLimitEnabled = true, shareClientOrigin, shareSecret, siteBrand = 'santa', seasonalPacks = [],
}) {
  const router = express.Router();
  const limiter = (limit, windowMs = 15 * 60 * 1000) => (rateLimitEnabled ? rateLimit({
    windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many requests; try again later' },
  }) : (_req, _res, next) => next());
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxUploadBytes, files: 1, fields: 6, parts: 7 },
    fileFilter: (_req, file, done) => done(imageTypes.has(file.mimetype)
      ? null : httpError(415, 'Only JPEG, PNG, and WebP images are supported'), imageTypes.has(file.mimetype)),
  });
  const shareUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_SHARE_IMAGE_BYTES, files: 1, fields: 0, parts: 1 },
    fileFilter: (_req, file, done) => done(file.mimetype === 'image/png'
      ? null : httpError(415, 'Share images must be PNG files'), file.mimetype === 'image/png'),
  });
  const signShareCard = (id, expires) => createHmac('sha256', shareSecret)
    .update(`${id}\n${expires}`).digest('base64url');

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  async function authenticate(req, _res, next) {
    const code = readCode(req.params.code);
    const token = /^Bearer ([\w-]{20,100})$/.exec(req.get('authorization') ?? '')?.[1];
    const linked = token && await repository.findNotificationPlayer(code, hashToken(token));
    req.notificationAccess = Boolean(linked);
    let me = linked || (req.account && await repository.findAccountPlayer(code, req.account.id));
    if (!me && token) me = await repository.findPlayer(code, hashToken(token));
    if (!linked && me?.account_id && me.account_id !== req.account?.id) {
      throw httpError(401, 'Sign in to the account that saved this party');
    }
    if (!me) throw httpError(401, 'Join this party to continue');
    req.me = me;
    next();
  }

  function hostOnly(req, _res, next) {
    if (!req.me.is_host) throw httpError(403, 'Only the host can do that');
    next();
  }

  async function sendState(req, res, status = 200, extra = {}) {
    const party = await repository.findParty(req.me.code);
    const snapshot = await repository.snapshot(req.me.party_id);
    const { state, etag } = buildState({ me: req.me, party, snapshot, storage, siteBrand });
    res.set('ETag', etag);
    // Compared manually: fetch() adds Cache-Control: no-cache to conditional requests, which defeats req.fresh.
    const known = (req.get('if-none-match') ?? '').split(',').map((tag) => tag.trim());
    if (status === 200 && req.method === 'GET' && known.includes(etag)) return res.status(304).end();
    res.status(status).json({ ...state, ...extra });
  }

  router.get('/packs', (_req, res) => {
    res.json({ packs: availablePacks(siteBrand, seasonalPacks).map(({ id, version, label }) => ({ id, version, label })) });
  });

  router.get('/capabilities', (_req, res) => {
    res.json({ serverGeneratedShareCards: 1, guestHostingAndFunnel: 1 });
  });

  const guestHostLimit = limiter(5);
  router.post('/parties', limiter(20), (req, res, next) => req.account ? next() : guestHostLimit(req, res, next), async (req, res) => {
    const host = newPlayer(readName(req.body), true);
    host.accountId = req.account?.id ?? null;
    const name = readPartyName(req.body?.partyName, { optional: true });
    const pack = readPack(req.body?.pack, siteBrand, seasonalPacks);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = newCode();
      try {
        await repository.createParty({ partyId: randomUUID(), code, name, host, pack });
        return res.status(201).json({
          code, name: name ?? defaultPartyName(host.name, siteBrand), playerId: host.id,
          ...(req.account ? { account: true } : { token: host.token }),
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
    throw httpError(503, 'Could not create a party; try again');
  });

  router.post('/parties/:code/players', limiter(60), async (req, res) => {
    const party = await repository.findParty(readCode(req.params.code));
    if (!party) throw httpError(404, 'Party not found');
    const existing = req.account && await repository.findAccountPlayer(party.code, req.account.id);
    if (existing) return res.json({ code: party.code, name: party.name, playerId: existing.id, account: true });
    const player = newPlayer(readName(req.body));
    player.accountId = req.account?.id;
    player.notificationEmail = req.account ? null : readOptionalEmail(req.body?.email);
    let result;
    try {
      result = await repository.addPlayer({ partyId: party.id, player });
    } catch (error) {
      if (isUniqueViolation(error)) throw httpError(409, 'Someone at this party already has that name');
      throw error;
    }
    if (result === 'closed') throw httpError(409, 'This party has already started');
    res.status(201).json({
      code: party.code, name: party.name, playerId: player.id,
      ...(req.account ? { account: true } : { token: player.token }),
    });
  });

  // Public preview for the join screen; anyone with the code can see the party name.
  router.get('/parties/:code/invite', limiter(120), async (req, res) => {
    const party = await repository.findParty(readCode(req.params.code));
    if (!party) throw httpError(404, 'Party not found');
    const open = party.phase === 'lobby';
    res.json({ code: party.code, name: open ? party.name : null, open });
  });

  router.patch('/parties/:code', limiter(30), authenticate, hostOnly, async (req, res) => {
    await repository.renameParty({ partyId: req.me.party_id, name: readPartyName(req.body?.name) });
    await sendState(req, res);
  });

  router.post('/parties/:code/submission-notifications/seen', authenticate, hostOnly, async (req, res) => {
    const ids = req.body?.playerIds;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100) {
      throw httpError(400, 'Select 1-100 submission updates');
    }
    const playerIds = ids.map((id) => readId(id, 'Submission update not found'));
    const result = await repository.markSubmissionsSeen({ partyId: req.me.party_id, playerIds });
    if (result !== 'seen') throw httpError(404, 'Submission update not found');
    await sendState(req, res);
  });

  // Lets a member act for a player they added: `?as=<playerId>`.
  async function actor(req, _res, next) {
    req.actor = req.me;
    if (req.query.as !== undefined) {
      const playerId = readId(req.query.as, 'Player not found');
      if (playerId !== req.me.id) {
        const added = await repository.findAddedPlayer({ partyId: req.me.party_id, addedBy: req.me.id, playerId });
        if (!added) throw httpError(404, 'Player not found');
        req.actor = added;
      }
    }
    next();
  }

  router.post('/parties/:code/share-cards',
    limiter(10),
    authenticate,
    actor,
    (req, _res, next) => {
      if (req.get('x-santa-request') !== '1' || req.get('sec-fetch-site') === 'cross-site') {
        return next(httpError(403, 'Open this site to continue'));
      }
      next();
    },
    shareUpload.single('image'),
    async (req, res) => {
      if (!req.actor.revealed_at) throw httpError(409, 'Reveal your results before sharing');
      const saved = await repository.shareSnapshot(req.me.party_id);
      if (!saved || !saved.snapshot.players.some((player) => player.id === req.me.id)) throw httpError(404, 'Party not found');
      const { party, snapshot } = saved;
      const actor = snapshot.players.find((player) => player.id === req.actor.id);
      if (!actor?.revealed_at || party.phase === 'lobby') throw httpError(409, 'Reveal your results before sharing');
      const { state } = buildState({ me: req.me, party, snapshot, storage, siteBrand });
      const view = state.views[actor.id];
      if (!view?.revealed) throw httpError(409, 'Reveal your results before sharing');
      const photo = snapshot.photos.find((item) => item.player_id === actor.id);
      const eyes = photo ? await storage.getEyes(photo.eyes_key) : null;
      const result = await renderShareCard({
        pack: storedPack(party), photo, eyes, actor, partyName: state.name,
        leaderboard: view.leaderboard, total: view.santas.filter((item) => item.playerId !== actor.id).length,
        isFinal: party.phase === 'reveal',
        origin: shareClientOrigin, siteBrand,
      });

      const id = randomUUID();
      const key = `shares/${id}.png`;
      const expiresAt = new Date(Date.now() + SHARE_RETENTION_MS);
      await storage.put(key, result.image);
      const expires = Math.floor(expiresAt.getTime() / 1000);
      const shareUrl = new URL(`/api/share-cards/${id}`, shareClientOrigin);
      shareUrl.searchParams.set('expires', String(expires));
      shareUrl.searchParams.set('signature', signShareCard(id, expires));
      const imageUrl = storage.read
        ? new URL(storage.url(key, expiresAt), shareClientOrigin)
        : new URL(`/${key}`, shareClientOrigin);
      res.status(201).json({ url: shareUrl.href, imageUrl: imageUrl.href, score: result.score, total: result.total, expiresAt: expiresAt.toISOString() });
    });

  router.get('/parties/:code/notification-access', limiter(60), async (req, res) => {
    const token = /^Bearer ([\w-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
    const me = token && await repository.findNotificationPlayer(readCode(req.params.code), hashToken(token));
    if (!me) throw httpError(401, 'This party link is invalid or has expired');
    req.me = me;
    await sendState(req, res);
  });

  router.get('/parties/:code', authenticate, (req, res) => sendState(req, res));

  router.post('/parties/:code/added-players', limiter(60), authenticate, async (req, res) => {
    const player = newPlayer(readName(req.body));
    let result;
    try {
      result = await repository.addPlayer({ partyId: req.me.party_id, player, addedBy: req.me.id });
    } catch (error) {
      if (isUniqueViolation(error)) throw httpError(409, 'Someone at this party already has that name');
      // The adder was removed while this request was in flight.
      if (error?.code === '23503') throw httpError(401, 'Join this party to continue');
      throw error;
    }
    if (result === 'closed') throw httpError(409, 'Players can only be added before guessing starts');
    await sendState(req, res, 201);
  });

  router.put('/parties/:code/notification-email', limiter(20), authenticate, async (req, res) => {
    const replacementToken = req.notificationAccess ? randomBytes(32).toString('base64url') : undefined;
    const result = await repository.saveNotificationEmail({
      partyId: req.me.party_id, playerId: req.me.id, email: readEmail(req.body?.email),
      replacementHash: replacementToken && hashToken(replacementToken),
    });
    if (result === 'missing') throw httpError(404, 'Player not found');
    await sendState(req, res, 200, replacementToken && result === 'saved' ? { replacementToken } : {});
  });

  router.put('/parties/:code/media-consent', limiter(60), authenticate, actor, async (req, res) => {
    const { kind, granted } = req.body ?? {};
    if (!['camera', 'photos'].includes(kind) || typeof granted !== 'boolean') {
      throw httpError(400, 'Send a camera or photos consent choice with a boolean granted value');
    }
    const result = await repository.saveMediaConsent({
      partyId: req.me.party_id, playerId: req.actor.id, kind, granted, recordedBy: req.me.id,
    });
    if (result === 'closed') throw httpError(409, 'Photo access choices are locked once guessing starts');
    if (result === 'missing') throw httpError(404, 'Player not found');
    await sendState(req, res);
  });

  router.put('/parties/:code/photo', limiter(30), authenticate, actor, upload.single('photo'), async (req, res) => {
    if (!req.file) throw httpError(400, 'A photo file is required');
    if (req.me.phase !== 'lobby') throw httpError(409, 'Photos are locked once guessing starts');
    const { source, shareConsent } = req.body ?? {};
    if (!['camera', 'photos'].includes(source) || shareConsent !== 'true') {
      throw httpError(400, 'Photo source and explicit party-sharing consent are required');
    }
    const pack = storedPack(await repository.findParty(req.me.code));
    const disguise = req.body?.disguise ?? pack.defaultDisguise;
    if (!pack.disguises.has(disguise)) {
      throw httpError(400, siteBrand !== 'mask' && pack.id === 'santa' ? 'Choose a valid Santa disguise' : 'Choose a valid disguise for this party');
    }
    if (!req.actor.media_consent[source]?.granted) {
      throw httpError(403, 'Allow this photo source before uploading');
    }
    let processed;
    try {
      processed = await processPhoto(req.file.buffer, req.file.mimetype, parseAlignment(req.body ?? {}));
    } catch (error) {
      if (error instanceof ImageError) throw httpError(422, error.message);
      throw error;
    }
    const photo = { id: randomUUID(), disguise };
    Object.assign(photo, photoKeys(req.me.party_id, photo.id));
    await Promise.all([storage.put(photo.eyesKey, processed.eyes), storage.put(photo.faceKey, processed.face)]);
    const result = await repository.savePhoto({
      partyId: req.me.party_id, playerId: req.actor.id, photo, source, recordedBy: req.me.id,
    });
    if (result.status !== 'saved') {
      await storage.remove([photo.eyesKey, photo.faceKey]);
      if (result.status === 'consent-required') throw httpError(403, 'Allow this photo source before uploading');
      throw httpError(409, 'Photos are locked once guessing starts');
    }
    if (result.replaced) {
      await storage.remove([result.replaced.eyes_key, result.replaced.face_key]).catch(console.error);
    }
    await sendState(req, res, 201);
  });

  router.delete('/parties/:code/players/:playerId', authenticate, async (req, res) => {
    const result = await repository.removePlayer({
      partyId: req.me.party_id, playerId: readId(req.params.playerId, 'Player not found'), requester: req.me,
    });
    if (result.status === 'closed') throw httpError(409, 'Players can only be removed before guessing starts');
    if (result.status === 'missing') throw httpError(404, 'Player not found');
    if (result.status === 'host') throw httpError(400, 'The host cannot be removed');
    if (result.status === 'forbidden') throw httpError(403, 'Only the host can remove that player');
    const keys = result.photos.flatMap((photo) => [photo.eyes_key, photo.face_key]);
    if (keys.length) await storage.remove(keys).catch(console.error);
    await sendState(req, res);
  });

  router.post('/parties/:code/start', authenticate, hostOnly, async (req, res) => {
    const result = await repository.advance({
      partyId: req.me.party_id, from: 'lobby', to: 'guessing', minimumPhotos: MIN_SANTAS,
    });
    if (result === 'not-enough-photos') throw httpError(409, `At least ${MIN_SANTAS} ${siteBrand === 'mask' ? 'players' : 'Santas'} need photos to start`);
    if (result !== 'advanced') throw httpError(409, 'The game has already started');
    await sendState(req, res);
  });

  router.post('/parties/:code/reopen-submissions', authenticate, hostOnly, async (req, res) => {
    const result = await repository.reopenSubmissions(req.me.party_id);
    if (result !== 'reopened') throw httpError(409, 'Submissions are already open');
    await sendState(req, res);
  });

  router.put('/parties/:code/guesses/:photoId', authenticate, actor, async (req, res) => {
    const guessedPlayerId = readId(req.body?.playerId, 'Pick someone else in this party');
    const result = await repository.addGuess({
      partyId: req.me.party_id, guesserId: req.actor.id,
      photoId: readId(req.params.photoId, siteBrand === 'mask' ? 'Disguise not found' : 'Santa not found'), guessedPlayerId,
    });
    const errors = {
      closed: [409, 'Guessing is not open'],
      'missing-photo': [404, siteBrand === 'mask' ? 'Disguise not found' : 'Santa not found'],
      'own-photo': [400, siteBrand === 'mask' ? "That's you! Guess the other disguises" : "That's you! Guess the other Santas"],
      'invalid-suspect': [400, 'Pick someone else in this party'],
      duplicate: [409, siteBrand === 'mask' ? 'You already guessed this disguise' : 'You already guessed this Santa'],
    };
    if (errors[result]) throw httpError(...errors[result]);
    await sendState(req, res);
  });

  router.post('/parties/:code/end-guessing', authenticate, hostOnly, async (req, res) => {
    const result = await repository.endGuessing(req.me.party_id);
    if (result !== 'ended') throw httpError(409, 'Guessing is not open');
    await sendState(req, res);
  });

  router.post('/parties/:code/reveal', authenticate, actor, async (req, res) => {
    const result = await repository.revealPlayer({ partyId: req.me.party_id, playerId: req.actor.id });
    if (result !== 'revealed') throw httpError(409, 'Reveal is only available once per player during guessing');
    await sendState(req, res);
  });

  return router;
}
