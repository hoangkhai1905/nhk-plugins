import { CheerioAPI, load as parseHTML } from 'cheerio';

import { inflateRaw } from './inflate';
import { isBareHeading, withTitle } from './titles';

export type EpubChapter = {
  href: string;
  title: string;
};

export type ParsedEpub = {
  title: string;
  author?: string;
  summary?: string;
  chapters: EpubChapter[];
  getChapterHtml: (href: string) => string;
};

export type ZipEntry = {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  directDataStart?: number;
};

const utf8Decoder = new TextDecoder('utf-8');

function readUint16LE(buf: Uint8Array, pos: number): number {
  return buf[pos] | (buf[pos + 1] << 8);
}

function readUint32LE(buf: Uint8Array, pos: number): number {
  return (
    (buf[pos] |
      (buf[pos + 1] << 8) |
      (buf[pos + 2] << 16) |
      (buf[pos + 3] << 24)) >>>
    0
  );
}

function encodeBase64(bytes: Uint8Array): string {
  const chars =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += chars[(triple >> 18) & 63];
    out += chars[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? chars[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? chars[triple & 63] : '=';
  }
  return out;
}

function scanLocalFileHeaders(zip: Uint8Array): Map<string, ZipEntry> {
  const entries = new Map<string, ZipEntry>();
  let pos = 0;
  while (pos + 30 <= zip.length) {
    if (
      zip[pos] === 0x50 &&
      zip[pos + 1] === 0x4b &&
      zip[pos + 2] === 0x03 &&
      zip[pos + 3] === 0x04
    ) {
      const flags = readUint16LE(zip, pos + 6);
      const method = readUint16LE(zip, pos + 8);
      const compressedSize = readUint32LE(zip, pos + 18);
      const uncompressedSize = readUint32LE(zip, pos + 22);
      const nameLen = readUint16LE(zip, pos + 26);
      const extraLen = readUint16LE(zip, pos + 28);
      const dataStart = pos + 30 + nameLen + extraLen;
      const name = utf8Decoder.decode(zip.subarray(pos + 30, pos + 30 + nameLen));
      const normalized = normalizeZipPath(name);
      if (normalized && compressedSize > 0 && dataStart + compressedSize <= zip.length) {
        entries.set(normalized, {
          name: normalized,
          method,
          compressedSize,
          uncompressedSize,
          localHeaderOffset: pos,
          directDataStart: dataStart,
        });
      }
      if ((flags & 0x08) === 0 && compressedSize >= 0 && dataStart + compressedSize > pos) {
        pos = dataStart + compressedSize;
        continue;
      }
    }
    pos++;
  }
  return entries;
}

export function parseZipEntries(zip: Uint8Array): Map<string, ZipEntry> {
  if (zip.length < 22 || zip[0] !== 0x50 || zip[1] !== 0x4b) {
    throw new Error(
      `Tệp ZIP/EPUB không hợp lệ (bytes=${zip.length}, head=${zip[0] ?? 0},${zip[1] ?? 0}).`,
    );
  }

  // Locate End of Central Directory (PK\x05\x06) validated against cdOffset
  const minOffset = Math.max(0, zip.length - 65557);
  let eocdOffset = -1;
  for (let i = zip.length - 22; i >= minOffset; i--) {
    if (
      zip[i] === 0x50 &&
      zip[i + 1] === 0x4b &&
      zip[i + 2] === 0x05 &&
      zip[i + 3] === 0x06
    ) {
      const candCd = readUint32LE(zip, i + 16);
      if (
        candCd + 4 <= zip.length &&
        zip[candCd] === 0x50 &&
        zip[candCd + 1] === 0x4b &&
        zip[candCd + 2] === 0x01 &&
        zip[candCd + 3] === 0x02
      ) {
        eocdOffset = i;
        break;
      }
      if (eocdOffset < 0) eocdOffset = i;
    }
  }

  const entries = new Map<string, ZipEntry>();
  if (eocdOffset >= 0) {
    const totalEntries = readUint16LE(zip, eocdOffset + 10);
    const cdOffset = readUint32LE(zip, eocdOffset + 16);
    let pos = cdOffset;
    for (let i = 0; i < totalEntries && pos + 46 <= zip.length; i++) {
      if (
        zip[pos] !== 0x50 ||
        zip[pos + 1] !== 0x4b ||
        zip[pos + 2] !== 0x01 ||
        zip[pos + 3] !== 0x02
      ) {
        break;
      }
      const method = readUint16LE(zip, pos + 10);
      const compressedSize = readUint32LE(zip, pos + 20);
      const uncompressedSize = readUint32LE(zip, pos + 24);
      const nameLen = readUint16LE(zip, pos + 28);
      const extraLen = readUint16LE(zip, pos + 30);
      const commentLen = readUint16LE(zip, pos + 32);
      const localHeaderOffset = readUint32LE(zip, pos + 42);

      const name = utf8Decoder.decode(
        zip.subarray(pos + 46, pos + 46 + nameLen),
      );
      const normalized = normalizeZipPath(name);
      entries.set(normalized, {
        name: normalized,
        method,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
      pos += 46 + nameLen + extraLen + commentLen;
    }
  }

  if (entries.size > 0) return entries;
  return scanLocalFileHeaders(zip);
}

export function readZipEntryBytes(zip: Uint8Array, entry: ZipEntry): Uint8Array {
  let dataStart = entry.directDataStart;
  if (dataStart === undefined) {
    const lh = entry.localHeaderOffset;
    if (
      lh + 30 > zip.length ||
      zip[lh] !== 0x50 ||
      zip[lh + 1] !== 0x4b ||
      zip[lh + 2] !== 0x03 ||
      zip[lh + 3] !== 0x04
    ) {
      throw new Error(`Tệp EPUB bị hỏng ở mục "${entry.name}".`);
    }
    const nameLen = readUint16LE(zip, lh + 26);
    const extraLen = readUint16LE(zip, lh + 28);
    dataStart = lh + 30 + nameLen + extraLen;
  }
  const slice = zip.subarray(dataStart, dataStart + entry.compressedSize);

  if (entry.method === 0) return slice;
  if (entry.method === 8) {
    return inflateRaw(slice, Math.max(entry.uncompressedSize, slice.length * 3));
  }
  throw new Error(`EPUB dùng phương thức nén chưa hỗ trợ (method ${entry.method}).`);
}

export function normalizeZipPath(rawPath: string): string {
  const clean = rawPath.split('#')[0].split('?')[0].replace(/\\/g, '/');
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // keep raw if malformed percent encoding
  }
  const parts: string[] = [];
  for (const seg of decoded.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function resolveRelativePath(baseFile: string, relHref: string): string {
  const idx = baseFile.lastIndexOf('/');
  const dir = idx >= 0 ? baseFile.slice(0, idx + 1) : '';
  return normalizeZipPath(`${dir}${relHref}`);
}

function inferImageMime(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return 'image/jpeg';
}

export function parseEpubArchive(
  zipBytes: Uint8Array,
  fallbackTitle: string,
): ParsedEpub {
  const entries = parseZipEntries(zipBytes);
  const lowerLookup = new Map<string, string>();
  for (const key of entries.keys()) {
    lowerLookup.set(key.toLowerCase(), key);
  }

  const resolveKey = (path: string): string | null => {
    const norm = normalizeZipPath(path);
    if (entries.has(norm)) return norm;
    return lowerLookup.get(norm.toLowerCase()) || null;
  };

  const readText = (path: string): string | null => {
    const key = resolveKey(path);
    if (!key) return null;
    const entry = entries.get(key);
    if (!entry) return null;
    return utf8Decoder.decode(readZipEntryBytes(zipBytes, entry));
  };

  // Locate OPF path from META-INF/container.xml
  let opfPath = '';
  const containerXml = readText('META-INF/container.xml');
  if (containerXml) {
    const $c = parseHTML(containerXml, { xmlMode: true });
    const rawOpf =
      $c('rootfile').first().attr('full-path') ||
      (containerXml.match(/full-path=["']([^"']+)["']/i) || [])[1] ||
      '';
    opfPath = resolveKey(rawOpf) || normalizeZipPath(rawOpf);
  }
  if (!opfPath || !entries.has(opfPath)) {
    for (const name of entries.keys()) {
      if (name.toLowerCase().endsWith('.opf')) {
        opfPath = name;
        break;
      }
    }
  }
  if (!opfPath || !entries.has(opfPath)) {
    const sample = [...entries.keys()].slice(0, 5).join(', ');
    throw new Error(
      `Không tìm thấy tệp content.opf trong EPUB (bytes=${zipBytes.length}, entries=${entries.size}${sample ? `, files=[${sample}]` : ''}).`,
    );
  }

  const opfXml = readText(opfPath) || '';
  const $opf = parseHTML(opfXml, { xmlMode: true });

  const title =
    $opf('metadata > title, metadata > dc\\:title, dc\\:title, title')
      .first()
      .text()
      .replace(/\s+/g, ' ')
      .trim() || fallbackTitle;

  const author =
    $opf('metadata > creator, metadata > dc\\:creator, dc\\:creator')
      .first()
      .text()
      .replace(/\s+/g, ' ')
      .trim() || undefined;

  const rawDesc = $opf(
    'metadata > description, metadata > dc\\:description, dc\\:description',
  )
    .first()
    .text()
    .trim();
  const summary = rawDesc
    ? parseHTML(rawDesc).text().replace(/\s+/g, ' ').trim()
    : undefined;

  const manifestById = new Map<
    string,
    { href: string; mediaType: string; properties: string }
  >();
  let ncxHref = '';
  let navHref = '';

  $opf('manifest > item').each((_, el) => {
    const id = $opf(el).attr('id')?.trim();
    const rawHref = $opf(el).attr('href')?.trim();
    const mediaType = ($opf(el).attr('media-type') || '').toLowerCase();
    const properties = ($opf(el).attr('properties') || '').toLowerCase();
    if (!id || !rawHref) return;
    const rawResolved = resolveRelativePath(opfPath, rawHref);
    const href = resolveKey(rawResolved) || rawResolved;
    manifestById.set(id, { href, mediaType, properties });

    if (mediaType === 'application/x-dtbncx+xml') ncxHref = href;
    if (properties.split(/\s+/).includes('nav')) navHref = href;
  });

  const spineTocId = $opf('spine').attr('toc')?.trim();
  if (spineTocId && manifestById.has(spineTocId)) {
    ncxHref = manifestById.get(spineTocId)!.href;
  }

  const tocTitles = new Map<string, string>();
  if (ncxHref) {
    const ncxXml = readText(ncxHref);
    if (ncxXml) {
      const $ncx = parseHTML(ncxXml, { xmlMode: true });
      $ncx('navPoint').each((_, np) => {
        const label = $ncx(np)
          .find('> navLabel > text')
          .first()
          .text()
          .replace(/\s+/g, ' ')
          .trim();
        const src = $ncx(np).find('> content').first().attr('src');
        if (!label || !src) return;
        const resolvedRaw = resolveRelativePath(ncxHref, src);
        const resolved = resolveKey(resolvedRaw) || resolvedRaw;
        if (!tocTitles.has(resolved)) tocTitles.set(resolved, label);
      });
    }
  }
  if (navHref) {
    const navHtml = readText(navHref);
    if (navHtml) {
      const $nav = parseHTML(navHtml);
      $nav('nav a[href]').each((_, a) => {
        const label = $nav(a).text().replace(/\s+/g, ' ').trim();
        const href = $nav(a).attr('href');
        if (!label || !href) return;
        const resolvedRaw = resolveRelativePath(navHref, href);
        const resolved = resolveKey(resolvedRaw) || resolvedRaw;
        if (!tocTitles.has(resolved)) tocTitles.set(resolved, label);
      });
    }
  }

  const spineRefs: { href: string; title: string }[] = [];
  $opf('spine > itemref').each((_, el) => {
    const idref = $opf(el).attr('idref')?.trim();
    if (!idref) return;
    const item = manifestById.get(idref);
    const actualHref = item ? resolveKey(item.href) : null;
    if (!item || !actualHref) return;
    if (
      item.mediaType &&
      !/(?:html|xhtml|xml)/i.test(item.mediaType)
    ) {
      return;
    }

    let chTitle = tocTitles.get(actualHref) || '';
    if (!chTitle || isBareHeading(chTitle)) {
      // Untitled or bare ("Chapter 45") entries: read the section and add the title line
      // that follows the heading ("Chapter 45: Armory").
      const html = readText(actualHref) || '';
      const $ch: CheerioAPI = parseHTML(html);
      const blocks = $ch('body h1, body h2, body h3, body h4, body h5, body h6, body p')
        .map((_, el) => $ch(el).text().replace(/\s+/g, ' ').trim())
        .get()
        .filter(Boolean);
      // Same priority as before (first h1/h2/h3/<title> in document order), so
      // PDF-converted EPUBs still get identical titles and are re-split by markers.
      const heading =
        chTitle ||
        $ch('h1, h2, h3, title').first().text().replace(/\s+/g, ' ').trim();
      const at = blocks.findIndex(
        b => b.toLowerCase() === heading.toLowerCase(),
      );
      chTitle =
        withTitle(heading, at >= 0 ? blocks[at + 1] : undefined) ||
        `Phần ${spineRefs.length + 1}`;
    }
    spineRefs.push({ href: actualHref, title: chTitle });
  });

  if (spineRefs.length === 0) {
    const fallbackDocs = [...entries.keys()]
      .filter(name => /\.(?:x?html?|xml)$/i.test(name) && !/container\.xml|content\.opf|\.ncx$/i.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (let i = 0; i < fallbackDocs.length; i++) {
      spineRefs.push({
        href: fallbackDocs[i],
        title: tocTitles.get(fallbackDocs[i]) || `Phần ${i + 1}`,
      });
    }
  }

  if (spineRefs.length === 0) {
    throw new Error('Không tìm thấy chương HTML/XHTML nào trong tệp EPUB.');
  }

  const getChapterHtml = (href: string): string => {
    const target = normalizeZipPath(href);
    const html = readText(target);
    if (html == null) {
      throw new Error(`Không tìm thấy chương "${target}" trong EPUB.`);
    }
    const $ = parseHTML(html);
    $('script, style, link, title').remove();

    // Embed small local EPUB images inline so chapter illustrations still render
    $('img[src]').each((_, img) => {
      const src = $(img).attr('src')?.trim() || '';
      if (!src || /^(?:https?:|data:)/i.test(src)) return;
      const imgPathRaw = resolveRelativePath(target, src);
      const imgKey = resolveKey(imgPathRaw);
      const imgEntry = imgKey ? entries.get(imgKey) : undefined;
      if (!imgEntry || imgEntry.uncompressedSize > 512 * 1024) {
        $(img).remove();
        return;
      }
      try {
        const bytes = readZipEntryBytes(zipBytes, imgEntry);
        $(img).attr(
          'src',
          `data:${inferImageMime(imgKey!)};base64,${encodeBase64(bytes)}`,
        );
      } catch {
        $(img).remove();
      }
    });

    const bodyHtml = ($('body').html() || $.html() || '').trim();
    return bodyHtml || '<p>(Chương trống)</p>';
  };

  return {
    title,
    author,
    summary,
    chapters: spineRefs,
    getChapterHtml,
  };
}
