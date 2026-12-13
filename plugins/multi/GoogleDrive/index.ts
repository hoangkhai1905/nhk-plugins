import { fetchApi } from '@libs/fetch';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';
import { CheerioAPI, load as parseHTML } from 'cheerio';

import { Plugin } from '@/types/plugin';

import { type ParsedEpub,parseEpubArchive } from './epub';
import filters from './filters';
import { type ParsedPdf,parsePdfDocument } from './pdf';
import {
  resolvePresetOrFilters,
  resolveSavedSearchCommand,
  SAVED_SEARCH_SETTINGS,
} from './presets';

const SITE = 'https://drive.google.com';
const API_BASE = 'https://www.googleapis.com/drive/v3';
const GUIDE_PATH = '__setup_guide__';

type DriveEntryKind =
  | 'folder'
  | 'doc'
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
  | { type: 'chapter'; id: string; kind: DriveEntryKind; part: string; name: string };

const IMAGE_RE = /\.(?:jpe?g|png|webp|gif|bmp)$/i;
const HTML_RE = /\.(?:html?|xhtml)$/i;
const TEXT_RE = /\.(?:txt|md|markdown|text|log|srt)$/i;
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
  if (mimeType === 'application/epub+zip' || EPUB_RE.test(name)) return 'epub';
  if (mimeType === 'application/pdf' || PDF_RE.test(name)) return 'pdf';
  if (mimeType?.startsWith('image/') || IMAGE_RE.test(name)) return 'image';
  if (mimeType === 'text/html' || HTML_RE.test(name)) return 'html';
  if (mimeType?.startsWith('text/') || TEXT_RE.test(name)) return 'text';
  return 'other';
}

function stripFileExtension(name: string): string {
  return (
    name.replace(/\.(?:txt|md|markdown|html?|xhtml|epub|pdf)$/i, '').trim() ||
    name
  );
}

function detectKindByMagicBytes(
  bytes: Uint8Array,
  hint: DriveEntryKind,
): DriveEntryKind {
  if (hint === 'doc' || hint === 'html') return hint;
  if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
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

function parseDriveUrlOrId(
  input: string,
): { kind: 'folder' | 'doc' | 'file' | 'unknown'; id: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const folderMatch = trimmed.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (folderMatch) return { kind: 'folder', id: folderMatch[1] };

  const docMatch = trimmed.match(/docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]{10,})/);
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
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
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
        h + 1 < headingIndices.length ? headingIndices[h + 1].idx : lines.length;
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
  return parts.length > 0 ? parts : [{ title: titleFallback, content: normalized }];
}

class GoogleDrivePlugin implements Plugin.PluginBase {
  id = 'google.drive';
  name = 'Google Drive';
  icon = 'icon.png';
  site = SITE;
  version = '1.1.0';
  filters = filters;

  private splitCache = new Map<string, { title: string; content: string }[]>();
  private epubCache = new Map<string, ParsedEpub>();
  private pdfCache = new Map<string, ParsedPdf>();

