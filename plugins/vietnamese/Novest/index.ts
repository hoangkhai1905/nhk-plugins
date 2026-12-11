import { fetchApi, fetchText } from '@libs/fetch';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';
import { load as loadCheerio } from 'cheerio';

import { Plugin } from '@/types/plugin';

import filters from './filters';
import {
  resolvePresetOrFilters,
  resolveSavedSearchCommand,
  SAVED_SEARCH_SETTINGS,
} from './presets';

const SITE = 'https://novest.me';

type NovestListItem = {
  id?: number;
  title?: string;
  slug?: string;
  coverImage?: string | null;
};

type NovestChapterEntry = {
  id?: number;
  title?: string;
  slug?: string;
  order?: number;
  publishedAt?: string | null;
  createdAt?: string | null;
  isLocked?: boolean;
  price?: number;
};

type NovestVolumeEntry = {
  id?: number;
  title?: string;
  chapters?: NovestChapterEntry[];
};

type NovestCommentEntry = {
  content?: string;
  createdAt?: string;
  score?: number;
  user?: {
    nickname?: string | null;
    name?: string | null;
    username?: string | null;
  };
};

function encodeHtmlEntities(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripHtml(raw: string): string {
  return loadCheerio(raw).text().replace(/\s+/g, ' ').trim();
}

function extractNextFlight(html: string): string {
  const push = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  let flight = '';
  let match: RegExpExecArray | null;
  while ((match = push.exec(html))) {
    try {
      flight += JSON.parse(`"${match[1]}"`) as string;
    } catch {
      // Skip malformed flight chunk
    }
  }
  return flight;
}

function extractJsonArrayAfterKey<T>(text: string, key: string): T[] | null {
  const marker = `"${key}":`;
  const startKey = text.indexOf(marker);
  if (startKey === -1) return null;
  const openIdx = text.indexOf('[', startKey + marker.length);
  if (openIdx === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(openIdx, i + 1));
          return Array.isArray(parsed) ? (parsed as T[]) : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function normalizeIsoDate(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.startsWith('$D') ? raw.slice(2) : raw;
  const parsed = Date.parse(cleaned);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

function parseNovestStatus(raw?: string): string {
  const normalized = (raw || '').toLowerCase();
  if (
    normalized.includes('completed') ||
    normalized.includes('hoàn thành') ||
    normalized.includes('đã hoàn')
  ) {
    return NovelStatus.Completed;
  }
  if (normalized.includes('hiatus') || normalized.includes('tạm ngưng')) {
    return NovelStatus.OnHiatus;
  }
  if (
    normalized.includes('ongoing') ||
    normalized.includes('đang ra') ||
    normalized.includes('đang tiến hành')
  ) {
    return NovelStatus.Ongoing;
  }
  return NovelStatus.Unknown;
}

class NovestPlugin implements Plugin.PluginBase {
  id = 'novest.me';
  name = 'Novest';
  icon = 'icon.png';
  site = SITE;
  version = '1.0.1';
  filters = filters;

  pluginSettings: Plugin.PluginSettings = {
    showRatingInSummary: {
      value: true,
      label: 'Hiển thị số sao, đánh giá & bình luận nổi bật trong mô tả',
      type: 'Switch',
    },
    showChapterComments: {
      value: false,
      label: 'Hiển thị bình luận ở cuối chương (khi đang đọc)',
      type: 'Switch',
    },
    ...SAVED_SEARCH_SETTINGS,
  };

  private get showRatingInSummary(): boolean {
    const val = storage.get('showRatingInSummary');
    return val === undefined || val === null ? true : Boolean(val);
  }

  private get showChapterComments(): boolean {
    return Boolean(storage.get('showChapterComments'));
  }

  private resolveCover(raw?: string | null): string | undefined {
    const val = (raw || '').trim();
    if (!val) return undefined;
    if (/^https?:\/\//i.test(val)) return val;
    return `${this.site}${val.startsWith('/') ? '' : '/'}${val}`;
  }

  private mapItems(items: NovestListItem[]): Plugin.NovelItem[] {
    const result: Plugin.NovelItem[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const slug = item?.slug?.trim();
      const title = item?.title?.trim();
      if (!slug || !title) continue;
      const path = `/truyen/${slug}`;
      if (seen.has(path)) continue;
      seen.add(path);
      result.push({
        name: title,
        path,
        cover: this.resolveCover(item.coverImage),
      });
    }
    return result;
  }

  private async fetchLibrary(pageNo: number): Promise<Plugin.NovelItem[]> {
    const params = new URLSearchParams({
      page: String(pageNo),
      limit: '20',
    });
    const res = await fetchApi(`${this.site}/api/library?${params}`, {
      headers: { Accept: 'application/json', Referer: `${this.site}/` },
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        'Bạn chưa đăng nhập Novest. Hãy mở WebView của nguồn để đăng nhập trước.',
      );
    }
    if (!res.ok) {
      throw new Error(`Novest /api/library -> HTTP ${res.status}`);
    }
    const json = (await res.json().catch(() => null)) as {
      data?: { items?: NovestListItem[] } | NovestListItem[];
    } | null;
    const items = Array.isArray(json?.data)
      ? json.data
      : Array.isArray(json?.data?.items)
        ? json.data.items
        : [];
    return this.mapItems(items);
  }

  async popularNovels(
    pageNo: number,
    {
      filters: rawFilters,
      showLatestNovels,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const resolved = resolvePresetOrFilters(
      pageNo,
      rawFilters,
      showLatestNovels,
    );
    if (resolved.kind === 'search') {
      return this.searchNovels(resolved.query, pageNo);
    }

    const activeFilters = resolved.filters;
    if (activeFilters?.source?.value === 'library') {
      return this.fetchLibrary(pageNo);
    }

    const params = new URLSearchParams({
      page: String(pageNo),
      limit: '20',
      sort: showLatestNovels
        ? 'updated'
        : activeFilters?.sort?.value || 'updated',
    });
    if (activeFilters?.status?.value) {
      params.set('status', activeFilters.status.value);
    }
    if (activeFilters?.paymentStatus?.value) {
      params.set('paymentStatus', activeFilters.paymentStatus.value);
    }
    if (activeFilters?.genres?.value?.length) {
      params.set('genres', activeFilters.genres.value.join(','));
    }

    const res = await fetchApi(`${this.site}/api/search?${params.toString()}`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`Novest /api/search -> HTTP ${res.status}`);
    }
    const json = (await res.json().catch(() => null)) as {
      data?: { items?: NovestListItem[] };
    } | null;
    return this.mapItems(json?.data?.items || []);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const q = resolveSavedSearchCommand(searchTerm, pageNo);
    if (!q) return [];
    const params = new URLSearchParams({
      q,
      page: String(pageNo),
      limit: '20',
    });
    const res = await fetchApi(`${this.site}/api/search?${params.toString()}`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`Novest /api/search -> HTTP ${res.status}`);
    }
    const json = (await res.json().catch(() => null)) as {
      data?: { items?: NovestListItem[] };
    } | null;
    return this.mapItems(json?.data?.items || []);
  }

  private async fetchComments(
    novelId: number,
    chapterId?: number,
    limit = 5,
  ): Promise<NovestCommentEntry[]> {
    const params = new URLSearchParams({
      novelId: String(novelId),
      page: '1',
      limit: String(limit),
    });
    if (chapterId != null) params.set('chapterId', String(chapterId));

    try {
      const res = await fetchApi(
        `${this.site}/api/comments?${params.toString()}`,
        { headers: { Accept: 'application/json' } },
      );
      if (!res.ok) return [];
      const json = (await res.json().catch(() => null)) as {
        data?: { items?: NovestCommentEntry[] };
      } | null;
      return Array.isArray(json?.data?.items) ? json.data.items : [];
    } catch {
      return [];
    }
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = novelPath.startsWith('/') ? novelPath : `/${novelPath}`;
    const slug = cleanPath.replace(/^\/truyen\//, '').replace(/\/+$/, '');
    const html = await fetchText(`${this.site}/truyen/${slug}`);
    if (!html) {
      throw new Error('Không thể tải trang truyện trên Novest.');
    }

    const $ = loadCheerio(html);
    const flight = extractNextFlight(html);

    let ldData: {
      name?: string;
      author?: { name?: string } | { name?: string }[];
      description?: string;
      image?: string;
      genre?: string[];
      aggregateRating?: {
        ratingValue?: string | number;
        ratingCount?: string | number;
      };
    } | null = null;

    $('script[type="application/ld+json"]').each((_, el) => {
      if (ldData) return;
      try {
        const parsed = JSON.parse($(el).text());
        if (
          parsed &&
          typeof parsed === 'object' &&
          parsed['@type'] === 'Book'
        ) {
          ldData = parsed;
        }
      } catch {
        // Ignore non-Book JSON-LD blocks
      }
    });

    const ldObj = ldData as {
      name?: string;
      author?: { name?: string } | { name?: string }[];
      description?: string;
      image?: string;
      genre?: string[];
      aggregateRating?: {
        ratingValue?: string | number;
        ratingCount?: string | number;
      };
    } | null;

    const ldAuthor = Array.isArray(ldObj?.author)
      ? ldObj.author
          .map(a => a?.name)
          .filter(Boolean)
          .join(', ')
      : ldObj?.author?.name;

    const name =
      ldObj?.name?.trim() ||
      $('h1').first().text().trim() ||
      $('meta[property="og:title"]').attr('content')?.split('|')[0]?.trim() ||
      slug;

    const cover =
      this.resolveCover(ldObj?.image) ||
      this.resolveCover($('meta[property="og:image"]').attr('content'));

    const genres = Array.isArray(ldObj?.genre) ? ldObj.genre.join(',') : '';

    const flightDescMatch = flight.match(/"description":"((?:[^"\\]|\\.)*)"/);
    let fullDescription = '';
    if (flightDescMatch?.[1]) {
      try {
        fullDescription = JSON.parse(`"${flightDescMatch[1]}"`) as string;
      } catch {
        fullDescription = '';
      }
    }
    const baseSummary = (
      fullDescription ||
      ldObj?.description ||
      $('meta[name="description"]').attr('content') ||
      ''
    ).trim();

    const statusMatch = flight.match(/"status":"(ONGOING|COMPLETED|HIATUS)"/);
    const status = parseNovestStatus(statusMatch?.[1] || $.text());

    const chapters: Plugin.ChapterItem[] = [];
    const seenPaths = new Set<string>();
    const volumes = extractJsonArrayAfterKey<NovestVolumeEntry>(
      flight,
      'initialVolumes',
    );

    if (volumes && volumes.length > 0) {
      let runningIndex = 0;
      for (const vol of volumes) {
        const volName = vol?.title?.trim();
        for (const ch of vol?.chapters || []) {
          if (!ch?.slug) continue;
          const chapterPath = `/truyen/${slug}/${ch.slug}`;
          if (seenPaths.has(chapterPath)) continue;
          seenPaths.add(chapterPath);
          runningIndex += 1;
          const lockedPrefix = ch.isLocked || (ch.price ?? 0) > 0 ? '🔒 ' : '';
          chapters.push({
            name: `${lockedPrefix}${ch.title?.trim() || `Chương ${runningIndex}`}`,
            path: chapterPath,
            chapterNumber:
              typeof ch.order === 'number' && ch.order > 0
                ? ch.order
                : runningIndex,
            releaseTime: normalizeIsoDate(ch.publishedAt || ch.createdAt),
            ...(volName ? { page: volName } : {}),
          });
        }
      }
    }

    if (chapters.length === 0) {
      $('a.group\\/chapter[href^="/truyen/"]').each((idx, el) => {
        const href = $(el).attr('href') || '';
        if (
          !href ||
          href.endsWith('/danh-gia') ||
          href.endsWith('/binh-luan')
        ) {
          return;
        }
        const path = href.split('?')[0];
        if (seenPaths.has(path)) return;
        seenPaths.add(path);
        const title =
          $(el).attr('title')?.trim() ||
          $(el).find('span').first().text().trim();
        if (!title) return;
        chapters.push({
          name: title,
          path,
          chapterNumber: idx + 1,
        });
      });
    }

    let summary = baseSummary;
    if (this.showRatingInSummary) {
      const infoLines: string[] = [];
      const avgRaw =
        ldObj?.aggregateRating?.ratingValue ??
        flight.match(/"averageRating":"?([\d.]+)"?/)?.[1];
      const countRaw =
        ldObj?.aggregateRating?.ratingCount ??
        flight.match(/"totalCount":(\d+)/)?.[1];
      if (avgRaw != null && Number(avgRaw) > 0) {
        const countLabel =
          countRaw != null && Number(countRaw) > 0
            ? ` (${countRaw} đánh giá)`
            : '';
        infoLines.push(
          `⭐ Đánh giá: ${Number(avgRaw).toFixed(1)}/5${countLabel}`,
        );
      }

      const viewsMatch = flight.match(/"viewCount":(\d+)/);
      if (viewsMatch?.[1]) {
        infoLines.push(
          `👁️ Lượt xem: ${Number(viewsMatch[1]).toLocaleString('vi-VN')}`,
        );
      }

      const novelIdMatch = flight.match(/"novelId":(\d+)/);
      if (novelIdMatch?.[1]) {
        const comments = await this.fetchComments(
          Number(novelIdMatch[1]),
          undefined,
          5,
        );
        if (comments.length > 0) {
          infoLines.push('💬 Bình luận nổi bật:');
          for (const c of comments) {
            const authorName =
              c.user?.nickname || c.user?.name || c.user?.username || 'Độc giả';
            const body = stripHtml(c.content || '').slice(0, 180);
            if (body) infoLines.push(`• ${authorName}: ${body}`);
          }
        }
      }

      if (infoLines.length > 0) {
        summary = [baseSummary, `───────\n${infoLines.join('\n')}`]
          .filter(Boolean)
          .join('\n\n');
      }
    }

    return {
      name,
      path: `/truyen/${slug}`,
      cover,
      author: ldAuthor || undefined,
      genres,
      status,
      summary,
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const cleanPath = chapterPath.startsWith('/')
      ? chapterPath
      : `/${chapterPath}`;
    const html = await fetchText(`${this.site}${cleanPath}`);
    if (!html) {
      throw new Error('Không thể tải nội dung chương trên Novest.');
    }

    const $ = loadCheerio(html);
    const article = $('article.prose, article').first();
    article.find('script, style, button').remove();
    const contentHtml = article.html()?.trim() || '';

    if (!contentHtml) {
      throw new Error(
        'Chương này trống, yêu cầu đăng nhập hoặc cần mở khóa VIP trên Novest WebView.',
      );
    }

    const title = $('h1').first().text().trim();
    let result = `${title ? `<h2>${encodeHtmlEntities(title)}</h2>\n` : ''}${contentHtml}`;

    if (this.showChapterComments) {
      const flight = extractNextFlight(html);
      const novelIdMatch = flight.match(/"novelId":(\d+)/);
      const chapterIdMatch = flight.match(/"chapterId":(\d+)/);
      if (novelIdMatch?.[1] && chapterIdMatch?.[1]) {
        const comments = await this.fetchComments(
          Number(novelIdMatch[1]),
          Number(chapterIdMatch[1]),
          5,
        );
        if (comments.length > 0) {
          const itemsHtml = comments
            .map(c => {
              const author = encodeHtmlEntities(
                c.user?.nickname ||
                  c.user?.name ||
                  c.user?.username ||
                  'Độc giả',
              );
              const body = encodeHtmlEntities(stripHtml(c.content || ''));
              return body ? `<p><strong>${author}</strong>: ${body}</p>` : '';
            })
            .filter(Boolean)
            .join('\n');
          if (itemsHtml) {
            result += `\n<hr />\n<blockquote><h4>Bình luận chương (${comments.length})</h4>\n${itemsHtml}\n</blockquote>`;
          }
        }
      }
    }

    return result;
  }

  resolveUrl(path: string): string {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    return `${this.site}${cleanPath}`;
  }
}

export default new NovestPlugin();
