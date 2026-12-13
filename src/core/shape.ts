/**
 * Shapes: a value-free description of a JSON document.
 *
 * A shape keeps field names, JSON types, nullability, array item shapes and
 * string format hints. It never keeps values, except for fields the caller
 * explicitly allows through `keep` (used for enum / discriminator fields).
 */

export type StrFormat = 'uuid' | 'date-time' | 'date' | 'email' | 'uri' | 'ipv4';

export type Shape =
  | { t: 'null' }
  | { t: 'bool' }
  | { t: 'int' }
  | { t: 'num' }
  | { t: 'str'; f?: StrFormat; v?: string }
  | { t: 'arr'; i: Shape[] }
  | { t: 'obj'; p: Record<string, Shape> }
  | { t: 'trunc' };

export interface ShapeOptions {
  /** Maximum nesting depth before the shape is cut with { t: 'trunc' }. */
  maxDepth?: number;
  /** Maximum keys kept per object; extra keys are dropped. */
  maxProps?: number;
  /** How many array items are inspected. */
  maxItemsScanned?: number;
  /** Maximum distinct item shapes kept per array. */
  maxItemShapes?: number;
  /** Return true for JSON paths whose string values may be kept (enum/discriminator fields). */
  keep?: (path: string) => boolean;
}

const DEFAULTS: Required<Omit<ShapeOptions, 'keep'>> = {
  maxDepth: 16,
  maxProps: 256,
  maxItemsScanned: 50,
  maxItemShapes: 8,
};

const MAX_KEPT_VALUE_LENGTH = 64;
const MAX_FORMAT_CHECK_LENGTH = 2048;

const FORMAT_PATTERNS: Array<[StrFormat, RegExp]> = [
  ['uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i],
  ['date-time', /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})$/],
  ['date', /^\d{4}-\d{2}-\d{2}$/],
  ['email', /^[^\s@]+@[^\s@]+\.[^\s@]+$/],
  ['uri', /^[a-z][a-z0-9+.-]*:\/\/\S+$/i],
  ['ipv4', /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/],
];

export function detectFormat(s: string): StrFormat | undefined {
  if (s.length === 0 || s.length > MAX_FORMAT_CHECK_LENGTH) return undefined;
  for (const [name, re] of FORMAT_PATTERNS) {
    if (re.test(s)) return name;
  }
  return undefined;
}

/** Build the shape of a parsed JSON value. */
export function extractShape(value: unknown, options: ShapeOptions = {}): Shape {
  const opts = { ...DEFAULTS, ...options };
  return walk(value, '$', 0, opts);
}

function walk(value: unknown, path: string, depth: number, opts: Required<Omit<ShapeOptions, 'keep'>> & ShapeOptions): Shape {
  if (depth > opts.maxDepth) return { t: 'trunc' };
  if (value === null || value === undefined) return { t: 'null' };
  switch (typeof value) {
    case 'boolean':
      return { t: 'bool' };
    case 'number':
      return Number.isInteger(value) ? { t: 'int' } : { t: 'num' };
    case 'bigint':
      return { t: 'int' };
    case 'string': {
      const shape: { t: 'str'; f?: StrFormat; v?: string } = { t: 'str' };
      const f = detectFormat(value);
      if (f) shape.f = f;
      if (opts.keep && value.length <= MAX_KEPT_VALUE_LENGTH && opts.keep(path)) shape.v = value;
      return shape;
    }
    case 'object': {
      if (Array.isArray(value)) {
        const seen = new Map<string, Shape>();
        const n = Math.min(value.length, opts.maxItemsScanned);
        for (let i = 0; i < n && seen.size < opts.maxItemShapes; i++) {
          const s = walk(value[i], path + '[]', depth + 1, opts);
          const key = canonical(s);
          if (!seen.has(key)) seen.set(key, s);
        }
        const items = [...seen.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map((e) => e[1]);
        return { t: 'arr', i: items };
      }
      const p: Record<string, Shape> = {};
      let count = 0;
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        if (count >= opts.maxProps) break;
        p[key] = walk((value as Record<string, unknown>)[key], childPath(path, key), depth + 1, opts);
        count++;
      }
      return { t: 'obj', p };
    }
    default:
      return { t: 'null' };
  }
}

export function childPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

/** Deterministic JSON encoding with sorted keys, used for hashing and dedup. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
}

/** Fast non-cryptographic 64-bit hash (two mixed 32-bit lanes), returned as 16 hex chars. */
export function hash64(str: string): string {
  let h1 = 0xdeadbeef ^ 0;
  let h2 = 0x41c6ce57 ^ 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

export function shapeHash(shape: Shape): string {
  return hash64(canonical(shape));
}

/** Light structural check for shapes received over the network. */
export function isShape(x: unknown, depth = 0): x is Shape {
  if (depth > 64 || !x || typeof x !== 'object' || Array.isArray(x)) return false;
  const s = x as Record<string, unknown>;
  switch (s.t) {
    case 'null':
    case 'bool':
    case 'int':
    case 'num':
    case 'trunc':
      return true;
    case 'str':
      return (s.f === undefined || typeof s.f === 'string') && (s.v === undefined || typeof s.v === 'string');
    case 'arr':
      return Array.isArray(s.i) && s.i.length <= 64 && s.i.every((i) => isShape(i, depth + 1));
    case 'obj':
      return !!s.p && typeof s.p === 'object' && !Array.isArray(s.p) && Object.values(s.p as object).every((v) => isShape(v, depth + 1));
    default:
      return false;
  }
}

/** Human-readable type name of a shape, for messages. */
export function shapeTypeName(shape: Shape): string {
  switch (shape.t) {
    case 'null':
      return 'null';
    case 'bool':
      return 'boolean';
    case 'int':
      return 'integer';
    case 'num':
      return 'number';
    case 'str':
      return shape.f ? `string (${shape.f})` : 'string';
    case 'arr':
      return 'array';
    case 'obj':
      return 'object';
    case 'trunc':
      return 'truncated';
  }
}
