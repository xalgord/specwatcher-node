# Changelog

## 0.4.0 (2026-12-15)

- New `clientId` option: a function from the request (Express `req`, Fastify `request`, Hono context, fetch `Request`) to the caller's id, such as an API key id or tenant. Findings then show how many of your API's clients hit them. Only a 64-bit hash keyed with your ingest key is sent, never the id, so SpecWatcher can count clients but can't tell who they are.
- New `sdkName` option, used by the SpecWatcher proxy to name itself in batches.

## 0.3.0 (2026-12-13)

- New `maxSamplesPerMinute` option (default 60): after the warm-up, at most this many bodies per route are shaped each minute, so busy routes cost the same as quiet ones. Overhead on a trivial Express route went from 31% to 8% of throughput in `npm run bench`.
- Unmatched paths: Stripe-style prefixed IDs (`ord_9F3kLm2`, `sk_live_51HxYz`) and mixed letter and digit segments of 10 or more characters now become `{token}` instead of being kept.
- Less work per request: the path is normalized once, the ignore list is skipped when empty, and timestamps are formatted once a second.

## 0.2.0 (2026-12-08)

- Plain fetch handlers and Cloudflare Workers (`wrapFetch`), with a flush fix for Workers.
