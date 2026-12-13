/**
 * Path helpers: turn raw request paths into low-cardinality, value-free templates,
 * and convert framework route syntax (":id") into OpenAPI syntax ("{id}").
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT = /^\d+$/;
const HEX = /^[0-9a-f]{16,}$/i;
const EMAIL = /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STATIC_SEGMENT = /^[A-Za-z_.~-]+$/;

/** Placeholder segment emitted by normalizePath. Matches any OpenAPI path parameter. */
export function isPlaceholder(segment: string): boolean {
  return /^\{[^{}/]+\}$/.test(segment);
}

function looksLikeToken(s: string): boolean {
  // Mixed letter+digit strings of 10+ characters with at least two digits are almost always IDs, keys or file names.
  return s.length >= 10 && (s.match(/\d/g)?.length ?? 0) >= 2 && /[a-z]/i.test(s) && /^[A-Za-z0-9_\-.]+$/.test(s);
}

/** Stripe-style prefixed IDs and keys: ord_9F3kLm2, cus_NffrFeUfNV2Hib, sk_live_51HxYz. */
const PREFIXED_ID = /^[a-z][a-z0-9]{0,11}_(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{5,}$/;

/** Replace ID-like segments with placeholders and strip the query string. */
export function normalizePath(raw: string): string {
  let path = raw;
  const q = path.indexOf('?');
  if (q >= 0) path = path.slice(0, q);
  const h = path.indexOf('#');
  if (h >= 0) path = path.slice(0, h);
  const segments = path.split('/').filter((s) => s.length > 0);
  const out = segments.map((seg) => {
    // Fast path for plain words ("orders", "user-settings"): every ID pattern below needs a digit, "@",
    // an escape, or 16+ hex letters, so short segments without any of them can be kept as they are.
    if (seg.length < 16 && STATIC_SEGMENT.test(seg)) return seg;
    let s = seg;
    try {
      s = decodeURIComponent(seg);
    } catch {
      /* keep raw */
    }
    if (INT.test(s)) return '{int}';
    if (UUID.test(s)) return '{uuid}';
    if (DATE.test(s)) return '{date}';
    if (HEX.test(s)) return '{hex}';
    if (EMAIL.test(s)) return '{email}';
    if (PREFIXED_ID.test(s)) return '{token}';
    if (looksLikeToken(s)) return '{token}';
    return seg;
  });
  return '/' + out.join('/');
}

/** "/users/:id" -> "/users/{id}", "/files/*" -> "/files/{*}". */
export function frameworkRouteToOpenApi(route: string): string {
  const cleaned = route.replace(/\(.*?\)/g, '').replace(/\/+/g, '/');
  const segments = cleaned.split('/').filter((s) => s.length > 0);
  const out = segments.map((seg) => {
    if (seg.startsWith(':')) return `{${seg.slice(1).replace(/[?*+]$/, '')}}`;
    if (seg === '*' || seg === '**') return '{*}';
    return seg;
  });
  const result = '/' + out.join('/');
  return result.length > 1 && result.endsWith('/') ? result.slice(0, -1) : result;
}

/** Join an already-matched base URL (actual path) with a framework route template. */
export function joinRoute(baseUrl: string, routePath: string): string {
  const base = baseUrl ? normalizePath(baseUrl) : '';
  const tail = frameworkRouteToOpenApi(routePath || '/');
  if (!base || base === '/') return tail;
  return tail === '/' ? base : base + tail;
}
