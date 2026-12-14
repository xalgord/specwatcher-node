import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import Fastify from 'fastify';
import { Hono } from 'hono';
import type { AddressInfo } from 'node:net';
import { clientHash } from '../src/core/index';
import { DriftClient, drift, wrapFetch, type DriftOptions } from '../src/index';

const SECRET_EMAIL = 'jane.secret@example.com';
const SECRET_NAME = 'Jane Q Secret';

function capturingFetch() {
  const batches: any[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    batches.push({ body, raw: String(init.body), headers: init.headers });
    return new Response(JSON.stringify({ ok: true, ack: Object.keys(body.shapes), need: [], checked: 0, new_findings: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { batches, fetchImpl };
}

function opts(fetchImpl: typeof fetch, extra: Partial<DriftOptions> = {}): DriftOptions {
  return { apiKey: 'dv_ingest_test', endpoint: 'https://ingest.test', env: 'test', autoFlush: 'manual', fetch: fetchImpl, ...extra };
}

const servers: Array<{ close: () => void }> = [];
afterEach(() => {
  while (servers.length) servers.pop()!.close();
});

describe('Express', () => {
  it('records route templates and value-free shapes', async () => {
    const { batches, fetchImpl } = capturingFetch();
    const dv = drift(opts(fetchImpl));
    const app = express();
    app.use(express.json());
    app.use(dv.express());
    app.get('/orders/:id', (_req, res) => {
      res.json({ id: 'ord_1', customer: { email: SECRET_EMAIL, name: SECRET_NAME }, total: 9.5 });
    });
    app.post('/orders', (req, res) => {
      res.status(201).json({ id: 'ord_2', note: req.body.note });
    });
    const server = app.listen(0);
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    await fetch(`http://127.0.0.1:${port}/orders/42?expand=customer`);
    await fetch(`http://127.0.0.1:${port}/orders/43`);
    await fetch(`http://127.0.0.1:${port}/orders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note: SECRET_NAME }) });
    await fetch(`http://127.0.0.1:${port}/missing/7`);
    await new Promise((r) => setTimeout(r, 20));
    await dv.flush();

    expect(batches).toHaveLength(1);
    const { body, raw } = batches[0];
    expect(raw).not.toContain(SECRET_EMAIL);
    expect(raw).not.toContain(SECRET_NAME);
    expect(raw).not.toContain('ord_1');
    const byRoute = Object.fromEntries(body.observations.map((o: any) => [`${o.method} ${o.route} ${o.status}`, o]));
    expect(Object.keys(byRoute).sort()).toEqual(['GET /missing/{int} 404', 'GET /orders/{id} 200', 'POST /orders 201']);
    expect(byRoute['GET /orders/{id} 200'].route_source).toBe('framework');
    expect(byRoute['GET /missing/{int} 404'].route_source).toBe('normalized');
    expect(byRoute['POST /orders 201'].req_shape).toMatch(/^[0-9a-f]{16}$/);
    // Two GETs with the same shape aggregate into one observation per query set.
    const getShape = body.shapes[byRoute['GET /orders/{id} 200'].res_shape];
    expect(getShape.p.customer.p.email).toEqual({ t: 'str', f: 'email' });
    expect(batches[0].headers.authorization).toBe('Bearer dv_ingest_test');
  });

  it('sends each shape only once and fails open when the server is down', async () => {
    const { batches, fetchImpl } = capturingFetch();
    const dv = drift(opts(fetchImpl));
    const app = express();
    app.use(dv.express());
    app.get('/ping', (_req, res) => res.json({ ok: true }));
    const server = app.listen(0);
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    await fetch(`http://127.0.0.1:${port}/ping`);
    await new Promise((r) => setTimeout(r, 10));
    await dv.flush();
    await fetch(`http://127.0.0.1:${port}/ping`);
    await new Promise((r) => setTimeout(r, 10));
    await dv.flush();
    expect(Object.keys(batches[0].body.shapes)).toHaveLength(1);
    expect(Object.keys(batches[1].body.shapes)).toHaveLength(0);

    const failing = drift(opts((async () => { throw new Error('network down'); }) as unknown as typeof fetch));
    failing.client.record({ method: 'GET', path: '/x', status: 200, resBody: { a: 1 } });
    await expect(failing.flush()).resolves.toBeUndefined();
  });
});

describe('Fastify', () => {
  it('records via onSend hook', async () => {
    const { batches, fetchImpl } = capturingFetch();
    const dv = drift(opts(fetchImpl));
    const app = Fastify();
    await app.register(dv.fastify());
    app.get('/users/:userId', async () => ({ id: 1, email: SECRET_EMAIL }));
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/users/5?fields=email' });
    expect(res.statusCode).toBe(200);
    await dv.flush();
    const o = batches[0].body.observations[0];
    expect(o).toMatchObject({ method: 'GET', route: '/users/{userId}', status: 200, route_source: 'framework', query: ['fields'] });
    expect(batches[0].raw).not.toContain(SECRET_EMAIL);
    await app.close();
  });
});

describe('Hono', () => {
  it('records matched route and shapes the cloned response', async () => {
    const { batches, fetchImpl } = capturingFetch();
    const dv = drift(opts(fetchImpl));
    const app = new Hono();
    app.use('*', dv.hono());
    app.get('/items/:sku', (c) => c.json({ sku: c.req.param('sku'), price: 3, owner: SECRET_EMAIL }));
    const res = await app.request('/items/abc-123');
    expect(await res.json()).toMatchObject({ sku: 'abc-123' });
    await new Promise((r) => setTimeout(r, 20));
    await dv.flush();
    const o = batches[0].body.observations[0];
    expect(o).toMatchObject({ method: 'GET', route: '/items/{sku}', status: 200 });
    expect(batches[0].raw).not.toContain(SECRET_EMAIL);
    expect(Object.values(batches[0].body.shapes)[0]).toMatchObject({ t: 'obj', p: { owner: { t: 'str', f: 'email' } } });
  });
});

describe('affected clients', () => {
  it('sends a keyed hash of the caller id, never the id, for Express, Hono and fetch handlers', async () => {
    const { batches, fetchImpl } = capturingFetch();
    const dv = drift(opts(fetchImpl, { clientId: (req: any) => req.headers['x-tenant'] }));
    const app = express();
    app.use(dv.express());
    app.get('/orders/:id', (_req, res) => res.json({ id: 1 }));
    const server = app.listen(0);
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    for (const tenant of ['acme-corp', 'globex', 'acme-corp', 'initech']) await fetch(`http://127.0.0.1:${port}/orders/1`, { headers: { 'x-tenant': tenant } });
    await fetch(`http://127.0.0.1:${port}/orders/2`); // no caller id: counted, no client
    await new Promise((r) => setTimeout(r, 20));
    await dv.flush();
    const o = batches[0].body.observations.find((x: any) => x.route === '/orders/{id}');
    expect(o.count).toBe(5);
    expect(o.clients.sort()).toEqual(['acme-corp', 'globex', 'initech'].map((t) => clientHash('dv_ingest_test', t)).sort());
    for (const t of ['acme-corp', 'globex', 'initech']) expect(batches[0].raw).not.toContain(t);

    const h = capturingFetch();
    const dh = drift(opts(h.fetchImpl, { clientId: (c: any) => c.req.header('x-api-key') }));
    const hono = new Hono();
    hono.use('*', dh.hono());
    hono.get('/ping', (c) => c.json({ ok: true }));
    await hono.request('/ping', { headers: { 'x-api-key': 'key_123' } });
    await new Promise((r) => setTimeout(r, 20));
    await dh.flush();
    expect(h.batches[0].body.observations[0].clients).toEqual([clientHash('dv_ingest_test', 'key_123')]);

    const f = capturingFetch();
    const handler = wrapFetch(async () => Response.json({ ok: true }), () => opts(f.fetchImpl, { clientId: (req: Request) => req.headers.get('x-client') }));
    const waits: Promise<unknown>[] = [];
    await handler(new Request('https://api.test/v1/x', { headers: { 'x-client': 'mobile-app' } }), {}, { waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
    expect(f.batches[0].body.observations[0].clients).toEqual([clientHash('dv_ingest_test', 'mobile-app')]);
  });

  it('never lets a failing clientId break a request', async () => {
    const { batches, fetchImpl } = capturingFetch();
    const errors: unknown[] = [];
    const dv = drift(opts(fetchImpl, { clientId: () => { throw new Error('boom'); }, onError: (e) => errors.push(e) }));
    const app = express();
    app.use(dv.express());
    app.get('/x', (_req, res) => res.json({ ok: true }));
    const server = app.listen(0);
    servers.push(server);
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/x`);
    expect(r.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    await dv.flush();
    expect(batches[0].body.observations[0].clients).toBeUndefined();
    expect(errors).toHaveLength(1);
  });
});

describe('plain fetch handler (Cloudflare Workers)', () => {
  it('wraps a fetch handler, reads options from env, honours ignore and uses waitUntil', async () => {
    const { batches, fetchImpl } = capturingFetch();
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const handler = async (req: Request) => {
      const path = new URL(req.url).pathname;
      if (path === '/') return new Response('<h1>home</h1>', { headers: { 'content-type': 'text/html' } });
      return Response.json({ id: 'm1', owner: SECRET_EMAIL, up: true }, { status: path.endsWith('/missing') ? 404 : 200 });
    };
    const fetchFn = wrapFetch(handler, (env: { KEY: string }) => ({ ...opts(fetchImpl), apiKey: env.KEY, flushIntervalMs: 1000, ignore: [/^(?!\/api\/)/] }));
    const env = { KEY: 'dv_ingest_test' };
    const r1 = await fetchFn(new Request('https://x.test/api/monitors/m1?limit=5'), env, ctx);
    expect(await r1.json()).toMatchObject({ id: 'm1' });
    await fetchFn(new Request('https://x.test/'), env, ctx);
    await Promise.all(pending);
    // The next request after the flush interval sends the batch.
    await new Promise((r) => setTimeout(r, 1050));
    await fetchFn(new Request('https://x.test/api/monitors/missing'), env, ctx);
    await Promise.all(pending);
    const obs = batches.flatMap((b) => b.body.observations);
    expect(obs.map((o: { route: string }) => o.route)).not.toContain('/');
    expect(obs.find((o: { status: number }) => o.status === 200)).toMatchObject({ method: 'GET', route_source: 'normalized', query: ['limit'] });
    expect(batches.map((b) => b.raw).join('')).not.toContain(SECRET_EMAIL);
  });

  it('passes the response through untouched when disabled', async () => {
    const fetchFn = wrapFetch(async () => new Response('ok'), { enabled: false });
    const res = await fetchFn(new Request('https://x.test/api/x'), {}, {});
    expect(await res.text()).toBe('ok');
  });
});

describe('sampling', () => {
  it('shapes every body during the warm-up, then caps sampled bodies per route each minute', () => {
    const c = new DriftClient({ apiKey: 'k', endpoint: 'https://ingest.test', autoFlush: 'manual', warmupPerRoute: 3, sampleRate: 1, maxSamplesPerMinute: 2 });
    const hot = Array.from({ length: 10 }, () => c.shouldCaptureBody('GET', '/orders/42'));
    expect(hot).toEqual([true, true, true, true, true, false, false, false, false, false]);
    // Another route has its own warm-up and budget.
    expect(c.shouldCaptureBody('GET', '/customers')).toBe(true);
  });
});
