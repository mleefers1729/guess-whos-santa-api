import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { createGameRouter } from '../src/game.js';
import { createMonitorRouter } from '../src/monitor.js';

async function serve(t, router) {
  const app = express();
  app.use(express.json());
  app.use(router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return async (path, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Santa-Request': '1', ...headers },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
}

test('guest creation stores a hash and limits unauthenticated hosts', async (t) => {
  const parties = [];
  const call = await serve(t, createGameRouter({
    repository: { createParty: async (party) => parties.push(party) },
    storage: {}, maxUploadBytes: 1000, rateLimitEnabled: true,
  }));
  const first = await call('/parties', { name: 'Host' });
  assert.equal(first.status, 201);
  assert.match(first.body.token, /^[\w-]{43}$/);
  assert.deepEqual(parties[0].host.tokenHash, createHash('sha256').update(first.body.token).digest());
  assert.equal(parties[0].host.accountId, null);
  assert.equal(parties[0].host.isHost, true);
  for (let i = 0; i < 4; i += 1) assert.equal((await call('/parties', { name: 'Host' })).status, 201);
  assert.equal((await call('/parties', { name: 'Host' })).status, 429);
  assert.equal(parties.length, 5);
});

test('funnel endpoint rejects extra data and cross-site requests', async (t) => {
  const events = [];
  const call = await serve(t, createMonitorRouter({
    repository: { recordFunnelEvent: async (event) => events.push(event) },
    secureCookies: false, rateLimitEnabled: false,
  }));
  const event = { event: 'host_submit', source: 'facebook', campaign: 'family', viewport: 'narrow' };
  assert.equal((await call('/monitor/funnel-events', event)).status, 204);
  assert.equal((await call('/monitor/funnel-events', { ...event, partyCode: 'ABC234' })).status, 400);
  assert.equal((await call('/monitor/funnel-events', { ...event, source: 'unrecognized' })).status, 400);
  assert.equal((await call('/monitor/funnel-events', event, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.deepEqual(events, [event]);
});
