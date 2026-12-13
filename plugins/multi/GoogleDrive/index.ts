import { fetchApi, type FetchInit } from '@libs/fetch';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';
import { CheerioAPI, load as parseHTML } from 'cheerio';

import { Plugin } from '@/types/plugin';

import { extractDocxAsHtml } from './docx';
import { type ParsedEpub, parseEpubArchive, parseZipEntries } from './epub';
import filters from './filters';
import { type ParsedPdf, parsePdfDocument } from './pdf';
import {
  resolvePresetOrFilters,
  resolveSavedSearchCommand,
  SAVED_SEARCH_SETTINGS,
} from './presets';
import { withTitle } from './titles';

const SITE = 'https://drive.google.com';
const API_BASE = 'https://www.googleapis.com/drive/v3';
const GUIDE_PATH = '__setup_guide__';

type DriveEntryKind =
  | 'folder'
  | 'doc'
  | 'docx'
  | 'epub'
  | 'pdf'
  | 'text'
  | 'html'
  | 'image'
  | 'other';

type DriveEntry = {
  id: string;
  name: string;
  kind: DriveEntryKind;
  mimeType?: string;
  modifiedTime?: string;
};

type ParsedDrivePath =
  | { type: 'guide' }
  | { type: 'folder'; id: string; name?: string }
  | { type: 'file'; id: string; kind: DriveEntryKind; name: string }
  | {
      type: 'chapter';
      id: string;
      kind: DriveEntryKind;
      part: string;
      name: string;
    };

const IMAGE_RE = /\.(?:jpe?g|png|webp|gif|bmp)$/i;
const HTML_RE = /\.(?:html?|xhtml)$/i;
const TEXT_RE = /\.(?:txt|md|markdown|text|log|srt)$/i;
const DOCX_RE = /\.docx$/i;
const EPUB_RE = /\.epub$/i;
const PDF_RE = /\.pdf$/i;
const utf8Decoder = new TextDecoder('utf-8');

const VIETNAMESE_UNIQUE_CHARS =
  /[đơưĐƠƯảạấầẩẫậắằẳẵặẻẹếềểễệỉịỏọốồổỗộớờởỡợủụứừửữựỷỹỵ]/g;

function hasVietnameseText(text: string): boolean {
  const matches = text.match(VIETNAMESE_UNIQUE_CHARS);
  return Boolean(matches && matches.length >= 3);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function compareNatural(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function classifyByNameOrMime(name: string, mimeType?: string): DriveEntryKind {
  if (mimeType === 'application/vnd.google-apps.folder') return 'folder';
  if (mimeType === 'application/vnd.google-apps.document') return 'doc';
  if (
    mimeType ===
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    DOCX_RE.test(name)
  ) {
    return 'docx';
  }
  if (mimeType === 'application/epub+zip' || EPUB_RE.test(name)) return 'epub';
  if (mimeType === 'application/pdf' || PDF_RE.test(name)) return 'pdf';
  if (mimeType?.startsWith('image/') || IMAGE_RE.test(name)) return 'image';
  if (mimeType === 'text/html' || HTML_RE.test(name)) return 'html';
  if (mimeType?.startsWith('text/') || TEXT_RE.test(name)) return 'text';
  return 'other';
}

function stripFileExtension(name: string): string {
  return (
    name
      .replace(/\.(?:txt|md|markdown|html?|xhtml|docx|epub|pdf)$/i, '')
      .trim() || name
  );
}

function detectKindByMagicBytes(
  bytes: Uint8Array,
  hint: DriveEntryKind,
): DriveEntryKind {
  if (hint === 'doc' || hint === 'html' || hint === 'docx') return hint;
  if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    try {
      const entries = parseZipEntries(bytes);
      for (const k of entries.keys()) {
        if (k.toLowerCase() === 'word/document.xml') return 'docx';
      }
    } catch {
      // fall back to epub if ZIP check fails
    }
    return 'epub';
  }
  const headLen = Math.min(bytes.length, 1024);
  let head = '';
  for (let i = 0; i < headLen; i++) {
    head += String.fromCharCode(bytes[i]);
  }
  if (head.includes('%PDF-')) return 'pdf';
  if (hint === 'text') return 'text';
  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(head)) return 'html';
  return 'text';
}

function looksLikeTocBlock(text: string): boolean {
  const lines = text
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return true;
  const pageNumLines = lines.filter(l => /\s+\d{1,4}$/.test(l)).length;
  return lines.length >= 3 && pageNumLines / lines.length >= 0.5;
}

function splitHtmlByHeadings(
  rawHtml: string,
  fallbackTitle: string,
  preferMarkers = false,
): { title: string; html: string }[] {
  const $ = parseHTML(
    /<body\b/i.test(rawHtml) ? rawHtml : `<body>${rawHtml}</body>`,
  );
  $('script, style, link, title').remove();

  let container = $('body').first();
  while (
    container.children().length === 1 &&
    container.children().first().is('div, main, article, section')
  ) {
    container = container.children().first();
  }

  const children = container.children().toArray();
  if (children.length === 0) {
    const clean = (container.html() || rawHtml).trim();
    return [{ title: fallbackTitle, html: clean || '<p>(Trống)</p>' }];
  }

  // Text of the first non-empty element after index i (the title under a bare heading).
  const nextText = (i: number): string | undefined => {
    for (let j = i + 1; j < Math.min(i + 4, children.length); j++) {
      const t = $(children[j]).text().replace(/\s+/g, ' ').trim();
      if (t) return t;
    }
    return undefined;
  };

  // "Chapter 12" / "Chương 3" / "Ep 1298:" lines (or >=3 bold-only lines) as chapter starts.
  const splitByMarkers = (
    chapterOnly = false,
  ): { title: string; html: string }[] | null => {
    const chapterMarkers: number[] = [];
    const boldMarkers: number[] = [];
    for (let i = 0; i < children.length; i++) {
      const $c = $(children[i]);
      const txt = $c.text().replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 90) continue;
      if (
        /^(?:Chapter|Chương|Hồi|Quyển|Phần|Part|Ep(?:isode)?)\s+\d+(?:[^\n]{0,70})?$/i.test(
          txt,
        )
      ) {
        chapterMarkers.push(i);
      } else if (
        txt.length <= 70 &&
        $c.is('p') &&
        ($c.find('b, strong').text().replace(/\s+/g, ' ').trim() === txt ||
          /font-weight:\s*(?:700|bold)/i.test(
            $c.find('span').attr('style') || '',
          ))
      ) {
        boldMarkers.push(i);
      }
    }

    const chosenMarkers =
      chapterMarkers.length >= 2
        ? chapterMarkers
        : !chapterOnly && boldMarkers.length >= 3
          ? boldMarkers
          : [];

    if (chosenMarkers.length >= 2) {
      const markerSections: { title: string; html: string }[] = [];
      if (chosenMarkers[0] > 0) {
        const pre = children
          .slice(0, chosenMarkers[0])
          .map(el => $.html(el))
          .join('\n');
        const preText = parseHTML(`<div>${pre}</div>`)
          .text()
          .replace(/\s+/g, ' ')
          .trim();
        if (preText.length >= 60 && !looksLikeTocBlock(preText)) {
          markerSections.push({ title: 'Mở đầu / Giới thiệu', html: pre });
        }
      }
      for (let m = 0; m < chosenMarkers.length; m++) {
        const start = chosenMarkers[m];
        const end =
          m + 1 < chosenMarkers.length ? chosenMarkers[m + 1] : children.length;
        const secTitle =
          withTitle($(children[start]).text(), nextText(start)) ||
          `Phần ${markerSections.length + 1}`;
        const secHtml = children
          .slice(start, end)
          .map(el => $.html(el))
          .join('\n');
        if (secHtml.trim())
          markerSections.push({ title: secTitle, html: secHtml });
      }
      if (markerSections.length >= 2) return markerSections;
    }
    return null;
  };

  if (preferMarkers) {
    const byMarkers = splitByMarkers(true);
    if (byMarkers) return byMarkers;
  }

  // Pick the highest heading level (h1 -> h2 -> h3 -> h4) with >= 2 non-empty headings
  let targetSelector = '';
  for (const tag of ['h1', 'h2', 'h3', 'h4']) {
    let count = 0;
    for (const child of children) {
      const $c = $(child);
      if (
        ($c.is(tag) || $c.find(tag).length > 0) &&
        $c.text().replace(/\s+/g, ' ').trim().length > 0
      ) {
        count++;
      }
    }
    if (count >= 2) {
      targetSelector = tag;
      break;
    }
  }

  const sections: { title: string; html: string }[] = [];
  if (targetSelector) {
    let curTitle = '';
    let curParts: string[] = [];
    let curTextLen = 0;

    const flush = (isPreface: boolean) => {
      if (curParts.length === 0) return;
      const joined = curParts.join('\n');
      const plain = parseHTML(`<div>${joined}</div>`)
        .text()
        .replace(/\s+/g, ' ')
        .trim();
      const hasImage = /<img\b/i.test(joined);
      if (isPreface) {
        if (plain.length >= 60 && !looksLikeTocBlock(plain)) {
          sections.push({ title: 'Mở đầu / Giới thiệu', html: joined });
        }
      } else if (plain.length >= 15 || hasImage) {
        sections.push({
          title: curTitle || `Phần ${sections.length + 1}`,
          html: joined,
        });
      }
      curParts = [];
      curTextLen = 0;
    };

    for (const child of children) {
      const $c = $(child);
      const isHeadingNode = $c.is(targetSelector);
      const nestedHeading = !isHeadingNode
        ? $c.find(targetSelector).first()
        : null;

      if (isHeadingNode || (nestedHeading && nestedHeading.length > 0)) {
        const headingText = (isHeadingNode ? $c : nestedHeading!)
          .text()
          .replace(/\s+/g, ' ')
          .trim();
        if (headingText) {
          if (curTitle === '') {
            flush(true);
          } else {
            flush(false);
          }
          curTitle = withTitle(headingText, nextText(children.indexOf(child)));
          curParts.push($.html(child));
          continue;
        }
      }

      const nodeText = $c.text().replace(/\s+/g, ' ').trim();
      curParts.push($.html(child));
      curTextLen += nodeText.length;
    }

    if (curParts.length > 0 && (curTitle !== '' || curTextLen > 0)) {
      flush(curTitle === '');
    }
  }

  if (sections.length === 0) {
    // Fallback for long docs without h1..h4 tags: check standalone Chapter/Bold markers or split by size
    const byMarkers = splitByMarkers();
    if (byMarkers) return byMarkers;

    // Chunk oversized HTML docs (~22,000 text chars per part) on element boundaries
    const fullTextLen = container.text().replace(/\s+/g, ' ').trim().length;
    if (fullTextLen > 28000 && children.length > 10) {
      const chunked: { title: string; html: string }[] = [];
      let curHtml: string[] = [];
      let curChars = 0;
      for (const child of children) {
        const chHtml = $.html(child);
        const chLen = $(child).text().length;
        if (curHtml.length > 0 && curChars + chLen > 22000) {
          chunked.push({
            title: `Phần ${chunked.length + 1}`,
            html: curHtml.join('\n'),
          });
          curHtml = [];
          curChars = 0;
        }
        curHtml.push(chHtml);
        curChars += chLen;
      }
      if (curHtml.length > 0) {
        chunked.push({
          title: `Phần ${chunked.length + 1}`,
          html: curHtml.join('\n'),
        });
      }
      if (chunked.length >= 2) return chunked;
    }

    const clean = (container.html() || rawHtml).trim();
    return [{ title: fallbackTitle, html: clean || '<p>(Trống)</p>' }];
  }
  return sections;
}