  pluginSettings: Plugin.PluginSettings = {
    rootFolderUrl: {
      value: '',
      label: 'Link hoặc ID thư mục Google Drive gốc (Chia sẻ: Anyone with the link)',
      type: 'Text',
    },
    apiKey: {
      value: '',
      label: 'Google Drive API Key (tùy chọn — tải nhanh >50 file & tìm kiếm chuẩn)',
      type: 'Text',
    },
    accessToken: {
      value: '',
      label: 'OAuth Access Token (tùy chọn — đọc Drive riêng tư)',
      type: 'Text',
    },
    cookie: {
      value: '',
      label: 'Cookie Drive thủ công (tùy chọn — dùng nếu đã đăng nhập trình duyệt)',
      type: 'Text',
    },
    splitLongTxt: {
      value: true,
      label: 'Tự chia file .txt/.md dài thành nhiều chương',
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

  private async listFolder(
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

    if (kind === 'doc') {
      const url = accessToken
        ? `${API_BASE}/files/${encodeURIComponent(id)}/export?mimeType=text%2Fhtml`
        : `https://docs.google.com/document/d/${encodeURIComponent(id)}/export?format=html`;
      const res = await fetchApi(url, { headers: this.buildHeaders() });
      if (!res.ok) {
        throw new Error(
          `Không thể xuất Google Doc (HTTP ${res.status}). Kiểm tra quyền chia sẻ hoặc Access Token.`,
        );
      }
      return {
        bytes: new Uint8Array(await res.arrayBuffer()),
        isHtml: true,
      };
    }

    if (accessToken || apiKey) {
      const url = new URL(`${API_BASE}/files/${encodeURIComponent(id)}`);
      url.searchParams.set('alt', 'media');
      url.searchParams.set('supportsAllDrives', 'true');
      if (apiKey && !accessToken) url.searchParams.set('key', apiKey);
      const res = await fetchApi(url.toString(), {
        headers: this.buildHeaders(),
      });
      if (!res.ok) {
        throw new Error(`Không thể tải file từ Drive API (HTTP ${res.status}).`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      return {
        bytes,
        isHtml:
          kind === 'html' ||
          (res.headers.get('content-type') || '').includes('text/html'),
      };
    }

    const downloadUrl = `${SITE}/uc?export=download&id=${encodeURIComponent(id)}`;
    let res = await fetchApi(downloadUrl, { headers: this.buildHeaders() });
    let bytes = new Uint8Array(await res.arrayBuffer());

    // Handle Google Drive large-file confirmation interstitial
    const ctype = (res.headers.get('content-type') || '').toLowerCase();
    if (res.ok && ctype.includes('text/html')) {
      const headText = utf8Decoder.decode(bytes.subarray(0, 65536));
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
          res = await fetchApi(confirmUrl.toString(), {
            headers: this.buildHeaders(),
          });
          bytes = new Uint8Array(await res.arrayBuffer());
        } else {
          const direct =
            `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
          res = await fetchApi(direct, { headers: this.buildHeaders() });
          bytes = new Uint8Array(await res.arrayBuffer());
        }
      }
    }

    if (!res.ok) {
      throw new Error(
        `Không thể tải tệp Google Drive (HTTP ${res.status}). Kiểm tra tệp đã chia sẻ công khai chưa.`,
      );
    }

    const finalType = (res.headers.get('content-type') || '').toLowerCase();
    const preview = finalType.includes('text/html')
      ? utf8Decoder.decode(bytes.subarray(0, 4096))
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
      bytes,
      isHtml: kind === 'html',
    };
  }

  private async fetchFileContent(
    id: string,
    kind: DriveEntryKind,
  ): Promise<{ raw: string; isHtml: boolean }> {
    const { bytes, isHtml } = await this.fetchFileBytes(id, kind);
    return {
      raw: utf8Decoder.decode(bytes),
      isHtml,
    };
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
    const parsed = parseEpubArchive(bytes, fallbackName);
    this.epubCache.set(id, parsed);
    if (this.epubCache.size > 2) {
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
    if (this.pdfCache.size > 2) {
      const oldestKey = this.pdfCache.keys().next().value;
      if (oldestKey) this.pdfCache.delete(oldestKey);
    }
    return parsed;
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

    const entries = await this.listFolder(parsed.id, undefined, sortBy);
    const novels: Plugin.NovelItem[] = [];

    for (const entry of entries) {
      if (entry.kind === 'image' || entry.kind === 'other') continue;
      if (itemType === 'folders' && entry.kind !== 'folder') continue;
      if (itemType === 'files' && entry.kind === 'folder') continue;

      novels.push({
        name:
          entry.kind === 'folder'
            ? entry.name
            : stripFileExtension(entry.name),
        path: this.encodeNovelPath(entry),
      });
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
        const entries = await this.listFolder(direct.id);
        if (entries.length > 0) {
          return entries
            .filter(e => e.kind !== 'image' && e.kind !== 'other')
            .map(e => ({
              name: e.kind === 'folder' ? e.name : stripFileExtension(e.name),
              path: this.encodeNovelPath(e),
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

    const entries = await this.listFolder(parsedRoot.id, query);
    const filtered = entries
      .filter(e => e.kind !== 'image' && e.kind !== 'other')
      .map(e => ({
        name: e.kind === 'folder' ? e.name : stripFileExtension(e.name),
        path: this.encodeNovelPath(e),
      }));

    const pageSize = 40;
    const start = Math.max(pageNo - 1, 0) * pageSize;
    return filtered.slice(start, start + pageSize);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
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
      const { bytes, isHtml } = await this.fetchFileBytes(parsed.id, parsed.kind);
      const resolvedKind = detectKindByMagicBytes(bytes, parsed.kind);

      if (resolvedKind === 'epub') {
        const epub = await this.getParsedEpub(parsed.id, cleanName, bytes);
        return {
          path: novelPath,
          name: epub.title || cleanName,
          author: epub.author,
          cover: `${SITE}/thumbnail?id=${encodeURIComponent(parsed.id)}&sz=w800`,
          status: NovelStatus.Completed,
          summary:
            [epub.summary, `Nguồn: Google Drive EPUB · ${epub.chapters.length} chương`]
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
        const pdf = await this.getParsedPdf(parsed.id, cleanName, bytes);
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

      const raw = utf8Decoder.decode(bytes);
      if (isHtml || resolvedKind === 'html' || !this.splitLongTxt) {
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
      if (this.splitCache.size > 3) {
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

    const folderId = parsed.type === 'folder' ? parsed.id : parsed.id;
    const entries = await this.listFolder(folderId);

    const coverEntry =
      entries.find(
        e => e.kind === 'image' && /^cover|^folder|^bia/i.test(e.name),
      ) || entries.find(e => e.kind === 'image');
    const cover = coverEntry
      ? `${SITE}/thumbnail?id=${encodeURIComponent(coverEntry.id)}&sz=w800`
      : undefined;

    const readableFiles: { prefix: string; entry: DriveEntry }[] = [];
    for (const entry of entries) {
      if (entry.kind === 'folder') {
        const subEntries = await this.listFolder(entry.id);
        for (const sub of subEntries) {
          if (sub.kind !== 'folder' && sub.kind !== 'image' && sub.kind !== 'other') {
            readableFiles.push({ prefix: `[${entry.name}] `, entry: sub });
          }
        }
      } else if (entry.kind !== 'image' && entry.kind !== 'other') {
        readableFiles.push({ prefix: '', entry });
      }
    }

    if (readableFiles.length === 0) {
      throw new Error(
        'Thư mục này chưa có file đọc được (.txt, .md, .html, Google Docs, .epub, .pdf).',
      );
    }

    const chapters: Plugin.ChapterItem[] = [];
    const multipleFiles = readableFiles.length > 1;
    let folderSummary = `Google Drive Folder (${folderId})`;
    let folderAuthor: string | undefined;

    for (const item of readableFiles) {
      const baseTitle = `${item.prefix}${stripFileExtension(item.entry.name)}`;
      if (item.entry.kind === 'epub') {
        const epub = await this.getParsedEpub(item.entry.id, baseTitle);
        if (!folderAuthor && epub.author) folderAuthor = epub.author;
        for (let idx = 0; idx < epub.chapters.length; idx++) {
          const chTitle = multipleFiles
            ? `[${baseTitle}] ${epub.chapters[idx].title}`
            : epub.chapters[idx].title;
          chapters.push({
            name: chTitle,
            path: this.encodeChapterPath(
              item.entry.id,
              'epub',
              String(idx),
              chTitle,
            ),
            chapterNumber: chapters.length + 1,
            releaseTime: item.entry.modifiedTime || null,
          });
        }
      } else if (item.entry.kind === 'pdf') {
        const pdf = await this.getParsedPdf(item.entry.id, baseTitle);
        for (let idx = 0; idx < pdf.chapters.length; idx++) {
          const chTitle = multipleFiles
            ? `[${baseTitle}] ${pdf.chapters[idx].title}`
            : pdf.chapters[idx].title;
          chapters.push({
            name: chTitle,
            path: this.encodeChapterPath(
              item.entry.id,
              'pdf',
              String(idx),
              chTitle,
            ),
            chapterNumber: chapters.length + 1,
            releaseTime: item.entry.modifiedTime || null,
          });
        }
      } else {
        chapters.push({
          name: baseTitle,
          path: this.encodeChapterPath(
            item.entry.id,
            item.entry.kind,
            'all',
            baseTitle,
          ),
          chapterNumber: chapters.length + 1,
          releaseTime: item.entry.modifiedTime || null,
        });
      }
    }

    folderSummary += ` · ${chapters.length} chương`;
    return {
      path: novelPath,
      name:
        parsed.type === 'folder' && parsed.name
          ? parsed.name
          : `Drive ${folderId}`,
      author: folderAuthor,
      cover,
      status: NovelStatus.Ongoing,
      summary: folderSummary,
      chapters,
    };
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
      if (el.find('p, h1, h2, h3, h4, h5, h6, li, blockquote, img').length > 0) {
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
      const pdf = await this.getParsedPdf(parsed.id, parsed.name);
      const ch = pdf.chapters[idx];
      if (!ch) {
        throw new Error('Không tìm thấy phần trang này trong tệp PDF.');
      }
      html = textToHtml(ch.text, false);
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
      const { raw, isHtml } = await this.fetchFileContent(parsed.id, parsed.kind);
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
