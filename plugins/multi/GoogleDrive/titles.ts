// Chapter naming: a bare heading ("Chapter 45", "Chương 3", "Ep 1298:") followed by a
// short title line becomes "Chapter 45: Armory".

const BARE_HEADING =
  /^(?:chương|chapter|chap\.?|ch\.?|hồi|quyển|phần|part|tập|volume|vol\.?|ep(?:isode)?\.?)\s*[\dIVXLCDM]+[\s:.\-–—]*$/i;

export function isBareHeading(text: string): boolean {
  return BARE_HEADING.test(text.replace(/\s+/g, ' ').trim());
}

// A title is a short line that is not dialogue and does not end like a sentence.
function looksLikeTitle(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 90 || t.split(' ').length > 16) return false;
  if (BARE_HEADING.test(t) || /^[“"‘'「『([-]/.test(t)) return false;
  return !/[.,;:]$/.test(t.replace(/(\.\.\.|…)$/, ''));
}

export function withTitle(heading: string, next?: string): string {
  const h = heading.replace(/\s+/g, ' ').trim();
  if (!next || !isBareHeading(h)) return h;
  const n = next.replace(/\s+/g, ' ').trim();
  return looksLikeTitle(n) ? `${h.replace(/[\s:.\-–—]+$/, '')}: ${n}` : h;
}
