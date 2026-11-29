import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { createLocalStorage, createS3Storage, photoKeys } from '../src/photos.js';
import { renderShareCard } from '../src/share-card.js';

const actor = { id: 'a', name: `O'Brien & "Friends"` };
const leaderboard = [{ playerId: 'a', name: actor.name, score: 1 }];
const base = { actor, leaderboard, total: 2, partyName: 'Family & Friends', origin: 'https://example.test', siteBrand: 'mask', isFinal: true };
const santa = { id: 'santa', version: 1, defaultDisguise: 'happy' };
const detective = { id: 'year-round', version: 1, defaultDisguise: 'detective' };

test('cards render the selected artwork and legacy disguises with safely escaped text', async () => {
  const eyes = await sharp({ create: { width: 420, height: 96, channels: 3, background: '#00ff00' } }).webp().toBuffer();
  const render = (pack, disguise, photo = true) => renderShareCard({
    ...base, pack, photo: photo ? { disguise } : null, eyes: photo ? eyes : null,
  });
  const current = await render(santa, 'surprised');
  const legacy = await render(santa, 'sneezy');
  assert.deepEqual(legacy.image, current.image);
  const mask = await render(detective, 'detective');
  const blank = await render(detective, undefined, false);
  const provisional = await renderShareCard({ ...base, isFinal: false, pack: detective, photo: null, eyes: null });
  assert.notDeepEqual(provisional.image, blank.image, 'provisional standings are labeled differently from final standings');
  assert.notDeepEqual(mask.image, blank.image);
  assert.notDeepEqual(mask.image, current.image);
  const variants = new Set();
  for (const disguise of ['detective', 'headliner', 'inventor', 'host', 'entertainer', 'trailblazer', 'golfer']) {
    const card = await render(detective, disguise);
    variants.add(card.image.toString('base64'));
  }
  assert.equal(variants.size, 7, 'each year-round choice has matching, distinct server artwork');
  const { data, info } = await sharp(mask.image).raw().toBuffer({ resolveWithObject: true });
  let green = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    if (data[i] < 60 && data[i + 1] > 200 && data[i + 2] < 60) green += 1;
  }
  assert.ok(green > 100, 'the eye strip is rendered into the disguise');
  await assert.rejects(render(detective, 'unknown'), /Unsupported share artwork/);
  await assert.rejects(renderShareCard({ ...base, pack: detective, photo: { disguise: 'detective' }, eyes: null }), /Eye image is missing/);
  await assert.rejects(renderShareCard({ ...base, pack: santa, photo: null, eyes: null, leaderboard: Array(200).fill(leaderboard[0]) }), /Too many players/);
});

test('internal eye reads are restricted to generated media keys for local and S3 storage', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'santa-eyes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const local = createLocalStorage({ directory, secret: 'test-secret' });
  const { eyesKey, faceKey } = photoKeys(randomUUID(), randomUUID());
  const bytes = Buffer.from('eye strip');
  await local.put(eyesKey, bytes);
  assert.deepEqual(await local.getEyes(eyesKey), bytes);
  for (const key of [faceKey, `media/../${faceKey}`, 'media/not-a-photo.webp']) {
    await assert.rejects(local.getEyes(key), /Invalid eye image key/);
  }

  const originalSend = S3Client.prototype.send;
  t.after(() => { S3Client.prototype.send = originalSend; });
  S3Client.prototype.send = async (command) => {
    assert.ok(command instanceof GetObjectCommand);
    assert.deepEqual(command.input, { Bucket: 'media-bucket', Key: eyesKey });
    return { Body: { transformToByteArray: async () => bytes } };
  };
  const s3 = createS3Storage({ region: 'us-east-1', mediaBucket: 'media-bucket', revealBucket: 'reveal-bucket' });
  assert.deepEqual(await s3.getEyes(eyesKey), bytes);
  await assert.rejects(s3.getEyes(faceKey), /Invalid eye image key/);
});
