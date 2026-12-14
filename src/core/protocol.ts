import { hash64, type Shape } from './shape';

/** Wire protocol between SDKs / CLI and the hosted ingest API (version 1). */

export const PROTOCOL_VERSION = 1 as const;

export const LIMITS = {
  maxBatchBytes: 1_000_000,
  maxObservations: 1000,
  maxShapes: 500,
  maxShapeBytes: 64_000,
  maxRouteLength: 512,
  maxQueryKeys: 64,
  /** Distinct hashed client IDs per observation. */
  maxClientsPerObservation: 20,
} as const;

export interface Observation {
  method: string;
  /** Route template ("/users/{id}") when the framework knows it, else a normalized path. */
  route: string;
  route_source: 'framework' | 'normalized';
  status: number;
  req_ct?: string | null;
  res_ct?: string | null;
  /** Shape hashes; null/empty when the body was not captured. */
  req_shape?: string | null;
  res_shape?: string | null;
  /** Sorted, distinct query parameter names (never values). */
  query?: string[];
  /**
   * Hashed IDs of the clients that made these requests (an API key id, tenant or OAuth client, as the app chose),
   * each hash64(ingestKey + "\u0000" + id). Only present when the app tells the SDK who is calling.
   */
  clients?: string[];
  count: number;
  first_seen: string;
  last_seen: string;
}

export interface IngestBatch {
  v: typeof PROTOCOL_VERSION;
  sdk: string;
  env: string;
  sent_at: string;
  observations: Observation[];
  /** Shapes referenced by observations that the server may not have yet, keyed by hash. */
  shapes: Record<string, Shape>;
}

export interface IngestResponse {
  ok: boolean;
  /** Shape hashes the server stored or already had. */
  ack: string[];
  /** Shape hashes the server is missing and wants re-sent. */
  need: string[];
  checked: number;
  new_findings: number;
  error?: string;
}

/** Media type without parameters, lower-cased. */
export function baseMediaType(ct: string | null | undefined): string {
  if (!ct) return '';
  return ct.split(';')[0]!.trim().toLowerCase();
}

export function isJsonMediaType(ct: string | null | undefined): boolean {
  const mt = baseMediaType(ct);
  return mt === 'application/json' || mt.endsWith('+json') || mt === 'text/json';
}

/** Stable key used to aggregate observations. */
export function observationKey(o: Pick<Observation, 'method' | 'route' | 'status' | 'req_ct' | 'res_ct' | 'req_shape' | 'res_shape' | 'query'>): string {
  return [
    o.method,
    o.route,
    o.status,
    baseMediaType(o.req_ct),
    baseMediaType(o.res_ct),
    o.req_shape ?? '',
    o.res_shape ?? '',
    (o.query ?? []).join(','),
  ].join('|');
}

/** The hash an SDK sends for a client ID: keyed with the ingest key, so the server can't reverse it. */
export function clientHash(ingestKey: string, clientId: string): string {
  return hash64(`${ingestKey}\u0000${clientId}`);
}
