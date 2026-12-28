import { GmicFilter, LayerItem, ParamSchema } from './types';

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array {
  let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    writer.write(bytes as unknown as BufferSource);
    writer.close();
    const buf = await new Response(cs.readable).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(bytes as unknown as BufferSource);
    writer.close();
    const buf = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

function valuesEqual(p: ParamSchema, a: any, b: any): boolean {
  if (p.type === 'int' || p.type === 'float' || p.type === 'choice') {
    return Number(a) === Number(b);
  }
  if (p.type === 'bool') {
    return Boolean(a) === Boolean(b);
  }
  if (p.type === 'rgb' || p.type === 'rgba') {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    return a.length === b.length && a.every((v, i) => Number(v) === Number(b[i]));
  }
  if (p.type === 'point') {
    return (
      a &&
      b &&
      Number(a.x) === Number(b.x) &&
      Number(a.y) === Number(b.y) &&
      Boolean(a.enabled) === Boolean(b.enabled)
    );
  }
  return a === b;
}

export async function encodeFilterParams(
  filter: GmicFilter,
  values: Record<number, any>
): Promise<string | null> {
  const diffs: [number, any][] = [];
  for (const w of filter.widgets) {
    if (w.kind !== 'param') continue;
    if (w.type === 'button' || w.type === 'folder' || w.type === 'file' || w.type === 'file_in' || w.type === 'file_out') continue;
    const val = values[w.index] ?? w.default;
    if (!valuesEqual(w, val, w.default)) {
      if (w.type === 'point') {
        diffs.push([w.index, [val.x, val.y, val.enabled ? 1 : 0]]);
      } else {
        diffs.push([w.index, val]);
      }
    }
  }

  if (diffs.length === 0) return null;

  const jsonStr = JSON.stringify(diffs);
  const rawBytes = new TextEncoder().encode(jsonStr);
  const rawEncoded = 'r' + toBase64Url(rawBytes);

  if (rawBytes.length > 36) {
    const compressed = await deflateRaw(rawBytes);
    if (compressed) {
      const compEncoded = 'z' + toBase64Url(compressed);
      if (compEncoded.length < rawEncoded.length) {
        return compEncoded;
      }
    }
  }
  return rawEncoded;
}

export async function decodeFilterParams(
  filter: GmicFilter,
  encoded: string | null
): Promise<Record<number, any>> {
  const defaults: Record<number, any> = {};
  const schemasByIdx = new Map<number, ParamSchema>();
  for (const w of filter.widgets) {
    if (w.kind === 'param') {
      defaults[w.index] = w.default;
      schemasByIdx.set(w.index, w);
    }
  }

  if (!encoded || encoded.length < 2) return defaults;

  try {
    const mode = encoded[0];
    const payload = fromBase64Url(encoded.slice(1));
    let jsonBytes: Uint8Array | null = null;

    if (mode === 'r') {
      jsonBytes = payload;
    } else if (mode === 'z') {
      jsonBytes = await inflateRaw(payload);
    }
    if (!jsonBytes) return defaults;

    const parsed = JSON.parse(new TextDecoder().decode(jsonBytes));
    if (!Array.isArray(parsed)) return defaults;

    for (const entry of parsed) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [idx, rawVal] = entry;
      const schema = schemasByIdx.get(Number(idx));
      if (!schema) continue;

      if (schema.type === 'int' || schema.type === 'choice') {
        const n = Math.round(Number(rawVal));
        if (Number.isFinite(n)) defaults[schema.index] = n;
      } else if (schema.type === 'float') {
        const n = Number(rawVal);
        if (Number.isFinite(n)) defaults[schema.index] = n;
      } else if (schema.type === 'bool') {
        defaults[schema.index] = Boolean(rawVal);
      } else if (schema.type === 'rgb' && Array.isArray(rawVal) && rawVal.length >= 3) {
        defaults[schema.index] = rawVal.slice(0, 3).map((c) => Math.max(0, Math.min(255, Math.round(Number(c) || 0))));
      } else if (schema.type === 'rgba' && Array.isArray(rawVal) && rawVal.length >= 4) {
        defaults[schema.index] = rawVal.slice(0, 4).map((c) => Math.max(0, Math.min(255, Math.round(Number(c) || 0))));
      } else if (schema.type === 'point') {
        if (Array.isArray(rawVal) && rawVal.length >= 2) {
          const x = Number(rawVal[0]);
          const y = Number(rawVal[1]);
          const enabled = schema.removable
            ? (rawVal.length >= 3 ? Boolean(rawVal[2]) : true)
            : true;
          if (Number.isFinite(x) && Number.isFinite(y)) {
            defaults[schema.index] = { x, y, enabled };
          }
        } else if (rawVal && typeof rawVal === 'object') {
          const x = Number(rawVal.x);
          const y = Number(rawVal.y);
          const enabled = schema.removable ? rawVal.enabled !== false : true;
          if (Number.isFinite(x) && Number.isFinite(y)) {
            defaults[schema.index] = { x, y, enabled };
          }
        }
      } else if (schema.type === 'text' || schema.type === 'value') {
        defaults[schema.index] = String(rawVal);
      }
    }
  } catch {
    return defaults;
  }

  return defaults;
}

export async function buildFilterQuery(
  filter: GmicFilter,
  values: Record<number, any>
): Promise<string> {
  const params = new URLSearchParams();
  params.set('filter', filter.slug);
  const encoded = await encodeFilterParams(filter, values);
  if (encoded) {
    params.set('p', encoded);
  }
  return `?${params.toString()}`;
}

const EXTRA_LATIN_MAP: Record<string, string> = {
  æ: 'ae', Æ: 'AE',
  œ: 'oe', Œ: 'OE',
  ø: 'o',  Ø: 'O',
  ł: 'l',  Ł: 'L',
  đ: 'd',  Đ: 'D',
  ð: 'd',  Ð: 'D',
  þ: 'th', Þ: 'TH',
  ß: 'ss',
};

function toAscii(value: string): string {
  return value
    .replace(/[æÆœŒøØłŁđĐðÐþÞß]/g, (ch) => EXTRA_LATIN_MAP[ch] ?? ch)
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '');
}

export function slugifyCategory(value: string): string {
  return toAscii(value)
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

export function legacySlugify(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

export function encodeSampleId(sampleId: string): string {
  return sampleId.replace(/^default_image_/, '').replace(/\.png$/i, '');
}

export function encodeSampleParam(layers: Pick<LayerItem, 'sampleId'>[]): string | null {
  if (layers.length === 0) return null;
  if (!layers.every((l) => Boolean(l.sampleId))) return null;
  return layers.map((l) => encodeSampleId(l.sampleId!)).join(',');
}

export function parseFilterQuery(query: string): {
  filterSlug: string;
  encodedParams: string | null;
  categorySlug: string;
  sampleTokens: string[];
} {
  const clean = query.startsWith('?') ? query.slice(1) : query;
  const params = new URLSearchParams(clean);
  const rawSample = (params.get('sample') || '').trim();
  const sampleTokens = rawSample
    ? rawSample.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  return {
    filterSlug: (params.get('filter') || '').trim(),
    encodedParams: params.get('p'),
    categorySlug: (params.get('category') || params.get('cat') || '').trim(),
    sampleTokens,
  };
}
