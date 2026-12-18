import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/api/app.js';
import { makeHarness, type Harness } from './harness.js';

let h: Harness;
let server: Server;
let base: string;

async function boot(env: Record<string, string> = {}, rateLimits = false) {
  h = await makeHarness(env);
  server = createServer(createApp(h.d, h.svc, { rateLimits }));
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => { await new Promise((r) => server?.close(r)); });

const call = (path: string, init: RequestInit & { as?: string; json?: unknown } = {}) =>
  fetch(base + path, {
    ...init,
    headers: { ...(init.json ? { 'content-type': 'application/json' } : {}), ...(init.as ? { authorization: `Bearer ${h.userJwt(init.as)}` } : {}), ...(init.headers as object) },
    body: init.json ? JSON.stringify(init.json) : init.body,
  });

describe('HTTP API', () => {
  beforeEach(async () => { await boot(); });

  it('requires auth on every session endpoint', async () => {
    for (const [m, p] of [['POST', '/sessions'], ['GET', '/sessions/00000000-0000-4000-8000-000000000000'], ['POST', '/sessions/00000000-0000-4000-8000-000000000000/token'], ['GET', '/sessions/00000000-0000-4000-8000-000000000000/recording']] as const) {
      expect((await call(p, { method: m })).status, `${m} ${p}`).toBe(401);
    }
    const bad = await fetch(base + '/sessions', { method: 'POST', headers: { authorization: 'Bearer nope' } });
    expect(bad.status).toBe(401);
  });

  it('full flow over HTTP: create (idempotent) -> consent -> token -> webhooks -> state -> end -> recording', async () => {
    const mk = () => call('/sessions', { method: 'POST', as: 'alice', json: { userAId: 'alice', userBId: 'bob' }, headers: { 'idempotency-key': 'abcdefgh-1' } });
    const r1 = await mk();
    expect(r1.status).toBe(201);
    const s1: any = await r1.json();
    const r2 = await mk();
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as any).id).toBe(s1.id);
    expect(h.lk.rooms.size).toBe(1);

    const id = s1.id;
    // not a member
    expect((await call(`/sessions/${id}/token`, { method: 'POST', as: 'mallory' })).status).toBe(403);
    // consent required first
    const noConsent = await call(`/sessions/${id}/token`, { method: 'POST', as: 'alice' });
    expect(noConsent.status).toBe(403);
    expect(((await noConsent.json()) as any).error.code).toBe('CONSENT_REQUIRED');

    for (const u of ['alice', 'bob']) {
      expect((await call(`/sessions/${id}/consent`, { method: 'POST', as: u })).status).toBe(200);
      const t = await call(`/sessions/${id}/token`, { method: 'POST', as: u });
      expect(t.status).toBe(200);
      const body: any = await t.json();
      expect(body.token).toContain(u);
      expect(body.url).toBe('wss://lk.test');
      expect(body.leaveToken).toBeTruthy();
    }

    // LiveKit webhooks (signature verified by the port; here 'valid-signature')
    const post = (e: unknown, sig = 'valid-signature') => fetch(base + '/livekit/webhook', { method: 'POST', headers: { authorization: sig, 'content-type': 'application/webhook+json' }, body: JSON.stringify(e) });
    const room = h.lk.rooms.keys().next().value as string;
    expect((await post(h.ev('participant_joined', { roomName: room, identity: 'alice' }), 'forged')).status).toBe(401);
    for (const u of ['alice', 'bob']) {
      expect((await post(h.ev('participant_joined', { roomName: room, identity: u }))).status).toBe(200);
      expect((await post(h.ev('track_published', { roomName: room, identity: u, trackSource: 'CAMERA' }))).status).toBe(200);
    }
    // Webhook endpoint only enqueued; nothing processed until the worker runs.
    expect(((await (await call(`/sessions/${id}`, { as: 'alice' })).json()) as any).status).toBe('CREATED');
    await h.drain();
    const live: any = await (await call(`/sessions/${id}`, { as: 'alice' })).json();
    expect(live.status).toBe('ACTIVE');
    expect(live.endsAt - live.startsAt).toBe(25_000);
    expect(typeof live.serverTime).toBe('number');

    expect((await call(`/sessions/${id}/recording`, { as: 'alice' })).status).toBe(404); // not ready yet

    await h.advance(27_000);
    await h.egressEnded(id);
    const rec: any = await (await call(`/sessions/${id}/recording`, { as: 'bob' })).json();
    expect(rec.recordings).toHaveLength(2);
    expect((await call(`/sessions/${id}/recording`, { as: 'mallory' })).status).toBe(403);
    h.expectClean();
  });

  it('duplicate webhook deliveries collapse to one job', async () => {
    const e = h.ev('room_started', { roomName: 'x' });
    const post = () => fetch(base + '/livekit/webhook', { method: 'POST', headers: { authorization: 'valid-signature' }, body: JSON.stringify(e) });
    await post(); await post();
    expect(h.sched.pending('process-webhook')).toHaveLength(1);
  });

  it('leave via sendBeacon: text/plain body + leaveToken, no Authorization header', async () => {
    const s = await h.startActive();
    const { leaveToken } = await h.svc.sessions.issueToken(s.id, 'alice');
    const bad = await fetch(`${base}/sessions/${s.id}/leave`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ leaveToken: 'garbage' }) });
    expect(bad.status).toBe(401);
    const ok = await fetch(`${base}/sessions/${s.id}/leave`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ leaveToken }) });
    expect(ok.status).toBe(200);
    await h.drain();
    expect((await h.session(s.id)).endReason).toBe('USER_LEFT');
    // leave token for another session is rejected
    const other = await fetch(`${base}/sessions/00000000-0000-4000-8000-000000000000/leave`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ leaveToken }) });
    expect(other.status).toBe(401);
  });

  it('validates input and returns 400', async () => {
    expect((await call('/sessions', { method: 'POST', as: 'alice', json: { userAId: 'alice' } })).status).toBe(400);
    expect((await call('/sessions/not-a-uuid', { as: 'alice' })).status).toBe(400);
    expect((await call('/sessions', { method: 'POST', as: 'alice', json: { userAId: 'alice', userBId: 'bob' }, headers: { 'idempotency-key': 'x' } })).status).toBe(400);
  });

  it('CORS: allowed origin echoed, other origins not', async () => {
    const ok = await fetch(base + '/sessions/00000000-0000-4000-8000-000000000000', { headers: { origin: 'https://app.test' } });
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://app.test');
    const no = await fetch(base + '/sessions/00000000-0000-4000-8000-000000000000', { headers: { origin: 'https://evil.test' } });
    expect(no.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('health + readiness + metrics', async () => {
    expect((await call('/healthz')).status).toBe(200);
    const r = await call('/readyz');
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).checks.db).toBe('ok');
    expect((await call('/metrics')).status).toBe(200);
  });
});

describe('HTTP API rate limits', () => {
  it('token endpoint is limited per user', async () => {
    await boot({ RATE_LIMIT_TOKEN_PER_MIN: '3' }, true);
    const s = await h.newSession();
    await h.svc.sessions.consent(s.id, 'alice');
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await call(`/sessions/${s.id}/token`, { method: 'POST', as: 'alice' })).status);
    expect(codes.slice(0, 3)).toEqual([200, 200, 200]);
    expect(codes.slice(3)).toEqual([429, 429]);
    // another user has their own budget
    await h.svc.sessions.consent(s.id, 'bob');
    expect((await call(`/sessions/${s.id}/token`, { method: 'POST', as: 'bob' })).status).toBe(200);
  });
});