// EPUBs converted from PDFs (Calibre "PDF Reflow") have one spine file per page and no
// real TOC, so every chapter gets the same title. Re-split those by chapter headings.
function splitWeakEpub(epub: ParsedEpub, fallbackTitle: string): ParsedEpub {
  const total = epub.chapters.length;
  const distinct = new Set(epub.chapters.map(c => c.title)).size;
  if (total < 4 || distinct > total / 2) return epub;
  const merged = epub.chapters.map(c => epub.getChapterHtml(c.href)).join('\n');
  const sections = splitHtmlByHeadings(merged, fallbackTitle, true);
  if (sections.length < 2) return epub;
  return {
    ...epub,
    chapters: sections.map((s, i) => ({ href: String(i), title: s.title })),
    getChapterHtml: href => {
      const sec = sections[Number(href)];
      if (!sec) throw new Error('Không tìm thấy chương này trong tệp EPUB.');
      return sec.html;
    },
  };
}

type RawBinaryResponse = {
  ok: boolean;
  status: number;
  url: string;
  contentType: string;
  bytes: Uint8Array;
};

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function hasUtf8ReplacementCorruption(bytes: Uint8Array): boolean {
  const scanLen = Math.min(bytes.length - 3, 2048);
  let hits = 0;
  for (let i = 0; i <= scanLen; i++) {
    if (bytes[i] === 0xef && bytes[i + 1] === 0xbf && bytes[i + 2] === 0xbd) {
      hits++;
      if (hits >= 3) return true;
    }
  }
  return false;
}

function readBlobViaFileReader(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () =>
      reject(new Error('FileReader error reading binary blob'));
    reader.onload = () => {
      const result = reader.result;
      if (typeof result === 'string') {
        const comma = result.indexOf(',');
        resolve(
          base64ToUint8Array(comma >= 0 ? result.slice(comma + 1) : result),
        );
      } else if (result instanceof ArrayBuffer) {
        resolve(new Uint8Array(result));
      } else {
        reject(new Error('Unsupported FileReader result'));
      }
    };
    if (typeof reader.readAsArrayBuffer === 'function') {
      reader.readAsArrayBuffer(blob);
    } else {
      reader.readAsDataURL(blob);
    }
  });
}

function fetchViaXhr(
  url: string,
  headers: Record<string, string>,
  mode: 'arraybuffer' | 'blob',
): Promise<RawBinaryResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.responseType = mode;
    for (const [k, v] of Object.entries(headers)) {
      try {
        xhr.setRequestHeader(k, v);
      } catch {
        // Ignore restricted headers in browser/webview runtimes
      }
    }
    xhr.onerror = () => reject(new Error(`XHR network error (${url})`));
    xhr.ontimeout = () => reject(new Error(`XHR timeout (${url})`));
    xhr.onload = async () => {
      try {
        const status = xhr.status || 200;
        const ok = status >= 200 && status < 300;
        const finalUrl = xhr.responseURL || url;
        const contentType = (
          xhr.getResponseHeader('content-type') || ''
        ).toLowerCase();
        let bytes: Uint8Array;
        if (mode === 'arraybuffer' && xhr.response instanceof ArrayBuffer) {
          bytes = new Uint8Array(xhr.response);
        } else if (xhr.response instanceof Blob) {
          bytes = await readBlobViaFileReader(xhr.response);
        } else if (typeof xhr.responseText === 'string') {
          const t = xhr.responseText;
          bytes = new Uint8Array(t.length);
          for (let i = 0; i < t.length; i++) bytes[i] = t.charCodeAt(i) & 0xff;
        } else {
          bytes = new Uint8Array(0);
        }
        resolve({ ok, status, url: finalUrl, contentType, bytes });
      } catch (err) {
        reject(err);
      }
    };
    xhr.send();
  });
}

async function readResponseBytes(res: Response): Promise<Uint8Array> {
  if (typeof res.arrayBuffer === 'function') {
    const ab = await res.arrayBuffer();
    if (ab && ab.byteLength > 0) return new Uint8Array(ab);
  }
  if (typeof res.blob === 'function' && typeof FileReader !== 'undefined') {
    const blob = await res.blob();
    if (blob && blob.size > 0) {
      return readBlobViaFileReader(blob);
    }
  }
  const text = await res.text();
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

async function fetchRawHttp(
  url: string,
  headers: Record<string, string>,
  isBinary: boolean,
): Promise<RawBinaryResponse> {
  const inElectron =
    typeof window !== 'undefined' &&
    Boolean((window as { electronAPI?: unknown }).electronAPI);

  // Reikai/QuickJS hosts return the body as UTF-8 text (corrupting EPUB/PDF bytes)
  // unless the request sets `binary: true`, which makes the bridge send bodyBase64.
  const binaryInit = isBinary ? { headers, binary: true } : { headers };

  const tryXhrAndGlobalFetch = async (): Promise<RawBinaryResponse | null> => {
    if (typeof XMLHttpRequest !== 'undefined') {
      for (const mode of ['arraybuffer', 'blob'] as const) {
        try {
          const r = await fetchViaXhr(url, headers, mode);
          if (
            r.bytes.length > 0 &&
            !(isBinary && hasUtf8ReplacementCorruption(r.bytes))
          ) {
            return r;
          }
        } catch {
          // Try next transport
        }
      }
    }
    if (typeof fetch === 'function') {
      try {
        const res = await fetch(url, binaryInit as Parameters<typeof fetch>[1]);
        const bytes = await readResponseBytes(res);
        if (
          bytes.length > 0 &&
          !(isBinary && hasUtf8ReplacementCorruption(bytes))
        ) {
          return {
            ok: res.ok,
            status: res.status,
            url: res.url || url,
            contentType: (res.headers.get('content-type') || '').toLowerCase(),
            bytes,
          };
        }
      } catch {
        // Fallback below
      }
    }
    return null;
  };

  if (isBinary && !inElectron && typeof XMLHttpRequest !== 'undefined') {
    const direct = await tryXhrAndGlobalFetch();
    if (direct) return direct;
  }

  const res = await fetchApi(url, binaryInit as unknown as FetchInit);
  const bytes = await readResponseBytes(res);
  const result: RawBinaryResponse = {
    ok: res.ok,
    status: res.status,
    url: res.url || url,
    contentType: (res.headers.get('content-type') || '').toLowerCase(),
    bytes,
  };

  if (
    isBinary &&
    result.ok &&
    !result.contentType.includes('text/html') &&
    bytes[0] !== 0x3c &&
    hasUtf8ReplacementCorruption(bytes)
  ) {
    const recovered = await tryXhrAndGlobalFetch();
    if (recovered) return recovered;
  }

  return result;
}

function parseDriveUrlOrId(
  input: string,
): { kind: 'folder' | 'doc' | 'file' | 'unknown'; id: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const folderMatch = trimmed.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (folderMatch) return { kind: 'folder', id: folderMatch[1] };

  const docMatch = trimmed.match(
    /docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]{10,})/,
  );
  if (docMatch) return { kind: 'doc', id: docMatch[1] };

  const fileMatch = trimmed.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/);
  if (fileMatch) return { kind: 'file', id: fileMatch[1] };

  const idParam = trimmed.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (idParam) {
    return {
      kind: /folderview/i.test(trimmed) ? 'folder' : 'unknown',
      id: idParam[1],
    };
  }

  if (/^[a-zA-Z0-9_-]{15,}$/.test(trimmed)) {
    return { kind: 'folder', id: trimmed };
  }

  return null;
}

