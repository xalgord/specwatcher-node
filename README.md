# @specwatcher/node

The Node.js SDK for [SpecWatcher](https://specwatcher.com). It watches the requests and responses your API really handles and reports where they disagree with your OpenAPI spec: undocumented fields and routes, wrong types, unexpected nulls, status codes the spec doesn't list.

This repository is the complete source of the code that runs inside your servers. It's MIT-licensed so you can check for yourself exactly what leaves your process.

## Install

```bash
npm install @specwatcher/node
```

```ts
import express from 'express';
import { drift } from '@specwatcher/node';

const monitor = drift({ apiKey: process.env.SPECWATCHER_INGEST_KEY });
const app = express();
app.use(monitor.express());
```

| Framework | Setup |
| --- | --- |
| Express (and NestJS on Express) | `app.use(monitor.express())` |
| Fastify | `fastify.register(monitor.fastify())` |
| Hono | `app.use('*', monitor.hono())` |
| Cloudflare Workers or any fetch handler | `export default { fetch: wrapFetch(app.fetch, (env) => ({ apiKey: env.SPECWATCHER_INGEST_KEY })) }` |

Get an ingest key from your project's Setup tab at [specwatcher.com](https://specwatcher.com). Framework guides: [specwatcher.com/guides](https://specwatcher.com/guides/).

## Exactly what leaves your process

Everything the SDK sends goes to one place: a `POST` to `<endpoint>/v1/ingest`, about once a minute, in [`src/client.ts`](src/client.ts). A batch contains:

- **For each request:** the method, the route template (`/orders/{id}`, taken from your framework), the status code, the request and response media types (`application/json`), the names of query parameters, a count, and first-seen and last-seen times to the second.
- **For sampled JSON bodies:** a *shape*, built in [`src/core/shape.ts`](src/core/shape.ts). A shape records field names, JSON types (string, integer, number, boolean, null, array, object), and a format hint for strings that look like a UUID, date, date-time, email, URI or IPv4 address. It doesn't include the values themselves.

It **never** sends header values, cookies, query parameter values, path parameter values or body values. Narrow exceptions:

- **`keepValuesFor`:** string values are kept only for the JSON paths you list there, such as `["$.status"]`, so new enum values can be detected. It's empty by default.
- **`clientId`:** if you pass it, the caller's id (an API key id or tenant you choose) is sent as a 64-bit hash keyed with your ingest key, never the id itself, so findings can show how many clients are affected. Off by default.
- **Requests that no route matches,** such as a 404: the path is cleaned up in [`src/core/path.ts`](src/core/path.ts). Numbers, UUIDs, dates, long hex strings, emails, tokens and prefixed IDs like `ord_9F3kLm2` become placeholders. Plain words like `/blog/how-to-fix-drift` stay as they are.

[`test/privacy.test.ts`](test/privacy.test.ts) puts distinctive secret values in headers, cookies, query strings, paths, request bodies and nested response fields. It captures every byte the SDK sends and checks that none of those values appear.

Identical shapes are sent once and then only counted. If SpecWatcher is slow or down, your requests aren't affected: sending happens in the background with a 10-second timeout, the SDK never throws into your request path, and counts that couldn't be sent are retried on the next flush, up to a fixed buffer size.

## Sampling

- **Warm-up:** the first 20 requests per route have their bodies shaped (`warmupPerRoute`).
- **After the warm-up:** 10% of requests are shaped (`sampleRate`), with at most 60 per route each minute (`maxSamplesPerMinute`). The cost stays flat on busy routes, and a new shape still shows up within about a minute.
- **Size limit:** bodies larger than 256 KB are skipped (`maxBodyBytes`).

## Overhead

`npm run build && npm run bench` runs the same Express app with and without the SDK under load ([`bench/run.mjs`](bench/run.mjs)). The route returns a 1.2 KB JSON order and does no other work, which is the worst case for overhead. It ran 3 alternating rounds of 10 s with 50 connections, on Node 22 on a 2-core Intel Xeon VM, with the load generator on the same machine:

| | Requests/s | p50 latency | p99 latency |
| --- | --- | --- | --- |
| Without SDK | 13,894 | 2 ms | 8 ms |
| With SDK | 12,776 (−8.0%) | 3 ms | 8 ms |

That's about **6 µs of CPU per request**. On a route that spends even 5 ms on a database call, it comes to around 0.1%. Shaping a body, which only happens for sampled requests, takes about 58 µs for 1 KB, 0.5 ms for 10 KB and 3 ms for 100 KB. Run the benchmark on your own hardware; numbers vary with CPU and Node version.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `apiKey` | `SPECWATCHER_INGEST_KEY` | Ingest key for one project |
| `env` | `DV_ENV`, then `NODE_ENV` | Environment name, e.g. `production` |
| `sampleRate` | `0.1` | Share of requests shaped after the warm-up |
| `warmupPerRoute` | `20` | Requests per route always shaped first |
| `maxSamplesPerMinute` | `60` | Most bodies shaped per route each minute after the warm-up |
| `maxBodyBytes` | `262144` | Larger bodies are skipped |
| `captureRequestBodies` | `true` | Also shape JSON request bodies |
| `keepValuesFor` | `[]` | JSON paths whose string values may be kept |
| `ignore` | `[]` | Routes to skip, as strings or regular expressions |
| `clientId` | none | `(req) => id`: who is calling, sent only as a keyed hash; findings then count affected clients |
| `enabled` | on when a key is set | Turn the SDK off without removing it |

## Development

```bash
npm install
npm test          # unit tests, including the privacy test
npm run typecheck
npm run build     # dist/ (ESM, CommonJS, types)
npm run bench     # overhead benchmark
```

Security issues: hello@specwatcher.com. See [specwatcher.com/security](https://specwatcher.com/security/) for retention and deletion.

## License

MIT
