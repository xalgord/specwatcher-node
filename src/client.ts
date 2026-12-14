import {
  baseMediaType,
  clientHash,
  extractShape,
  frameworkRouteToOpenApi,
  LIMITS,
  normalizePath,
  observationKey,
  PROTOCOL_VERSION,
  shapeHash,
  type IngestBatch,
  type IngestResponse,
  type Observation,
  type Shape,
} from './core/index';

export const SDK_VERSION = '0.4.0';

/** Replaced at package build time with the hosted API URL. */
declare const __DV_DEFAULT_ENDPOINT__: string | undefined;
const DEFAULT_ENDPOINT = typeof __DV_DEFAULT_ENDPOINT__ === 'string' ? __DV_DEFAULT_ENDPOINT__ : '';

export interface DriftOptions {
  /** Ingest key ("dv_ingest_..."). Defaults to SPECWATCHER_INGEST_KEY (or DV_API_KEY). */
  apiKey?: string;
  /** API base URL. Defaults to the hosted service (override with SPECWATCHER_ENDPOINT). */
  endpoint?: string;
  /** Environment name, e.g. "production" or "staging". Defaults to DV_ENV, then NODE_ENV. */
  env?: string;
  /** Share of requests whose bodies are shaped after the warm-up. Default 0.1. */
  sampleRate?: number;
  /** Bodies always shaped for the first N requests per route. Default 20. */
  warmupPerRoute?: number;
  /**
   * After the warm-up, at most this many bodies per route are shaped each minute, however busy the route is.
   * Shapes repeat, so this keeps the cost flat on hot routes while new shapes still show up within about a minute. Default 60.
   */
  maxSamplesPerMinute?: number;
  /** Flush interval in Node. Default 60 s. */
  flushIntervalMs?: number;
  /** Bodies larger than this are skipped. Default 256 KB. */
  maxBodyBytes?: number;
  /** Turn the SDK off without removing it. Defaults to true when apiKey and endpoint are set. */
  enabled?: boolean;
  /** JSON paths whose string values may be kept (enum / discriminator fields), e.g. ["$.status"]. */
  keepValuesFor?: string[];
  /** Routes or paths to ignore, e.g. ["/health", /^\/internal\//]. */
  ignore?: Array<string | RegExp>;
  /** Shape JSON request bodies too. Default true. */
  captureRequestBodies?: boolean;
  /** 'interval' flushes on a timer (Node). 'manual' leaves flushing to you or flushIfDue(). */
  autoFlush?: 'interval' | 'manual';
  /** Called with SDK-internal errors. The SDK never throws into your app. */
  onError?: (error: unknown) => void;
  debug?: boolean;
  /** Custom fetch (tests, proxies). */
  fetch?: typeof fetch;
  /** Name sent with each batch instead of "node/<version>" (the SpecWatcher proxy uses this). */
  sdkName?: string;
  /**
   * Who is calling, so findings show how many of your API's clients are affected: return an API key id, tenant
   * or OAuth client id from the framework's request (Express req, Fastify request, Hono context, fetch Request).
   * Only a hash keyed with your ingest key is sent, never the id itself.
   */
  clientId?: (req: any) => string | number | null | undefined;
}

export interface RecordInput {
  method: string;
  /** Framework route template ("/users/:id" or "/users/{id}") when known. */
  route?: string;
  /** Raw request path, used when no route template is known. */
  path: string;
  status: number;
  reqContentType?: string | null;
  resContentType?: string | null;
  /** Parsed request body (object/array), if captured. */
  reqBody?: unknown;
  /** Parsed response body, if captured. */
  resBody?: unknown;
  /** Query parameter names (values are never needed). */
  query?: string[];
  /** The caller's id from options.clientId; hashed before it is stored or sent. */
  client?: string;
}

/** Sentinel meaning "body not captured". */
export const NOT_CAPTURED: unique symbol = Symbol('dv.not-captured');

const MAX_AGG_KEYS = 2000;
const MAX_SHAPE_CACHE = 2000;
const MAX_SAMPLE_KEYS = 5000;