function textToHtml(raw: string, isMarkdown: boolean): string {
  const normalized = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!normalized) return '<p>(Tệp trống)</p>';

  const blocks = normalized.split(/\n{2,}/);
  return blocks
    .map(block => {
      const trimmed = block.trim();
      if (!trimmed) return '';

      if (isMarkdown) {
        const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
        if (heading) {
          const level = Math.min(heading[1].length + 1, 5);
          return `<h${level}>${escapeHtml(heading[2].trim())}</h${level}>`;
        }
      }

      const lines = trimmed
        .split('\n')
        .map(line => escapeHtml(line.trim()))
        .filter(Boolean);
      return `<p>${lines.join('<br/>')}</p>`;
    })
    .filter(Boolean)
    .join('\n');
}

function splitLongTextIntoParts(
  raw: string,
  titleFallback: string,
): { title: string; content: string }[] {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  const headingIndices: { idx: number; title: string }[] = [];
  const headingRe =
    /^(?:Chương|Chapter|Hồi|Quyển|Phần|Part|Ep(?:isode)?)\s+\d+(?:[^\n]{0,80})?$|^#{1,3}\s+.{1,80}$/i;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line && headingRe.test(line)) {
      headingIndices.push({ idx: i, title: line.replace(/^#+\s*/, '') });
    }
  }

  if (headingIndices.length >= 2) {
    const parts: { title: string; content: string }[] = [];
    if (headingIndices[0].idx > 0) {
      const preface = lines.slice(0, headingIndices[0].idx).join('\n').trim();
      if (preface.length > 40) {
        parts.push({ title: 'Mở đầu / Giới thiệu', content: preface });
      }
    }
    for (let h = 0; h < headingIndices.length; h++) {
      const start = headingIndices[h].idx;
      const end =
        h + 1 < headingIndices.length
          ? headingIndices[h + 1].idx
          : lines.length;
      const slice = lines.slice(start, end).join('\n').trim();
      if (slice) {
        parts.push({ title: headingIndices[h].title, content: slice });
      }
    }
    if (parts.length > 0) return parts;
  }

  // Fallback: split huge plain text (~25,000 chars per part on paragraph boundary)
  if (normalized.length <= 28000) {
    return [{ title: titleFallback, content: normalized }];
  }

  const parts: { title: string; content: string }[] = [];
  const targetSize = 24000;
  let cursor = 0;
  let partNo = 1;
  while (cursor < normalized.length) {
    let end = Math.min(cursor + targetSize, normalized.length);
    if (end < normalized.length) {
      const breakIdx = normalized.lastIndexOf('\n\n', end);
      if (breakIdx > cursor + targetSize * 0.6) {
        end = breakIdx;
      } else {
        const lineBreak = normalized.lastIndexOf('\n', end);
        if (lineBreak > cursor + targetSize * 0.6) {
          end = lineBreak;
        }
      }
    }
    const chunk = normalized.slice(cursor, end).trim();
    if (chunk) {
      parts.push({ title: `Phần ${partNo}`, content: chunk });
      partNo++;
    }
    cursor = end;
  }
  return parts.length > 0
    ? parts
    : [{ title: titleFallback, content: normalized }];
}

class GoogleDrivePlugin implements Plugin.PagePlugin {
  id = 'google.drive';
  name = 'Google Drive';
  icon = 'icon.png';
  site = SITE;
  version = '1.5.3';
  filters = filters;

  private splitCache = new Map<string, { title: string; content: string }[]>();
  private htmlChaptersCache = new Map<
    string,
    { title: string; html: string }[]
  >();
  private epubCache = new Map<string, ParsedEpub>();
  private pdfCache = new Map<string, ParsedPdf>();

  pluginSettings: Plugin.PluginSettings = {
    rootFolderUrl: {
      value: '',
      label:
        'Link hoặc ID thư mục Google Drive gốc (Chia sẻ: Anyone with the link)',
      type: 'Text',
    },
    apiKey: {
      value: '',
      label:
        'Google Drive API Key (tùy chọn — tải nhanh >50 file & tìm kiếm chuẩn)',
      type: 'Text',
    },
    accessToken: {
      value: '',
      label: 'OAuth Access Token (tùy chọn — đọc Drive riêng tư)',
      type: 'Text',
    },
    cookie: {
      value: '',
      label:
        'Cookie Drive thủ công (tùy chọn — dùng nếu đã đăng nhập trình duyệt)',
      type: 'Text',
    },
    lazyVolumes: {
      value: true,
      label:
        'Thư mục nhiều tập: tải từng tập khi mở (nhanh, tập hiện là "Page N"). Tắt = hiện tên tập, tải hết khi mở',
      type: 'Switch',
    },
    splitLongTxt: {
      value: true,
      label:
        'Tự chia file dài & theo Heading (Google Docs / .docx / .html / .txt)',
      type: 'Switch',
    },
    translateMode: {
      type: 'Select',
      label: 'Dịch chương (Google Translate)',
      value: 'off',
      options: [
        { label: 'Tắt (Giữ nguyên bản gốc)', value: 'off' },
        { label: 'Tự động → Tiếng Việt', value: 'auto_vi' },
        { label: 'Tự động → Tiếng Anh (Trừ Tiếng Việt)', value: 'auto_en' },
      ],
    },
    ...SAVED_SEARCH_SETTINGS,
  };

  private getSettingStr(key: string): string {
    const val = storage.get(key);
    return typeof val === 'string' ? val.trim() : '';
  }

  private get lazyVolumes(): boolean {
    return storage.get('lazyVolumes') !== false;
  }

  private get splitLongTxt(): boolean {
    return storage.get('splitLongTxt') !== false;
  }

  private get translateMode(): string {
    const val = this.getSettingStr('translateMode');
    return val === 'auto_vi' || val === 'auto_en' ? val : 'off';
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: '*/*',
      ...extra,
    };
    const token = this.getSettingStr('accessToken');
    if (token && !headers.Authorization) {
      headers.Authorization = `Bearer ${token}`;
    }
    const cookie = this.getSettingStr('cookie');
    if (cookie) {
      headers.Cookie = cookie;
    }
    return headers;
  }

  private encodeNovelPath(entry: DriveEntry): string {
    const safeName = encodeURIComponent(entry.name);
    if (entry.kind === 'folder') {
      return `folder:${entry.id}:${safeName}`;
    }
    return `file:${entry.id}:${entry.kind}:${safeName}`;
  }

  private encodeChapterPath(
    id: string,
    kind: DriveEntryKind,
    part: string,
    name: string,
  ): string {
    return `ch:${id}:${kind}:${part}:${encodeURIComponent(name)}`;
  }

  private decodePath(rawPath: string): ParsedDrivePath {
    const trimmed = rawPath.trim().replace(/^\/+/, '');
    if (trimmed === GUIDE_PATH) return { type: 'guide' };

    if (trimmed.startsWith('folder:')) {
      const rest = trimmed.slice('folder:'.length);
      const sep = rest.indexOf(':');
      if (sep < 0) return { type: 'folder', id: rest };
      return {
        type: 'folder',
        id: rest.slice(0, sep),
        name: decodeURIComponent(rest.slice(sep + 1)),
      };
    }

    if (trimmed.startsWith('file:')) {
      const parts = trimmed.split(':');
      return {
        type: 'file',
        id: parts[1] || '',
        kind: (parts[2] as DriveEntryKind) || 'text',
        name: decodeURIComponent(parts.slice(3).join(':') || 'Document'),
      };
    }

    if (trimmed.startsWith('ch:')) {
      const parts = trimmed.split(':');
      return {
        type: 'chapter',
        id: parts[1] || '',
        kind: (parts[2] as DriveEntryKind) || 'text',
        part: parts[3] || 'all',
        name: decodeURIComponent(parts.slice(4).join(':') || 'Chapter'),
      };
    }

    const parsed = parseDriveUrlOrId(trimmed);
    if (parsed) {
      if (parsed.kind === 'folder') {
        return { type: 'folder', id: parsed.id, name: `Folder ${parsed.id}` };
      }
      return {
        type: 'file',
        id: parsed.id,
        kind: parsed.kind === 'doc' ? 'doc' : 'text',
        name: `Drive ${parsed.id}`,
      };
    }

    return { type: 'guide' };
  }

  private async listFolderViaApi(
    folderId: string,
    searchQuery?: string,
    sortBy = 'name_asc',
  ): Promise<DriveEntry[]> {
    const apiKey = this.getSettingStr('apiKey');
    const accessToken = this.getSettingStr('accessToken');
    if (!apiKey && !accessToken) return [];

    const qParts = [`'${folderId}' in parents`, 'trashed = false'];
    if (searchQuery) {
      const safe = searchQuery.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      qParts.push(`name contains '${safe}'`);
    }

    const orderBy =
      sortBy === 'modified_desc'
        ? 'folder,modifiedTime desc'
        : sortBy === 'name_desc'
          ? 'folder,name desc'
          : 'folder,name';

    const entries: DriveEntry[] = [];
    let pageToken = '';

    do {
      const url = new URL(`${API_BASE}/files`);
      url.searchParams.set('q', qParts.join(' and '));
      url.searchParams.set(
        'fields',
        'nextPageToken,files(id,name,mimeType,modifiedTime,shortcutDetails)',
      );
      url.searchParams.set('pageSize', '1000');
      url.searchParams.set('orderBy', orderBy);
      url.searchParams.set('supportsAllDrives', 'true');
      url.searchParams.set('includeItemsFromAllDrives', 'true');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      if (apiKey && !accessToken) url.searchParams.set('key', apiKey);

      const res = await fetchApi(url.toString(), {
        headers: this.buildHeaders({ Accept: 'application/json' }),
      });

      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(
          `Google Drive API lỗi HTTP ${res.status}: ${msg.slice(0, 180)}`,
        );
      }

      const data = (await res.json()) as {
        nextPageToken?: string;
        files?: {
          id: string;
          name: string;
          mimeType?: string;
          modifiedTime?: string;
          shortcutDetails?: { targetId?: string; targetMimeType?: string };
        }[];
      };

      for (const file of data.files || []) {
        const isShortcut =
          file.mimeType === 'application/vnd.google-apps.shortcut' &&
          file.shortcutDetails?.targetId;
        const id = isShortcut ? file.shortcutDetails!.targetId! : file.id;
        const mimeType = isShortcut
          ? file.shortcutDetails?.targetMimeType
          : file.mimeType;

        entries.push({
          id,
          name: file.name,
          mimeType,
          modifiedTime: file.modifiedTime,
          kind: classifyByNameOrMime(file.name, mimeType),
        });
      }

      pageToken = data.nextPageToken || '';
    } while (pageToken && entries.length < 2000);

    return entries;
  }

  private parseEmbeddedFolderHtml(html: string): DriveEntry[] {
    const $ = parseHTML(html);
    const entries: DriveEntry[] = [];
    const seen = new Set<string>();

    $('.flip-entry').each((_, el) => {
      const card = $(el);
      const rawDomId = card.attr('id') || '';
      const idFromDom = rawDomId.startsWith('entry-')
        ? rawDomId.slice('entry-'.length)
        : '';
      const anchor = card.find('a').first();
      const href = anchor.attr('href') || '';
      const title =
        card.find('.flip-entry-title').first().text().trim() ||
        anchor.text().trim();

      const parsedHref = parseDriveUrlOrId(href);
      const id = parsedHref?.id || idFromDom;
      if (!id || !title || seen.has(id)) return;
      seen.add(id);

      let kind: DriveEntryKind;
      if (
        href.includes('/folders/') ||
        href.includes('folderview') ||
        card.find('.flip-entry-thumb').attr('title')?.toLowerCase() === 'folder'
      ) {
        kind = 'folder';
      } else if (href.includes('docs.google.com/document/d/')) {
        kind = 'doc';
      } else {
        kind = classifyByNameOrMime(title);
      }

      entries.push({ id, name: title, kind });
    });

    return entries;
  }

  private listCache = new Map<string, { at: number; entries: DriveEntry[] }>();

  // Folder listings are reused for 5 minutes so paging through volumes doesn't re-list.
  private async listFolder(
    folderId: string,
    searchQuery?: string,
    sortBy = 'name_asc',
  ): Promise<DriveEntry[]> {
    const key = `${folderId}|${searchQuery || ''}|${sortBy}`;
    const hit = this.listCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.entries;
    const entries = await this.listFolderUncached(folderId, searchQuery, sortBy);
    this.listCache.set(key, { at: Date.now(), entries });
    if (this.listCache.size > 64) {
      const oldest = this.listCache.keys().next().value;
      if (oldest) this.listCache.delete(oldest);
    }
    return entries;
  }

  private async listFolderUncached(
    folderId: string,
    searchQuery?: string,
    sortBy = 'name_asc',
  ): Promise<DriveEntry[]> {
    const hasApiAuth = Boolean(
      this.getSettingStr('apiKey') || this.getSettingStr('accessToken'),
    );
    if (hasApiAuth) {
      return this.listFolderViaApi(folderId, searchQuery, sortBy);
    }

    const embedUrl = `${SITE}/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`;
    const res = await fetchApi(embedUrl, {
      headers: this.buildHeaders({
        Accept: 'text/html,application/xhtml+xml,*/*',
      }),
    });
    const html = await res.text();

    if (
      res.status === 401 ||
      res.status === 403 ||
      /accounts\.google\.com|ServiceLogin/i.test(res.url || '')
    ) {
      throw new Error(
        'Thư mục Google Drive đang để riêng tư. Hãy bật chia sẻ "Bất kỳ ai có đường liên kết đều có thể xem", hoặc nhập Access Token / đăng nhập WebView.',
      );
    }
    if (!res.ok) {
      throw new Error(
        `Không thể đọc thư mục Google Drive (HTTP ${res.status}). Kiểm tra lại ID thư mục và quyền chia sẻ công khai.`,
      );
    }

    let entries = this.parseEmbeddedFolderHtml(html);

    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      entries = entries.filter(e => e.name.toLowerCase().includes(q));
    }

    entries.sort((a, b) => {
      if (a.kind === 'folder' && b.kind !== 'folder') return -1;
      if (a.kind !== 'folder' && b.kind === 'folder') return 1;
      return sortBy === 'name_desc'
        ? compareNatural(b.name, a.name)
        : compareNatural(a.name, b.name);
    });

    return entries;
  }

  private async fetchFileBytes(
    id: string,
    kind: DriveEntryKind,
  ): Promise<{ bytes: Uint8Array; isHtml: boolean }> {
    const accessToken = this.getSettingStr('accessToken');
    const apiKey = this.getSettingStr('apiKey');
    const isBinary =
      kind === 'epub' || kind === 'pdf' || kind === 'docx' || kind === 'other';

    if (kind === 'doc') {
      const url = accessToken
        ? `${API_BASE}/files/${encodeURIComponent(id)}/export?mimeType=text%2Fhtml`
        : `https://docs.google.com/document/d/${encodeURIComponent(id)}/export?format=html`;
      const res = await fetchRawHttp(url, this.buildHeaders(), false);
      if (!res.ok) {
        throw new Error(
          `Không thể xuất Google Doc (HTTP ${res.status}). Kiểm tra quyền chia sẻ hoặc Access Token.`,
        );
      }
      return {
        bytes: res.bytes,
        isHtml: true,
      };
    }

    if (accessToken || apiKey) {
      const url = new URL(`${API_BASE}/files/${encodeURIComponent(id)}`);
      url.searchParams.set('alt', 'media');
      url.searchParams.set('supportsAllDrives', 'true');
      if (apiKey && !accessToken) url.searchParams.set('key', apiKey);
      const res = await fetchRawHttp(
        url.toString(),
        this.buildHeaders(),
        isBinary,
      );
      if (res.ok) {
        return {
          bytes: res.bytes,
          isHtml: kind === 'html' || res.contentType.includes('text/html'),
        };
      }
      // An API key alone often gets 403 on alt=media (download quota / abuse checks)
      // even for public files; the public download link below still works. Only a
      // private-Drive access token has no fallback.
      if (accessToken) {
        const reason = (utf8Decoder.decode(res.bytes.subarray(0, 2000)).match(
          /"message"\s*:\s*"([^"]+)"/,
        ) || [])[1];
        throw new Error(
          `Không thể tải file từ Drive API (HTTP ${res.status}${reason ? `: ${reason}` : ''}).`,
        );
      }
    }

    const downloadUrl = `${SITE}/uc?export=download&id=${encodeURIComponent(id)}`;
    let res = await fetchRawHttp(downloadUrl, this.buildHeaders(), isBinary);

    // Handle Google Drive large-file confirmation interstitial
    if (
      res.ok &&
      (res.contentType.includes('text/html') || res.bytes[0] === 0x3c)
    ) {
      const headText = utf8Decoder.decode(res.bytes.subarray(0, 65536));
      if (
        /uc-download-link|download-form|drive\.usercontent\.google\.com/i.test(
          headText,
        )
      ) {
        const $ = parseHTML(headText);
        const action = $('form#download-form').attr('action');
        if (action) {
          const confirmUrl = new URL(action);
          $('form#download-form input[name]').each((_, inp) => {
            const name = $(inp).attr('name');
            const value = $(inp).attr('value') || '';
            if (name) confirmUrl.searchParams.set(name, value);
          });
          res = await fetchRawHttp(
            confirmUrl.toString(),
            this.buildHeaders(),
            isBinary,
          );
        } else {
          const direct = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
          res = await fetchRawHttp(direct, this.buildHeaders(), isBinary);
        }
      }
    }

    if (!res.ok) {
      throw new Error(
        `Không thể tải tệp Google Drive (HTTP ${res.status}). Kiểm tra tệp đã chia sẻ công khai chưa.`,
      );
    }

    const preview =
      res.contentType.includes('text/html') || res.bytes[0] === 0x3c
        ? utf8Decoder.decode(res.bytes.subarray(0, 4096))
        : '';
    if (
      /accounts\.google\.com|ServiceLogin/i.test(res.url || '') ||
      (/<title[^>]*>.*Google Drive.*<\/title>/i.test(preview) &&
        kind !== 'html')
    ) {
      throw new Error(
        'Tệp Google Drive đang để riêng tư hoặc yêu cầu đăng nhập.',
      );
    }

    return {
      bytes: res.bytes,
      isHtml: kind === 'html',
    };
  }

  private async fetchFileContent(
    id: string,
    kind: DriveEntryKind,
  ): Promise<{ raw: string; isHtml: boolean }> {
    const { bytes, isHtml } = await this.fetchFileBytes(id, kind);
    if (kind === 'docx') {
      return { raw: extractDocxAsHtml(bytes), isHtml: true };
    }
    return {
      raw: utf8Decoder.decode(bytes),
      isHtml,
    };
  }

  private async getHtmlHeadingChapters(
    id: string,
    kind: DriveEntryKind,
    fallbackTitle: string,
    prefetchedHtml?: string,
  ): Promise<{ title: string; html: string }[]> {
    const cached = this.htmlChaptersCache.get(id);
    if (cached) return cached;
    let rawHtml = prefetchedHtml;
    if (rawHtml === undefined) {
      const fetched = await this.fetchFileContent(id, kind);
      rawHtml = fetched.raw;
    }
    const chapters = splitHtmlByHeadings(rawHtml, fallbackTitle);
    this.htmlChaptersCache.set(id, chapters);
    if (this.htmlChaptersCache.size > 16) {
      const oldestKey = this.htmlChaptersCache.keys().next().value;
      if (oldestKey) this.htmlChaptersCache.delete(oldestKey);
    }
    return chapters;
  }

  private async getParsedEpub(
    id: string,
    fallbackName: string,
    prefetchedBytes?: Uint8Array,
  ): Promise<ParsedEpub> {
    const cached = this.epubCache.get(id);
    if (cached) return cached;
    const bytes =
      prefetchedBytes ?? (await this.fetchFileBytes(id, 'epub')).bytes;
    const parsed = splitWeakEpub(
      parseEpubArchive(bytes, fallbackName),
      fallbackName,
    );
    this.epubCache.set(id, parsed);
    if (this.epubCache.size > 16) {
      const oldestKey = this.epubCache.keys().next().value;
      if (oldestKey) this.epubCache.delete(oldestKey);
    }
    return parsed;
  }

  private async getParsedPdf(
    id: string,
    fallbackName: string,
    prefetchedBytes?: Uint8Array,
  ): Promise<ParsedPdf> {
    const cached = this.pdfCache.get(id);
    if (cached) return cached;
    const bytes =
      prefetchedBytes ?? (await this.fetchFileBytes(id, 'pdf')).bytes;
    const parsed = parsePdfDocument(bytes, fallbackName);
    this.pdfCache.set(id, parsed);
    if (this.pdfCache.size > 16) {
      const oldestKey = this.pdfCache.keys().next().value;
      if (oldestKey) this.pdfCache.delete(oldestKey);
    }
    return parsed;
  }

  private async collectFolderFiles(
    rootFolderId: string,
    visited = new Set<string>(),
    prefixParts: string[] = [],
    depth = 0,
    sortBy = 'name_asc',
  ): Promise<{
    entries: DriveEntry[];
    files: { prefix: string; entry: DriveEntry; folderCover?: string }[];
  }> {
    if (visited.has(rootFolderId) || depth > 5 || visited.size > 80) {
      return { entries: [], files: [] };
    }
    visited.add(rootFolderId);

    const entries = await this.listFolder(rootFolderId, undefined, sortBy);
    const files: { prefix: string; entry: DriveEntry; folderCover?: string }[] =
      [];
    const subFolders: DriveEntry[] = [];
    const prefix =
      prefixParts.length > 0 ? `[${prefixParts.join(' / ')}] ` : '';

    const coverEntry =
      entries.find(
        e => e.kind === 'image' && /^cover|^folder|^bia/i.test(e.name),
      ) || entries.find(e => e.kind === 'image');
    const folderCover = coverEntry
      ? `${SITE}/thumbnail?id=${encodeURIComponent(coverEntry.id)}&sz=w800`
      : undefined;

    for (const entry of entries) {
      if (entry.kind === 'folder') {
        subFolders.push(entry);
      } else if (entry.kind !== 'image' && entry.kind !== 'other') {
        files.push({ prefix, entry, folderCover });
      }
    }

    for (let i = 0; i < subFolders.length; i += 4) {
      const batch = subFolders.slice(i, i + 4);
      const subResults = await Promise.all(
        batch.map(sub =>
          this.collectFolderFiles(
            sub.id,
            visited,
            [...prefixParts, sub.name],
            depth + 1,
            sortBy,
          ),
        ),
      );
      for (const res of subResults) {
        files.push(...res.files);
      }
    }

    return { entries, files };
  }

  private matchesItemType(kind: DriveEntryKind, itemType: string): boolean {
    if (itemType === 'epub') return kind === 'epub';
    if (itemType === 'pdf') return kind === 'pdf';
    if (itemType === 'docs') {
      return (
        kind === 'doc' || kind === 'docx' || kind === 'text' || kind === 'html'
      );
    }
    return true;
  }

  private fileNovelCover(
    entry: DriveEntry,
    folderCover?: string,
  ): string | undefined {
    if (folderCover) return folderCover;
    if (
      entry.kind === 'epub' ||
      entry.kind === 'pdf' ||
      entry.kind === 'doc' ||
      entry.kind === 'docx'
    ) {
      return `${SITE}/thumbnail?id=${encodeURIComponent(entry.id)}&sz=w800`;
    }
    return undefined;
  }

  private async folderCover(
    folderId: string,
    depth = 0,
  ): Promise<string | undefined> {
    const entries = await this.listFolder(folderId);
    const image =
      entries.find(
        e => e.kind === 'image' && /^cover|^folder|^bia/i.test(e.name),
      ) || entries.find(e => e.kind === 'image');
    if (image)
      return `${SITE}/thumbnail?id=${encodeURIComponent(image.id)}&sz=w800`;
    for (const entry of entries) {
      const cover =
        entry.kind !== 'folder' ? this.fileNovelCover(entry) : undefined;
      if (cover) return cover;
    }
    if (depth >= 2) return undefined;
    for (const sub of entries.filter(e => e.kind === 'folder').slice(0, 4)) {
      const cover = await this.folderCover(sub.id, depth + 1);
      if (cover) return cover;
    }
    return undefined;
  }

  private getGuideNovelItem(): Plugin.NovelItem {
    return {
      name: '⚙️ Hướng dẫn kết nối Google Drive (Mở để xem)',
      path: GUIDE_PATH,
    };
  }

  async popularNovels(
    pageNo: number,
    {
      filters: appliedFilters,
      showLatestNovels,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const resolved = resolvePresetOrFilters(
      pageNo,
      appliedFilters,
      showLatestNovels,
    );
    if (resolved.kind === 'search') {
      return this.searchNovels(resolved.query, pageNo);
    }

    const active = resolved.filters;
    const rawFolder =
      active?.folderUrl?.value?.trim() || this.getSettingStr('rootFolderUrl');

    if (!rawFolder) {
      return pageNo === 1 ? [this.getGuideNovelItem()] : [];
    }

    const parsed = parseDriveUrlOrId(rawFolder);
    if (!parsed) {
      throw new Error(
        'Link/ID thư mục Google Drive không hợp lệ. Dán URL dạng https://drive.google.com/drive/folders/<ID> hoặc chỉ nhập <ID>.',
      );
    }

    if (parsed.kind === 'file' || parsed.kind === 'doc') {
      if (pageNo > 1) return [];
      const kind: DriveEntryKind = parsed.kind === 'doc' ? 'doc' : 'text';
      return [
        {
          name: `Google Drive File (${parsed.id.slice(0, 8)}...)`,
          path: this.encodeNovelPath({
            id: parsed.id,
            name: `Drive ${parsed.id.slice(0, 8)}`,
            kind,
          }),
        },
      ];
    }

    const sortBy = showLatestNovels
      ? 'modified_desc'
      : active?.sortBy?.value || 'name_asc';
    const itemType = active?.itemType?.value || 'all';
    const groupBy = active?.groupBy?.value || 'folders';

    const novels: Plugin.NovelItem[] = [];
    if (groupBy === 'folders') {
      const entries = await this.listFolder(parsed.id, undefined, sortBy);
      for (const entry of entries) {
        if (entry.kind === 'image' || entry.kind === 'other') continue;
        if (
          entry.kind !== 'folder' &&
          !this.matchesItemType(entry.kind, itemType)
        ) {
          continue;
        }
        novels.push({
          name:
            entry.kind === 'folder'
              ? entry.name
              : stripFileExtension(entry.name),
          path: this.encodeNovelPath(entry),
          cover:
            entry.kind === 'folder' ? undefined : this.fileNovelCover(entry),
        });
      }
      // Folders have no artwork of their own: use a cover image or the first book's cover.
      const pageItems = novels.slice(
        (Math.max(pageNo, 1) - 1) * 40,
        Math.max(pageNo, 1) * 40,
      );
      await Promise.all(
        pageItems.map(async item => {
          const p = this.decodePath(item.path);
          if (p.type === 'folder' && !item.cover) {
            item.cover = await this.folderCover(p.id).catch(() => undefined);
          }
        }),
      );
    } else {
      const { files } = await this.collectFolderFiles(
        parsed.id,
        new Set<string>(),
        [],
        0,
        sortBy,
      );
      for (const { prefix, entry, folderCover } of files) {
        if (!this.matchesItemType(entry.kind, itemType)) continue;
        novels.push({
          name: `${prefix}${stripFileExtension(entry.name)}`,
          path: this.encodeNovelPath(entry),
          cover: this.fileNovelCover(entry, folderCover),
        });
      }
      if (sortBy === 'name_desc') {
        novels.sort((a, b) => compareNatural(b.name, a.name));
      } else if (sortBy === 'name_asc') {
        novels.sort((a, b) => compareNatural(a.name, b.name));
      }
    }

    const pageSize = 40;
    const start = Math.max(pageNo - 1, 0) * pageSize;
    return novels.slice(start, start + pageSize);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = resolveSavedSearchCommand(searchTerm, pageNo);
    if (!query) return [];

    // Direct Google Drive URL or ID pasted into Search
    const direct = parseDriveUrlOrId(query);
    if (
      direct &&
      (/drive\.google\.com|docs\.google\.com/i.test(query) ||
        /^[a-zA-Z0-9_-]{24,}$/.test(query))
    ) {
      if (pageNo > 1) return [];
      if (direct.kind === 'folder') {
        const { files } = await this.collectFolderFiles(direct.id);
        if (files.length > 0) {
          return files.map(({ prefix, entry, folderCover }) => ({
            name: `${prefix}${stripFileExtension(entry.name)}`,
            path: this.encodeNovelPath(entry),
            cover: this.fileNovelCover(entry, folderCover),
          }));
        }
        return [
          {
            name: `Folder ${direct.id}`,
            path: this.encodeNovelPath({
              id: direct.id,
              name: `Folder ${direct.id}`,
              kind: 'folder',
            }),
          },
        ];
      }
      const kind: DriveEntryKind = direct.kind === 'doc' ? 'doc' : 'text';
      return [
        {
          name: `Drive ${direct.id}`,
          path: this.encodeNovelPath({
            id: direct.id,
            name: `Drive ${direct.id}`,
            kind,
          }),
        },
      ];
    }

    const rawFolder = this.getSettingStr('rootFolderUrl');
    const parsedRoot = rawFolder ? parseDriveUrlOrId(rawFolder) : null;
    if (!parsedRoot) {
      return pageNo === 1 ? [this.getGuideNovelItem()] : [];
    }

    const { files } = await this.collectFolderFiles(parsedRoot.id);
    const qLower = query.toLowerCase();
    const filtered = files
      .map(({ prefix, entry, folderCover }) => ({
        name: `${prefix}${stripFileExtension(entry.name)}`,
        path: this.encodeNovelPath(entry),
        cover: this.fileNovelCover(entry, folderCover),
      }))
      .filter(item => item.name.toLowerCase().includes(qLower));

    const pageSize = 40;
    const start = Math.max(pageNo - 1, 0) * pageSize;
    return filtered.slice(start, start + pageSize);
  }

  async parseNovel(
    novelPath: string,
  ): Promise<Plugin.SourceNovel & { totalPages: number }> {
    return { totalPages: 1, ...(await this.parseNovelOnce(novelPath)) };
  }

  // Folder books are paged: each file is one page (volume), downloaded only when opened.
  async parsePage(novelPath: string, page: string): Promise<Plugin.SourcePage> {
    const parsed = this.decodePath(novelPath);
    const idx = Math.max(1, Number(page) || 1) - 1;
    if (parsed.type !== 'folder') {
      if (idx > 0) return { chapters: [] };
      return { chapters: (await this.parseNovelOnce(novelPath)).chapters || [] };
    }
    if (!this.lazyVolumes) {
      if (idx > 0) return { chapters: [] };
      return { chapters: (await this.parseNovelOnce(novelPath)).chapters || [] };
    }
    const { files } = await this.collectFolderFiles(parsed.id);
    const item = files[idx];
    if (!item) return { chapters: [] };
    const { chapters } = await this.expandFolderFile(item);
    chapters.forEach((ch, i) => (ch.chapterNumber = i + 1));
    return { chapters };
  }

  private async parseNovelOnce(
    novelPath: string,
  ): Promise<Plugin.SourceNovel & { totalPages?: number }> {
    const parsed = this.decodePath(novelPath);

    if (parsed.type === 'guide') {
      return {
        path: GUIDE_PATH,
        name: 'Hướng dẫn kết nối Google Drive',
        author: 'Google Drive Plugin',
        status: NovelStatus.Completed,
        summary:
          'Plugin đọc truyện cá nhân lưu trên Google Drive (.txt, .md, .html, Google Docs, .epub, .pdf).\n\n' +
          'CÁCH DÙNG NHANH (Thư mục công khai):\n' +
          '1. Trên Google Drive, tạo 1 thư mục gốc (chứa các thư mục truyện con hoặc các file .epub, .pdf, .txt, Google Docs).\n' +
          '2. Nhấn Chia sẻ thư mục gốc → "Bất kỳ ai có đường liên kết" (Người xem).\n' +
          '3. Dán link thư mục đó vào Cài đặt plugin → "Link hoặc ID thư mục Google Drive gốc" (hoặc dán thẳng link thư mục/file vào bộ lọc / ô tìm kiếm).\n\n' +
          'MỞ RỘNG:\n' +
          '• Nên tạo thêm Google Drive API Key (miễn phí từ Google Cloud Console) để load >50 file và tìm kiếm chuẩn.\n' +
          '• Với Drive riêng tư: nhập OAuth Access Token hoặc Cookie Drive.',
        chapters: [
          {
            name: '1. Hướng dẫn thiết lập chi tiết (Public / API Key / Private)',
            path: GUIDE_PATH,
            chapterNumber: 1,
          },
        ],
      };
    }

    if (parsed.type === 'file') {
      const cleanName = stripFileExtension(parsed.name);
      const { bytes, isHtml } = await this.fetchFileBytes(
        parsed.id,
        parsed.kind,
      );
      const resolvedKind = detectKindByMagicBytes(bytes, parsed.kind);

      if (resolvedKind === 'epub') {
        const epub = await this.getParsedEpub(parsed.id, cleanName, bytes);
        return {
          path: novelPath,
          name: epub.title || cleanName,
          author: epub.author,
          cover: `${SITE}/thumbnail?id=${encodeURIComponent(parsed.id)}&sz=w800`,
          status: NovelStatus.Completed,
          summary: [
            epub.summary,
            `Nguồn: Google Drive EPUB · ${epub.chapters.length} chương`,
          ]
            .filter(Boolean)
            .join('\n\n'),
          chapters: epub.chapters.map((ch, idx) => ({
            name: ch.title,
            path: this.encodeChapterPath(
              parsed.id,
              'epub',
              String(idx),
              ch.title,
            ),
            chapterNumber: idx + 1,
          })),
        };
      }

      if (resolvedKind === 'pdf') {
        let pdf: ParsedPdf;
        try {
          pdf = await this.getParsedPdf(parsed.id, cleanName, bytes);
        } catch (err) {
          // Keep the book page open (and its WebView button) for PDFs without a text layer.
          return {
            path: novelPath,
            name: cleanName,
            cover: `${SITE}/thumbnail?id=${encodeURIComponent(parsed.id)}&sz=w800`,
            status: NovelStatus.Completed,
            summary: `Nguồn: Google Drive PDF · ${(err as Error).message}`,
            chapters: [
              {
                name: 'Không đọc được chữ trong PDF — xem chi tiết',
                path: this.encodeChapterPath(
                  parsed.id,
                  'pdf',
                  'all',
                  cleanName,
                ),
                chapterNumber: 1,
              },
            ],
          };
        }
        return {
          path: novelPath,
          name: cleanName,
          cover: `${SITE}/thumbnail?id=${encodeURIComponent(parsed.id)}&sz=w800`,
          status: NovelStatus.Completed,
          summary: `Nguồn: Google Drive PDF · ${pdf.totalPages} trang (${pdf.chapters.length} phần)`,
          chapters: pdf.chapters.map((ch, idx) => ({
            name: ch.title,
            path: this.encodeChapterPath(
              parsed.id,
              'pdf',
              String(idx),
              ch.title,
            ),
            chapterNumber: idx + 1,
          })),
        };
      }

      if (resolvedKind === 'docx') {
        const docxHtml = extractDocxAsHtml(bytes);
        if (this.splitLongTxt) {
          const sections = await this.getHtmlHeadingChapters(
            parsed.id,
            'docx',
            cleanName,
            docxHtml,
          );
          if (sections.length >= 2) {
            return {
              path: novelPath,
              name: cleanName,
              status: NovelStatus.Completed,
              summary: `Nguồn: Google Drive DOCX · ${sections.length} chương (theo Heading)`,
              chapters: sections.map((sec, idx) => ({
                name: sec.title,
                path: this.encodeChapterPath(
                  parsed.id,
                  'docx',
                  `h${idx}`,
                  sec.title,
                ),
                chapterNumber: idx + 1,
              })),
            };
          }
        }
        return {
          path: novelPath,
          name: cleanName,
          status: NovelStatus.Completed,
          summary: `Nguồn: Google Drive DOCX (${parsed.id})`,
          chapters: [
            {
              name: cleanName,
              path: this.encodeChapterPath(
                parsed.id,
                'docx',
                'all',
                parsed.name,
              ),
              chapterNumber: 1,
            },
          ],
        };
      }

      const raw = utf8Decoder.decode(bytes);
      if (resolvedKind === 'doc' || resolvedKind === 'html' || isHtml) {
        if (this.splitLongTxt) {
          const sections = await this.getHtmlHeadingChapters(
            parsed.id,
            resolvedKind,
            cleanName,
            raw,
          );
          if (sections.length >= 2) {
            return {
              path: novelPath,
              name: cleanName,
              status: NovelStatus.Completed,
              summary: `Nguồn: Google Drive (${parsed.id}) · ${sections.length} chương (theo Heading)`,
              chapters: sections.map((sec, idx) => ({
                name: sec.title,
                path: this.encodeChapterPath(
                  parsed.id,
                  resolvedKind,
                  `h${idx}`,
                  sec.title,
                ),
                chapterNumber: idx + 1,
              })),
            };
          }
        }
        return {
          path: novelPath,
          name: cleanName,
          status: NovelStatus.Completed,
          summary: `Nguồn: Google Drive (${parsed.id})`,
          chapters: [
            {
              name: cleanName,
              path: this.encodeChapterPath(
                parsed.id,
                resolvedKind,
                'all',
                parsed.name,
              ),
              chapterNumber: 1,
            },
          ],
        };
      }

      if (!this.splitLongTxt) {
        return {
          path: novelPath,
          name: cleanName,
          status: NovelStatus.Completed,
          summary: `Nguồn: Google Drive (${parsed.id})`,
          chapters: [
            {
              name: cleanName,
              path: this.encodeChapterPath(
                parsed.id,
                resolvedKind,
                'all',
                parsed.name,
              ),
              chapterNumber: 1,
            },
          ],
        };
      }

      const parts = splitLongTextIntoParts(raw, cleanName);
      this.splitCache.set(parsed.id, parts);
      if (this.splitCache.size > 8) {
        const oldestKey = this.splitCache.keys().next().value;
        if (oldestKey) this.splitCache.delete(oldestKey);
      }

      return {
        path: novelPath,
        name: cleanName,
        status: NovelStatus.Completed,
        summary: `Nguồn: Google Drive (${parsed.id}) · ${parts.length} phần/chương`,
        chapters: parts.map((part, idx) => ({
          name: part.title,
          path: this.encodeChapterPath(
            parsed.id,
            'text',
            String(idx),
            part.title,
          ),
          chapterNumber: idx + 1,
        })),
      };
    }

    const folderId = parsed.id;
    const { entries, files: readableFiles } =
      await this.collectFolderFiles(folderId);

    const coverEntry =
      entries.find(
        e => e.kind === 'image' && /^cover|^folder|^bia/i.test(e.name),
      ) || entries.find(e => e.kind === 'image');
    const cover = coverEntry
      ? `${SITE}/thumbnail?id=${encodeURIComponent(coverEntry.id)}&sz=w800`
      : readableFiles
          .map(f => this.fileNovelCover(f.entry, f.folderCover))
          .find(Boolean);

    if (readableFiles.length === 0) {
      throw new Error(
        'Thư mục này chưa có file đọc được (.epub, .pdf, .docx, Google Docs, .txt, .md, .html).',
      );
    }

    const folderName =
      parsed.type === 'folder' && parsed.name ? parsed.name : `Drive ${folderId}`;

    // Named volumes (DocLN-style dropdown): load every volume now, tag chapters with it.
    if (!this.lazyVolumes && readableFiles.length > 1) {
      const all: Plugin.ChapterItem[] = [];
      let author: string | undefined;
      for (let i = 0; i < readableFiles.length; i += 4) {
        const batch = readableFiles.slice(i, i + 4);
        const results = await Promise.all(batch.map(f => this.expandFolderFile(f)));
        results.forEach((r, k) => {
          const f = batch[k];
          author = author || r.author;
          for (const ch of r.chapters) {
            ch.page = `${f.prefix}${stripFileExtension(f.entry.name)}`;
            ch.chapterNumber = all.length + 1;
            all.push(ch);
          }
        });
      }
      return {
        path: novelPath,
        name: folderName,
        author,
        cover,
        status: NovelStatus.Ongoing,
        summary: `Google Drive · ${readableFiles.length} tập · ${all.length} chương`,
        chapters: all,
        totalPages: 1,
      };
    }

    // Only the first volume is downloaded now; parsePage loads the others on demand.
    const first = await this.expandFolderFile(readableFiles[0]);
    first.chapters.forEach((ch, i) => (ch.chapterNumber = i + 1));
    const volumes = readableFiles.map(
      (f, i) => `${i + 1}. ${f.prefix}${stripFileExtension(f.entry.name)}`,
    );
    const shown = volumes.slice(0, 40).join('\n');
    const more = volumes.length > 40 ? `\n… +${volumes.length - 40}` : '';

    return {
      path: novelPath,
      name:
        parsed.type === 'folder' && parsed.name
          ? parsed.name
          : `Drive ${folderId}`,
      author: first.author,
      cover,
      status: NovelStatus.Ongoing,
      summary:
        readableFiles.length > 1
          ? `Google Drive · ${readableFiles.length} tập (mỗi trang là 1 tập, tải khi mở):\n${shown}${more}`
          : `Google Drive Folder · ${first.chapters.length} chương`,
      chapters: first.chapters,
      totalPages: readableFiles.length,
    };
  }

  // Chapter lists are remembered per file (and plugin version, so parser fixes re-read),
  // making reopening a series fast. Fallback single-entry results are not stored.
  private async expandFolderFile(item: {
    prefix: string;
    entry: DriveEntry;
  }): Promise<{ chapters: Plugin.ChapterItem[]; author?: string }> {
    const key = `vol:${this.version}:${item.entry.id}:${item.entry.modifiedTime || ''}`;
    const saved = storage.get(key) as
      | { chapters: Plugin.ChapterItem[]; author?: string }
      | undefined;
    if (saved && Array.isArray(saved.chapters) && saved.chapters.length > 0) {
      return { chapters: saved.chapters.map(c => ({ ...c })), author: saved.author };
    }
    const result = await this.expandFolderFileUncached(item);
    if (!result.chapters.some(c => c.path.includes(':all:'))) {
      try {
        storage.set(key, result);
      } catch {
        // Storage full or unavailable: just skip remembering.
      }
    }
    return { chapters: result.chapters.map(c => ({ ...c })), author: result.author };
  }

  private async expandFolderFileUncached(item: {
    prefix: string;
    entry: DriveEntry;
  }): Promise<{ chapters: Plugin.ChapterItem[]; author?: string }> {
    const baseTitle = `${item.prefix}${stripFileExtension(item.entry.name)}`;
    const rt = item.entry.modifiedTime || null;
    const out: Plugin.ChapterItem[] = [];
    let author: string | undefined;

    try {
      if (item.entry.kind === 'epub') {
        const epub = await this.getParsedEpub(item.entry.id, baseTitle);
        author = epub.author;
        for (let idx = 0; idx < epub.chapters.length; idx++) {
          const chTitle = epub.chapters[idx].title;
          out.push({
            name: chTitle,
            path: this.encodeChapterPath(
              item.entry.id,
              'epub',
              String(idx),
              chTitle,
            ),
            releaseTime: rt,
          });
        }
        return { chapters: out, author };
      }

      if (item.entry.kind === 'pdf') {
        const pdf = await this.getParsedPdf(item.entry.id, baseTitle);
        for (let idx = 0; idx < pdf.chapters.length; idx++) {
          const chTitle = pdf.chapters[idx].title;
          out.push({
            name: chTitle,
            path: this.encodeChapterPath(
              item.entry.id,
              'pdf',
              String(idx),
              chTitle,
            ),
            releaseTime: rt,
          });
        }
        return { chapters: out, author };
      }

      if (
        this.splitLongTxt &&
        (item.entry.kind === 'doc' ||
          item.entry.kind === 'html' ||
          item.entry.kind === 'docx')
      ) {
        const sections = await this.getHtmlHeadingChapters(
          item.entry.id,
          item.entry.kind,
          baseTitle,
        );
        if (sections.length >= 2) {
          for (let idx = 0; idx < sections.length; idx++) {
            const chTitle = sections[idx].title;
            out.push({
              name: chTitle,
              path: this.encodeChapterPath(
                item.entry.id,
                item.entry.kind,
                `h${idx}`,
                chTitle,
              ),
              releaseTime: rt,
            });
          }
          return { chapters: out, author };
        }
      }
    } catch {
      // Fallback to single file entry if archive unpacking fails
    }

    out.push({
      name: baseTitle,
      path: this.encodeChapterPath(
        item.entry.id,
        item.entry.kind,
        'all',
        baseTitle,
      ),
      releaseTime: rt,
    });
    return { chapters: out, author };
  }


  private async requestTranslation(
    text: string,
    tl: string,
  ): Promise<{ text: string; detectedLang?: string } | null> {
    const url =
      `https://translate.googleapis.com/translate_a/single?client=gtx` +
      `&sl=auto&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;
    try {
      const res = await fetchApi(url, {
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return null;
      const data = (await res.json()) as unknown;
      if (!Array.isArray(data) || !Array.isArray(data[0])) return null;
      const out = (data[0] as unknown[])
        .map(seg =>
          Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : '',
        )
        .join('');
      const detectedLang = typeof data[2] === 'string' ? data[2] : undefined;
      return { text: out, detectedLang };
    } catch {
      return null;
    }
  }

  private async translateHtml(html: string, mode: string): Promise<string> {
    if (mode === 'off') return html;
    const tl = mode === 'auto_vi' ? 'vi' : 'en';
    const skipVi = tl === 'en';
    const $: CheerioAPI = parseHTML(html, null, false);
    if (skipVi && hasVietnameseText($.root().text())) return html;

    const items: { el: ReturnType<typeof $>; text: string }[] = [];
    $('p, h1, h2, h3, h4, h5, h6, li, blockquote').each((_, node) => {
      const el = $(node);
      if (
        el.find('p, h1, h2, h3, h4, h5, h6, li, blockquote, img').length > 0
      ) {
        return;
      }
      const text = el.text().replace(/\s+/g, ' ').trim();
      if (!text) return;
      items.push({ el, text });
    });

    const chunks: (typeof items)[] = [];
    let current: typeof items = [];
    let curLen = 0;
    for (const item of items) {
      if (current.length > 0 && curLen + item.text.length + 1 > 800) {
        chunks.push(current);
        current = [];
        curLen = 0;
      }
      current.push(item);
      curLen += item.text.length + 1;
    }
    if (current.length > 0) chunks.push(current);

    for (let i = 0; i < chunks.length; i += 3) {
      const batch = chunks.slice(i, i + 3);
      await Promise.all(
        batch.map(async chunk => {
          const joined = chunk.map(c => c.text).join('\n');
          const res = await this.requestTranslation(joined, tl);
          if (!res) return;
          const lang = res.detectedLang?.toLowerCase();
          if (lang === tl || (skipVi && lang === 'vi')) return;
          const split = res.text.split('\n');
          if (split.length === chunk.length) {
            for (let k = 0; k < chunk.length; k++) {
              chunk[k].el.text(split[k].trim());
            }
          } else {
            await Promise.all(
              chunk.map(async item => {
                const single = await this.requestTranslation(item.text, tl);
                if (single && single.detectedLang?.toLowerCase() !== tl) {
                  item.el.text(single.text.trim());
                }
              }),
            );
          }
        }),
      );
    }
    return $.html();
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const parsed = this.decodePath(chapterPath);
    if (parsed.type === 'guide') {
      return `<div>
        <h2>Hướng dẫn kết nối Google Drive</h2>
        <p><b>Hỗ trợ định dạng:</b> <code>.epub</code>, <code>.pdf</code> (có lớp chữ text), <code>.txt</code>, <code>.md</code>, <code>.html</code>, và Google Docs.</p>
        <p><b>Cách 1 — Thư mục công khai ("Anyone with the link") — Không cần API Key:</b></p>
        <ul>
          <li>Mở Google Drive → tạo thư mục chứa truyện (mỗi truyện là 1 thư mục con gồm các file chương hoặc chứa trực tiếp file <code>.epub</code>, <code>.pdf</code>, <code>.txt</code>, Google Docs).</li>
          <li>Nhấn <b>Chia sẻ (Share)</b> → đổi quyền truy cập chung thành <b>Bất kỳ ai có đường liên kết (Anyone with the link - Viewer)</b>.</li>
          <li>Copy link thư mục và dán vào <b>Cài đặt plugin → Link hoặc ID thư mục Google Drive gốc</b>.</li>
          <li>Mẹo: Đặt thêm ảnh tên <code>cover.jpg</code> / <code>cover.png</code> trong thư mục con của bộ truyện để plugin tự lấy làm ảnh bìa.</li>
        </ul>
        <p><b>Cách 2 — Thêm Google Drive API Key (Khuyên dùng nếu có trên 50 truyện/chương):</b></p>
        <ul>
          <li>Vào Google Cloud Console → bật <b>Google Drive API</b> → tạo API Key (miễn phí).</li>
          <li>Dán vào <b>Cài đặt plugin → Google Drive API Key</b> để đọc tối đa 1.000 file/trang, sắp xếp theo ngày cập nhật và tìm kiếm chuẩn xác.</li>
        </ul>
        <p><b>Cách 3 — Drive riêng tư (không chia sẻ công khai):</b></p>
        <ul>
          <li>Nhập <b>OAuth Access Token</b> (Bearer token có scope <code>drive.readonly</code>) hoặc dán <b>Cookie</b> đăng nhập Drive trong Cài đặt plugin.</li>
        </ul>
      </div>`;
    }

    if (parsed.type !== 'chapter') {
      throw new Error('Đường dẫn chương Google Drive không hợp lệ.');
    }

    let html = '';
    if (parsed.kind === 'epub') {
      const idx = Number(parsed.part);
      const epub = await this.getParsedEpub(parsed.id, parsed.name);
      const ch = epub.chapters[idx];
      if (!ch) {
        throw new Error('Không tìm thấy chương này trong tệp EPUB.');
      }
      html = epub.getChapterHtml(ch.href);
    } else if (parsed.kind === 'pdf') {
      const idx = Number(parsed.part);
      let pdf: ParsedPdf;
      try {
        pdf = await this.getParsedPdf(parsed.id, parsed.name);
      } catch (err) {
        return `<p>${escapeHtml((err as Error).message)}</p><p><a href="${SITE}/file/d/${encodeURIComponent(parsed.id)}/view">Mở tệp trên Google Drive</a></p>`;
      }
      const ch = pdf.chapters[idx];
      if (!ch) {
        throw new Error('Không tìm thấy phần trang này trong tệp PDF.');
      }
      html = textToHtml(ch.text, false);
    } else if (parsed.part.startsWith('h')) {
      const idx = Number(parsed.part.slice(1));
      const sections = await this.getHtmlHeadingChapters(
        parsed.id,
        parsed.kind,
        parsed.name,
      );
      const sec = sections[idx];
      if (!sec) {
        throw new Error('Không tìm thấy mục Heading này trong tài liệu.');
      }
      html = sec.html;
    } else if (parsed.part !== 'all') {
      const partIdx = Number(parsed.part);
      let parts = this.splitCache.get(parsed.id);
      if (!parts) {
        const { raw } = await this.fetchFileContent(parsed.id, parsed.kind);
        parts = splitLongTextIntoParts(raw, parsed.name);
        this.splitCache.set(parsed.id, parts);
      }
      const chosen = parts[partIdx];
      if (!chosen) {
        throw new Error('Không tìm thấy phần chương đã chia trong tệp Drive.');
      }
      html = textToHtml(chosen.content, /\.md/i.test(parsed.name));
    } else {
      const { raw, isHtml } = await this.fetchFileContent(
        parsed.id,
        parsed.kind,
      );
      if (isHtml) {
        const $ = parseHTML(raw);
        $('script, style').remove();
        html = ($('body').html() || raw).trim();
      } else {
        html = textToHtml(raw, /\.md/i.test(parsed.name));
      }
    }

    if (this.translateMode !== 'off') {
      html = await this.translateHtml(html, this.translateMode);
    }

    return `<div>${html}</div>`;
  }

  resolveUrl(path: string): string {
    const parsed = this.decodePath(path);
    if (parsed.type === 'guide') return `${SITE}/`;
    if (parsed.type === 'folder') return `${SITE}/drive/folders/${parsed.id}`;
    if (parsed.kind === 'doc') {
      return `https://docs.google.com/document/d/${parsed.id}/edit`;
    }
    return `${SITE}/file/d/${parsed.id}/view`;
  }
}

export default new GoogleDrivePlugin();
