import { isUrlAbsolute } from '@libs/isAbsoluteUrl';

/** Convert an absolute or relative site URL into a normalized path + query string. */
export function urlToPath(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (!isUrlAbsolute(trimmed)) {
    return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  }
  const parsed = new URL(trimmed);
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** Resolve a potentially relative asset URL against the plugin site origin. */
export function resolveAssetUrl(
  rawUrl: string | undefined,
  site: string,
): string | undefined {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return undefined;
  try {
    const resolved = new URL(trimmed, site);
    if (resolved.protocol === 'http:') {
      resolved.protocol = 'https:';
    }
    return /^https?:$/.test(resolved.protocol) ? resolved.href : undefined;
  } catch {
    return undefined;
  }
}

/** Escape HTML special characters for safe embedding inside HTML elements/attributes. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeBase64Bytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToUtf8Text(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}

/** Parse a comma-separated or JSON array payload of protected chapter chunks. */
export function parseProtectedChunks(raw: string): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    // Fall back to treating raw string as a single encoded chunk.
  }
  return [raw];
}

function decodeXorChunk(encoded: string, key: string): string {
  const input = decodeBase64Bytes(encoded);
  if (!key) {
    return bytesToUtf8Text(input);
  }
  const output = new Uint8Array(input.length);
  for (let i = 0; i < input.length; i++) {
    output[i] = input[i] ^ key.charCodeAt(i % key.length);
  }
  return bytesToUtf8Text(output);
}

/** Decode `#chapter-c-protected` chunks according to `data-s` and `data-k`. */
export function decodeProtectedContent(
  mode: string,
  key: string,
  chunks: string[],
): string {
  if (!chunks.length) return '';

  const sorted = [...chunks].sort((a, b) => {
    const ai = Number.parseInt(a.substring(0, 4), 10);
    const bi = Number.parseInt(b.substring(0, 4), 10);
    if (Number.isNaN(ai) || Number.isNaN(bi)) return 0;
    return ai - bi;
  });

  let html = '';
  for (const chunk of sorted) {
    const payload = /^\d{4}/.test(chunk) ? chunk.substring(4) : chunk;
    if (mode === 'xor_shuffle') {
      html += decodeXorChunk(payload, key);
    } else if (mode === 'base64_reverse') {
      html += bytesToUtf8Text(
        decodeBase64Bytes(payload.split('').reverse().join('')),
      );
    } else {
      html += bytesToUtf8Text(decodeBase64Bytes(payload));
    }
  }

  return html.replace(
    /\[note(\d+)\]/gi,
    '<a id="anchor-note$1" href="#note$1">[note $1]</a>',
  );
}

/** Parse `DD/MM/YYYY` into an ISO date string. */
export function parseDmyToIso(value: string): string | undefined {
  const matched = value.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!matched) return undefined;

  const day = Number(matched[1]);
  const month = Number(matched[2]);
  const year = Number(matched[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined;
  }
  return date.toISOString();
}