function readEnv(name: string): string | undefined {
  try {
    return typeof process !== 'undefined' ? process.env?.[name] : undefined;
  } catch {
    return undefined;
  }
}

export class DriftClient {
  readonly enabled: boolean;
  readonly maxBodyBytes: number;
  readonly captureRequestBodies: boolean;
  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly env: string;
  private readonly sampleRate: number;
  private readonly warmup: number;
  private readonly flushIntervalMs: number;
  private readonly keep: Set<string>;
  private readonly ignore: Array<string | RegExp>;
  private readonly onError?: (e: unknown) => void;
  private readonly debug: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly sdkName: string;
  private readonly clientIdFn?: (req: any) => string | number | null | undefined;
  private clientHashes = new Map<string, string>();

  private agg = new Map<string, Observation>();
  private pendingShapes = new Map<string, Shape>();
  private shapeCache = new Map<string, Shape>();
  private acked = new Set<string>();
  private sampleCounts = new Map<string, number>();
  private readonly maxPerMinute: number;
  private windowStart = 0;
  private windowCounts = new Map<string, number>();
  private inflight: Promise<void> | null = null;
  private lastFlush = Date.now();
  private timer: ReturnType<typeof setInterval> | null = null;
  dropped = 0;

  constructor(options: DriftOptions = {}) {
    this.apiKey = options.apiKey ?? readEnv('SPECWATCHER_INGEST_KEY') ?? readEnv('DV_API_KEY') ?? '';
    this.endpoint = (options.endpoint ?? readEnv('SPECWATCHER_ENDPOINT') ?? readEnv('DV_ENDPOINT') ?? DEFAULT_ENDPOINT).replace(/\/+$/, '');
    this.env = options.env ?? readEnv('DV_ENV') ?? readEnv('NODE_ENV') ?? 'production';
    this.sampleRate = clamp(options.sampleRate ?? 0.1, 0, 1);
    this.warmup = Math.max(0, options.warmupPerRoute ?? 20);
    this.maxPerMinute = Math.max(0, options.maxSamplesPerMinute ?? 60);
    this.flushIntervalMs = Math.max(1000, options.flushIntervalMs ?? 60_000);
    this.maxBodyBytes = options.maxBodyBytes ?? 256 * 1024;
    this.captureRequestBodies = options.captureRequestBodies ?? true;
    this.keep = new Set(options.keepValuesFor ?? []);
    this.ignore = options.ignore ?? [];
    this.onError = options.onError;
    this.debug = options.debug ?? false;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.sdkName = options.sdkName ?? `node/${SDK_VERSION}`;
    this.clientIdFn = options.clientId;
    this.enabled = (options.enabled ?? true) && !!this.apiKey && !!this.endpoint;
    if (!this.enabled && options.enabled !== false) this.log('disabled: set apiKey (or SPECWATCHER_INGEST_KEY) and endpoint');

    // Timers don't outlive a request on Cloudflare Workers, even with nodejs_compat (which makes it look like Node),
    // so serverless runtimes flush from the request path (flushIfDue + waitUntil) instead.
    const isWorkers = typeof navigator !== 'undefined' && (navigator as { userAgent?: string }).userAgent === 'Cloudflare-Workers';
    const autoFlush = options.autoFlush ?? (!isWorkers && typeof process !== 'undefined' && process.versions?.node ? 'interval' : 'manual');
    // Serverless: the first batch of a fresh instance goes out on its first request; later ones once per interval.
    if (autoFlush === 'manual') this.lastFlush = 0;
    if (this.enabled && autoFlush === 'interval') {
      this.timer = setInterval(() => void this.flush(), this.flushIntervalMs);
      (this.timer as { unref?: () => void }).unref?.();
      try {
        process.once('beforeExit', () => void this.flush());
      } catch {
        /* not Node */
      }
    }
  }

