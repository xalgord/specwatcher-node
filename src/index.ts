import { DriftClient, type DriftOptions } from './client';
import { expressMiddleware, fastifyPlugin, honoMiddleware, wrapFetch } from './frameworks';

export { DriftClient, createClient, NOT_CAPTURED, SDK_VERSION, safeParse, type DriftOptions, type RecordInput } from './client';
export { expressMiddleware, fastifyPlugin, honoMiddleware, wrapFetch } from './frameworks';

/**
 * Convenience wrapper:
 *   const dv = drift({ apiKey, endpoint });
 *   app.use(dv.express());          // Express
 *   fastify.register(dv.fastify()); // Fastify
 *   app.use('*', dv.hono());        // Hono
 *   export default { fetch: dv.fetch(handler) } // plain fetch handler (Cloudflare Workers)
 * For a Worker that reads its key from env, use wrapFetch(handler, (env) => ({ apiKey: env.SPECWATCHER_INGEST_KEY })).
 */
export function drift(options?: DriftOptions) {
  const client = new DriftClient(options);
  return {
    client,
    express: () => expressMiddleware(client),
    fastify: () => fastifyPlugin(client),
    hono: () => honoMiddleware(client),
    fetch: <E, C>(handler: (req: Request, env: E, ctx: C) => Response | Promise<Response>) => wrapFetch(handler, client),
    flush: () => client.flush(),
    shutdown: () => client.shutdown(),
  };
}
