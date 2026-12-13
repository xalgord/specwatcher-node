// Overhead benchmark: the same Express app with and without the SDK, under load.
// Usage: npm run build && npm run bench   (writes bench/results-<date>.json and prints a Markdown table)
import autocannon from 'autocannon';
import express from 'express';
import http from 'node:http';
import os from 'node:os';
import { writeFileSync } from 'node:fs';
import { drift } from '../dist/index.mjs';
import { extractShape } from './shape.mjs';

const DURATION = Number(process.env.BENCH_SECONDS ?? 10);
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 3);
const CONNECTIONS = 50;

const order = (id) => ({
  id: `ord_${id}`, status: 'paid', currency: 'usd', total: 129.5, created_at: '2026-12-13T10:00:00Z',
  customer: { id: 'cus_1', email: 'jane@example.com', name: 'Jane Doe', address: { line1: '1 Main St', city: 'Springfield', country: 'US' } },
  items: Array.from({ length: 8 }, (_, i) => ({ sku: `sku_${i}`, name: `Item ${i}`, qty: 1 + (i % 3), price: 9.99 + i, tags: ['a', 'b'] })),
});

// A stand-in for SpecWatcher's ingest endpoint, on its own port so it doesn't share the app's event loop accounting.
let ingestBatches = 0;
const ingest = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    ingestBatches++;
    const shapes = Object.keys(JSON.parse(body).shapes ?? {});
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ack: shapes, need: [], checked: 0, new_findings: 0 }));
  });
});
await new Promise((r) => ingest.listen(0, '127.0.0.1', r));
const endpoint = `http://127.0.0.1:${ingest.address().port}`;

function app(withSdk) {
  const a = express();
  a.use(express.json());
  const monitor = withSdk ? drift({ apiKey: 'dv_ingest_bench', endpoint, env: 'bench' }) : null;
  if (monitor) a.use(monitor.express());
  a.get('/orders/:id', (req, res) => res.json(order(req.params.id)));
  return { a, monitor };
}

async function load(port) {
  const r = await autocannon({ url: `http://127.0.0.1:${port}/orders/42`, connections: CONNECTIONS, duration: DURATION });
  return { rps: r.requests.average, p50: r.latency.p50, p99: r.latency.p99, errors: r.errors + r.non2xx };
}

async function run(withSdk) {
  const { a, monitor } = app(withSdk);
  const server = await new Promise((r) => { const s = a.listen(0, '127.0.0.1', () => r(s)); });
  const port = server.address().port;
  await autocannon({ url: `http://127.0.0.1:${port}/orders/42`, connections: 10, duration: 2 }); // warm up the JIT
  const result = await load(port);
  if (monitor) await monitor.shutdown();
  await new Promise((r) => server.close(r));
  return result;
}

const median = (xs) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
const rounds = { without: [], with: [] };
for (let i = 0; i < ROUNDS; i++) {
  // Alternate the order so neither side always runs on a warmer machine.
  for (const side of i % 2 ? ['with', 'without'] : ['without', 'with']) rounds[side].push(await run(side === 'with'));
}
const summary = Object.fromEntries(
  Object.entries(rounds).map(([k, v]) => [k, { rps: Math.round(median(v.map((x) => x.rps))), p50: median(v.map((x) => x.p50)), p99: median(v.map((x) => x.p99)), errors: v.reduce((n, x) => n + x.errors, 0) }]),
);

// Cost of shaping one body, which the SDK does for the first 20 requests per route and then for 10% of them.
const sizes = { '1 KB': order(1), '10 KB': { orders: Array.from({ length: 9 }, (_, i) => order(i)) }, '100 KB': { orders: Array.from({ length: 90 }, (_, i) => order(i)) } };
const shapeCost = {};
for (const [label, body] of Object.entries(sizes)) {
  const json = JSON.stringify(body);
  for (let i = 0; i < 200; i++) extractShape(JSON.parse(json));
  const n = 2000, t0 = process.hrtime.bigint();
  for (let i = 0; i < n; i++) extractShape(JSON.parse(json));
  const parseOnly0 = process.hrtime.bigint();
  for (let i = 0; i < n; i++) JSON.parse(json);
  const t1 = process.hrtime.bigint();
  shapeCost[label] = { bytes: json.length, microsPerBody: Number((parseOnly0 - t0) - (t1 - parseOnly0)) / n / 1000 };
}

const env = { node: process.version, cpu: os.cpus()[0]?.model, cores: os.cpus().length, platform: `${os.platform()} ${os.arch()}`, durationSeconds: DURATION, rounds: ROUNDS, connections: CONNECTIONS };
const out = { date: new Date().toISOString(), env, summary, rounds, shapeCost, ingestBatches };
writeFileSync(`bench/results-${out.date.slice(0, 10)}.json`, JSON.stringify(out, null, 2));

const pct = (a, b) => `${(((a - b) / b) * 100).toFixed(1)}%`;
console.log(`| | Requests/s | p50 latency | p99 latency |\n|---|---|---|---|`);
console.log(`| Without SDK | ${summary.without.rps} | ${summary.without.p50} ms | ${summary.without.p99} ms |`);
console.log(`| With SDK | ${summary.with.rps} (${pct(summary.with.rps, summary.without.rps)}) | ${summary.with.p50} ms | ${summary.with.p99} ms |`);
console.log(`\nShaping one body (on top of JSON.parse): ${Object.entries(shapeCost).map(([k, v]) => `${k}: ${v.microsPerBody.toFixed(1)} µs`).join(', ')}`);
console.log(`Errors: without ${summary.without.errors}, with ${summary.with.errors}. Ingest batches received: ${ingestBatches}.`);
console.log(JSON.stringify(env));
ingest.close();