  /** Decide whether to capture bodies for this request (before the route is known). */
  shouldCaptureBody(method: string, rawPath: string): boolean {
    if (!this.enabled) return false;
    const normalized = normalizePath(rawPath);
    if (this.ignore.length && this.isIgnored(normalized)) return false;
    const key = method.toUpperCase() + ' ' + normalized;
    const seen = this.sampleCounts.get(key) ?? 0;
    if (seen < this.warmup) {
      if (this.sampleCounts.size < MAX_SAMPLE_KEYS || this.sampleCounts.has(key)) this.sampleCounts.set(key, seen + 1);
      return true;
    }
    if (!(Math.random() < this.sampleRate)) return false;
    const now = Date.now();
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now;
      this.windowCounts.clear();
    }
    const used = this.windowCounts.get(key) ?? 0;
    if (used >= this.maxPerMinute) return false;
    if (this.windowCounts.size < MAX_SAMPLE_KEYS || this.windowCounts.has(key)) this.windowCounts.set(key, used + 1);
    return true;
  }

  /** The caller's id for this request, from options.clientId. Never throws. */
  identify(req: unknown): string | undefined {
    if (!this.clientIdFn || !this.enabled) return undefined;
    try {
      const v = this.clientIdFn(req);
      return v === null || v === undefined || v === '' ? undefined : String(v).slice(0, 256);
    } catch (e) {
      this.reportError(e);
      return undefined;
    }
  }

  private hashClient(id: string): string {
    let h = this.clientHashes.get(id);
    if (!h) {
      h = clientHash(this.apiKey, id);
      if (this.clientHashes.size >= 2000) this.clientHashes.clear();
      this.clientHashes.set(id, h);
    }
    return h;
  }

  /** Record one finished request. Never throws. */
  record(input: RecordInput): void {
    if (!this.enabled) return;
    try {
      const routeTemplate = input.route ? (input.route.includes(':') || input.route.includes('*') ? frameworkRouteToOpenApi(input.route) : input.route) : undefined;
      const route = routeTemplate ?? normalizePath(input.path);
      // Skip the ignore check entirely when there is nothing to ignore; it costs a path normalization.
      if (this.ignore.length && (this.isIgnored(route) || this.isIgnored(routeTemplate ? normalizePath(input.path) : route))) return;
      const reqHash = this.shapeOf(input.reqBody, '$');
      const resHash = this.shapeOf(input.resBody, '$');
      const query = input.query && input.query.length ? [...new Set(input.query)].sort().slice(0, LIMITS.maxQueryKeys) : undefined;
      const now = this.isoNow();
      const obs: Observation = {
        method: input.method.toUpperCase(),
        route: route.slice(0, LIMITS.maxRouteLength),
        route_source: routeTemplate ? 'framework' : 'normalized',
        status: input.status,
        req_ct: baseMediaType(input.reqContentType) || null,
        res_ct: baseMediaType(input.resContentType) || null,
        req_shape: reqHash,
        res_shape: resHash,
        query,
        count: 1,
        first_seen: now,
        last_seen: now,
      };
      const clientHashValue = input.client ? this.hashClient(input.client) : undefined;
      if (clientHashValue) obs.clients = [clientHashValue];
      const key = observationKey(obs);
      const existing = this.agg.get(key);
      if (existing) {
        existing.count++;
        existing.last_seen = now;
        if (clientHashValue) {
          const list = (existing.clients ??= []);
          if (list.length < LIMITS.maxClientsPerObservation && !list.includes(clientHashValue)) list.push(clientHashValue);
        }
      } else if (this.agg.size < MAX_AGG_KEYS) {
        this.agg.set(key, obs);
      } else {
        this.dropped++;
      }
    } catch (e) {
      this.reportError(e);
    }
  }

  private shapeOf(body: unknown, _root: string): string | null {
    if (body === undefined || body === NOT_CAPTURED) return null;
    const shape = extractShape(body, this.keep.size ? { keep: (p) => this.keep.has(p) } : {});
    const hash = shapeHash(shape);
    if (!this.acked.has(hash) && !this.pendingShapes.has(hash)) this.pendingShapes.set(hash, shape);
    if (!this.shapeCache.has(hash)) {
      if (this.shapeCache.size >= MAX_SHAPE_CACHE) this.shapeCache.delete(this.shapeCache.keys().next().value as string);
      this.shapeCache.set(hash, shape);
    }
    return hash;
  }

  private nowMs = 0;
  private nowIso = '';
  /** An ISO timestamp, re-formatted at most once a second: first_seen and last_seen only need second precision. */
  private isoNow(): string {
    const ms = Date.now();
    if (ms - this.nowMs >= 1000) {
      this.nowMs = ms;
      this.nowIso = new Date(ms).toISOString();
    }
    return this.nowIso;
  }

  private isIgnored(route: string): boolean {
    return this.ignore.some((p) => (typeof p === 'string' ? route === p : p.test(route)));
  }

  /** Flush when the interval has elapsed. Useful in serverless runtimes with waitUntil. */
  flushIfDue(): Promise<void> {
    if (Date.now() - this.lastFlush < this.flushIntervalMs) return Promise.resolve();
    return this.flush();
  }

  /** Send aggregated observations and new shapes. Safe to call concurrently. */
  flush(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    if (this.inflight) return this.inflight;
    if (this.agg.size === 0) {
      this.lastFlush = Date.now();
      return Promise.resolve();
    }
    this.inflight = this.doFlush().finally(() => {
      this.inflight = null;
      this.lastFlush = Date.now();
    });
    return this.inflight;
  }

  private async doFlush(): Promise<void> {
    const entries = [...this.agg.entries()].slice(0, LIMITS.maxObservations);
    for (const [k] of entries) this.agg.delete(k);
    const observations = entries.map(([, o]) => o);
    const shapes: Record<string, Shape> = {};
    let shapeCount = 0;
    for (const o of observations) {
      for (const h of [o.req_shape, o.res_shape]) {
        if (!h || shapes[h] || shapeCount >= LIMITS.maxShapes) continue;
        const s = this.pendingShapes.get(h);
        if (s) {
          shapes[h] = s;
          shapeCount++;
        }
      }
    }
    const batch: IngestBatch = { v: PROTOCOL_VERSION, sdk: this.sdkName, env: this.env, sent_at: new Date().toISOString(), observations, shapes };
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.endpoint}/v1/ingest`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
          body: JSON.stringify(batch),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
      if (!res.ok) throw new Error(`ingest responded ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const body = (await res.json()) as IngestResponse;
      for (const h of body.ack ?? []) {
        this.acked.add(h);
        this.pendingShapes.delete(h);
      }
      for (const h of body.need ?? []) {
        this.acked.delete(h);
        const s = this.shapeCache.get(h);
        if (s) this.pendingShapes.set(h, s);
      }
      this.log(`flushed ${observations.length} observations, ${shapeCount} shapes; checked=${body.checked} new_findings=${body.new_findings}`);
    } catch (e) {
      // Put observations back so the next flush retries them.
      for (const [k, o] of entries) {
        const cur = this.agg.get(k);
        if (cur) {
          cur.count += o.count;
          if (o.first_seen < cur.first_seen) cur.first_seen = o.first_seen;
          for (const c of o.clients ?? []) {
            const list = (cur.clients ??= []);
            if (list.length < LIMITS.maxClientsPerObservation && !list.includes(c)) list.push(c);
          }
        } else if (this.agg.size < MAX_AGG_KEYS) this.agg.set(k, o);
        else this.dropped += o.count;
      }
      this.reportError(e);
    }
  }

  /** Flush and stop the timer (call on graceful shutdown). */
  async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }

  reportError(e: unknown): void {
    this.log(`error: ${(e as Error)?.message ?? String(e)}`);
    try {
      this.onError?.(e);
    } catch {
      /* ignore */
    }
  }

  private log(msg: string): void {
    if (this.debug) console.log(`[dv] ${msg}`);
  }
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : lo));
}

/** Parse JSON text, returning NOT_CAPTURED on failure. */
export function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return NOT_CAPTURED;
  }
}

export function createClient(options?: DriftOptions): DriftClient {
  return new DriftClient(options);
}
