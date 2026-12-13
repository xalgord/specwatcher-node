import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { drift } from '../src/index';

// Everything the SDK sends goes through the fetch below, so if a value isn't in `raw`, it never left the process.
const SECRETS = {
  bodyField: 'sk_live_body_8f3a',
  nested: 'jane.private@example.org',
  arrayItem: 'card_4242_secret',
  requestBody: 'request-body-secret-77',
  header: 'Bearer header-secret-91',
  cookie: 'session=cookie-secret-12',
  queryValue: 'query-secret-55',
  pathId: '9f1c2e7a-5d3b-4c1a-9e8f-2b7d6a4c3e10',
};

function capture() {
  const sent: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent.push(String(init.body));
    const body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ ok: true, ack: Object.keys(body.shapes ?? {}), need: [], checked: 0, new_findings: 0 }), { headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

const servers: Array<{ close: () => void }> = [];
afterEach(() => {
  while (servers.length) servers.pop()!.close();
});

describe('what leaves your process', () => {
  it('sends no header, cookie, query, path or body values, only field names and types', async () => {
    const { sent, fetchImpl } = capture();
    const dv = drift({ apiKey: 'dv_ingest_test', endpoint: 'https://ingest.test', autoFlush: 'manual', fetch: fetchImpl, sampleRate: 1 });
    const app = express();
    app.use(express.json());
    app.use(dv.express());
    app.post('/accounts/:accountId/charges', (req, res) => {
      res.status(201).json({ key: SECRETS.bodyField, owner: { email: SECRETS.nested }, cards: [SECRETS.arrayItem], echo: req.body.note, amount: 1200 });
    });
    const server = app.listen(0);
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    for (let i = 0; i < 3; i++) {
      await fetch(`http://127.0.0.1:${port}/accounts/${SECRETS.pathId}/charges?token=${SECRETS.queryValue}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: SECRETS.header, cookie: SECRETS.cookie },
        body: JSON.stringify({ note: SECRETS.requestBody }),
      });
    }
    await new Promise((r) => setTimeout(r, 20));
    await dv.flush();

    expect(sent.length).toBeGreaterThan(0);
    const raw = sent.join('\n');
    for (const [where, value] of Object.entries(SECRETS)) expect(raw, `${where} leaked`).not.toContain(value.replace(/^Bearer |^session=/, ''));
    // What it does send: the route template, the query parameter name, and the shape of the bodies.
    expect(raw).toContain('/accounts/{accountId}/charges');
    expect(raw).toContain('token');
    expect(raw).toContain('"t":"str"');
  });

  it('does not put unknown path segments into routes when no framework template exists', async () => {
    const { sent, fetchImpl } = capture();
    const dv = drift({ apiKey: 'dv_ingest_test', endpoint: 'https://ingest.test', autoFlush: 'manual', fetch: fetchImpl });
    const app = express();
    app.use(dv.express());
    app.use((_req, res) => res.status(404).json({ error: 'not found' }));
    const server = app.listen(0);
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    await fetch(`http://127.0.0.1:${port}/files/${SECRETS.pathId}`);
    await fetch(`http://127.0.0.1:${port}/users/12345/avatar`);
    await fetch(`http://127.0.0.1:${port}/orders/ord_9F3kLm2`);
    await fetch(`http://127.0.0.1:${port}/keys/sk_live_51HxYz`);
    await new Promise((r) => setTimeout(r, 20));
    await dv.flush();
    const raw = sent.join('\n');
    expect(raw).not.toContain(SECRETS.pathId);
    expect(raw).not.toContain('12345');
    expect(raw).not.toContain('ord_9F3kLm2');
    expect(raw).not.toContain('sk_live_51HxYz');
  });
});
