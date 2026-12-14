import { frameworkRouteToOpenApi, isJsonMediaType, joinRoute } from './core/index';
import { DriftClient, NOT_CAPTURED, safeParse, type DriftOptions } from './client';

/* eslint-disable @typescript-eslint/no-explicit-any */

function headerString(v: unknown): string {
  if (Array.isArray(v)) return String(v[0] ?? '');
  return v === undefined || v === null ? '' : String(v);
}

function queryKeysFromUrl(url: string): string[] {
  const i = url.indexOf('?');
  if (i < 0) return [];
  try {
    return [...new Set(new URLSearchParams(url.slice(i + 1)).keys())];
  } catch {
    return [];
  }
}

function toBuffer(chunk: unknown, encoding: unknown): Uint8Array | null {
  if (chunk === undefined || chunk === null || typeof chunk === 'function') return null;
  if (typeof chunk === 'string') return Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8');
  if (chunk instanceof Uint8Array) return chunk;
  return null;
}

/**
 * Express (4 and 5) middleware. Register it early, after any compression middleware,
 * so it sees uncompressed bodies: app.use(compression()); app.use(dv.express());
 */
export function expressMiddleware(client: DriftClient) {
  return function dvExpress(req: any, res: any, next: (err?: unknown) => void): void {
    if (!client.enabled) return next();
    let capture = false;
    const chunks: Uint8Array[] = [];
    let size = 0;
    let overflow = false;
    try {
      capture = client.shouldCaptureBody(req.method, req.originalUrl ?? req.url ?? '/');
    } catch (e) {
      client.reportError(e);
    }
    const collect = (chunk: unknown, encoding: unknown) => {
      if (overflow) return;
      try {
        const buf = toBuffer(chunk, encoding);
        if (!buf) return;
        size += buf.length;
        if (size > client.maxBodyBytes) {
          overflow = true;
          chunks.length = 0;
          return;
        }
        chunks.push(buf);
      } catch {
        overflow = true;
      }
    };
    if (capture) {
      const write = res.write;
      const end = res.end;
      res.write = function (this: any, chunk: unknown, encoding?: unknown, ...rest: unknown[]) {
        collect(chunk, encoding);
        return write.call(this, chunk, encoding, ...rest);
      };
      res.end = function (this: any, chunk?: unknown, encoding?: unknown, ...rest: unknown[]) {
        collect(chunk, encoding);
        return end.call(this, chunk, encoding, ...rest);
      };
    }
    res.once('finish', () => {
      try {
        const routePath = req.route && typeof req.route.path === 'string' ? req.route.path : undefined;
        const route = routePath ? joinRoute(req.baseUrl ?? '', routePath) : undefined;
        const resCt = headerString(res.getHeader('content-type'));
        const encoded = !!res.getHeader('content-encoding');
        let resBody: unknown = NOT_CAPTURED;
        if (capture && !overflow && !encoded && chunks.length > 0 && isJsonMediaType(resCt)) {
          resBody = safeParse(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8'));
        }
        const reqCt = headerString(req.headers?.['content-type']);
        const reqBody =
          capture && client.captureRequestBodies && isJsonMediaType(reqCt) && req.body !== undefined && typeof req.body === 'object' ? req.body : NOT_CAPTURED;
        const rawUrl: string = req.originalUrl ?? req.url ?? '/';
        client.record({
          client: client.identify(req),
          method: req.method,
          route,
          path: rawUrl,
          status: res.statusCode,
          reqContentType: reqCt,
          resContentType: resCt,
          reqBody,
          resBody,
          query: queryKeysFromUrl(rawUrl),
        });
      } catch (e) {
        client.reportError(e);
      }
    });
    next();
  };
}

/** Fastify (4 and 5) plugin: fastify.register(dv.fastify()). Applies to all routes. */
export function fastifyPlugin(client: DriftClient) {
  const plugin: any = function dvFastify(fastify: any, _opts: unknown, done: () => void) {
    fastify.addHook('onRequest', (request: any, _reply: any, hookDone: () => void) => {
      try {
        request.dvCapture = client.enabled && client.shouldCaptureBody(request.method, request.url);
      } catch (e) {
        client.reportError(e);
      }
      hookDone();
    });
    fastify.addHook('onSend', (request: any, reply: any, payload: unknown, hookDone: (err: null, payload: unknown) => void) => {
      try {
        if (client.enabled) {
          const template: string | undefined = request.routeOptions?.url ?? request.routerPath;
          const resCt = headerString(reply.getHeader('content-type'));
          let resBody: unknown = NOT_CAPTURED;
          if (request.dvCapture && isJsonMediaType(resCt) && !reply.getHeader('content-encoding')) {
            if (typeof payload === 'string' && payload.length <= client.maxBodyBytes) resBody = safeParse(payload);
            else if (payload instanceof Uint8Array && payload.length <= client.maxBodyBytes) resBody = safeParse(Buffer.from(payload).toString('utf8'));
          }
          const reqCt = headerString(request.headers?.['content-type']);
          const reqBody =
            request.dvCapture && client.captureRequestBodies && isJsonMediaType(reqCt) && request.body && typeof request.body === 'object' ? request.body : NOT_CAPTURED;
          client.record({
            client: client.identify(request),
            method: request.method,
            route: template ? frameworkRouteToOpenApi(template) : undefined,
            path: request.url,
            status: reply.statusCode,
            reqContentType: reqCt,
            resContentType: resCt,
            reqBody,
            resBody,
            query: queryKeysFromUrl(request.url),
          });
        }
      } catch (e) {
        client.reportError(e);
      }
      hookDone(null, payload);
    });
    done();
  };
  // Same effect as wrapping with fastify-plugin: hooks apply outside this plugin's scope.
  plugin[Symbol.for('skip-override')] = true;
  plugin[Symbol.for('fastify.display-name')] = 'dv-drift';
  return plugin;
}

/** Hono middleware (Node, Bun, Cloudflare Workers): app.use('*', dv.hono()). */
export function honoMiddleware(client: DriftClient) {
  return async function dvHono(c: any, next: () => Promise<void>): Promise<void> {
    if (!client.enabled) return next();
    const url = new URL(c.req.url);
    let capture = false;
    try {
      capture = client.shouldCaptureBody(c.req.method, url.pathname);
    } catch (e) {
      client.reportError(e);
    }
    const reqCt: string = c.req.header('content-type') ?? '';
    let reqText: Promise<string> | null = null;
    if (capture && client.captureRequestBodies && isJsonMediaType(reqCt) && c.req.raw.body) {
      try {
        reqText = c.req.raw.clone().text();
      } catch {
        reqText = null;
      }
    }
    await next();
    try {
      const res: Response = c.res;
      const resCt = res.headers.get('content-type') ?? '';
      const matched: Array<{ path: string; method: string }> = Array.isArray(c.req.matchedRoutes) ? c.req.matchedRoutes : [];
      const endpoint = [...matched].reverse().find((r) => r.method !== 'ALL') ?? [...matched].reverse().find((r) => r.path !== '*' && r.path !== '/*');
      const route = endpoint && endpoint.path !== '*' && endpoint.path !== '/*' ? frameworkRouteToOpenApi(endpoint.path) : undefined;
      const caller = client.identify(c);
      const declared = Number(res.headers.get('content-length') ?? '0');
      const resClone =
        capture && isJsonMediaType(resCt) && !res.headers.get('content-encoding') && res.body && (!declared || declared <= client.maxBodyBytes) ? res.clone() : null;
      const work = (async () => {
        let resBody: unknown = NOT_CAPTURED;
        let reqBody: unknown = NOT_CAPTURED;
        if (resClone) {
          const text = await resClone.text();
          if (text.length <= client.maxBodyBytes) resBody = safeParse(text);
        }
        if (reqText) {
          const text = await reqText.catch(() => '');
          if (text && text.length <= client.maxBodyBytes) reqBody = safeParse(text);
        }
        client.record({
          client: caller,
          method: c.req.method,
          route,
          path: url.pathname,
          status: res.status,
          reqContentType: reqCt,
          resContentType: resCt,
          reqBody,
          resBody,
          query: [...new Set(url.searchParams.keys())],
        });
        await client.flushIfDue();
      })().catch((e) => client.reportError(e));
      let waitUntil: ((p: Promise<unknown>) => void) | null = null;
      try {
        const ec = c.executionCtx;
        if (ec && typeof ec.waitUntil === 'function') waitUntil = ec.waitUntil.bind(ec);
      } catch {
        /* no ExecutionContext outside Workers */
      }
      if (waitUntil) waitUntil(work);
    } catch (e) {
      client.reportError(e);
    }
  };
}

type FetchHandler<E, C> = (req: Request, env: E, ctx: C) => Response | Promise<Response>;

/**
 * Any fetch-style handler without a framework, e.g. a plain Cloudflare Worker:
 *
 *   export default {
 *     fetch: wrapFetch(handler, (env) => ({ apiKey: env.SPECWATCHER_INGEST_KEY, ignore: [/^(?!\/api\/)/] })),
 *   };
 *
 * `options` may be a function of the Worker's env; the client is created on the first request and reused.
 * Raw paths are recorded (no route templates); SpecWatcher matches them to your spec's paths.
 */
export function wrapFetch<E = unknown, C = unknown>(
  handler: FetchHandler<E, C>,
  options?: DriftOptions | DriftClient | ((env: E) => DriftOptions),
): FetchHandler<E, C> {
  let client: DriftClient | null = options instanceof DriftClient ? options : null;
  return async function dvFetch(req: Request, env: E, ctx: C): Promise<Response> {
    if (!client) {
      try {
        const opts = typeof options === 'function' ? options(env) : ((options as DriftOptions | undefined) ?? {});
        client = new DriftClient({ autoFlush: 'manual', ...opts });
      } catch {
        client = new DriftClient({ enabled: false });
      }
    }
    const dv = client;
    if (!dv.enabled) return handler(req, env, ctx);
    let url: URL;
    let capture = false;
    let reqText: Promise<string> | null = null;
    const reqCt = req.headers.get('content-type') ?? '';
    try {
      url = new URL(req.url);
      capture = dv.shouldCaptureBody(req.method, url.pathname);
      if (capture && dv.captureRequestBodies && isJsonMediaType(reqCt) && req.body) reqText = req.clone().text();
    } catch (e) {
      dv.reportError(e);
      return handler(req, env, ctx);
    }
    const res = await handler(req, env, ctx);
    const caller = dv.identify(req);
    try {
      const resCt = res.headers.get('content-type') ?? '';
      const declared = Number(res.headers.get('content-length') ?? '0');
      const resClone =
        capture && isJsonMediaType(resCt) && !res.headers.get('content-encoding') && res.body && (!declared || declared <= dv.maxBodyBytes) ? res.clone() : null;
      const work = (async () => {
        let resBody: unknown = NOT_CAPTURED;
        let reqBody: unknown = NOT_CAPTURED;
        if (resClone) {
          const text = await resClone.text();
          if (text.length <= dv.maxBodyBytes) resBody = safeParse(text);
        }
        if (reqText) {
          const text = await reqText.catch(() => '');
          if (text && text.length <= dv.maxBodyBytes) reqBody = safeParse(text);
        }
        dv.record({
          client: caller,
          method: req.method,
          path: url.pathname,
          status: res.status,
          reqContentType: reqCt,
          resContentType: resCt,
          reqBody,
          resBody,
          query: [...new Set(url.searchParams.keys())],
        });
        await dv.flushIfDue();
      })().catch((e) => dv.reportError(e));
      const waitUntil = (ctx as { waitUntil?: (p: Promise<unknown>) => void } | undefined)?.waitUntil;
      if (typeof waitUntil === 'function') waitUntil.call(ctx, work);
    } catch (e) {
      dv.reportError(e);
    }
    return res;
  };
}
