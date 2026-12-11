import { fetchApi } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';
import { load as loadCheerio } from 'cheerio';

import { Plugin } from '@/types/plugin';

function encodeHtmlEntities(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

type TieuThuyetMangStory = {
  slug?: string;
  title?: string;
  coverUrl?: string;
};

type TieuThuyetMangSearchResponse = {
  stories?: TieuThuyetMangStory[];
};

class TieuThuyetMangPlugin implements Plugin.PluginBase {
  id = 'tieuthuyetmang.com';
  name = 'Tiểu Thuyết Mạng';
  icon = 'icon.png';
  site = 'https://tieuthuyetmang.com';
  version = '1.1.4';

  pluginSettings: Plugin.PluginSettings = {
    showRatingInSummary: {
      value: true,
      label: 'Hiện đánh giá & lượt xem trong tóm tắt',
      type: 'Switch',
    },
  };

  get showRatingInSummary(): boolean {
    return storage.get('showRatingInSummary') !== false;
  }

  imageRequestInit: Plugin.ImageRequestInit = {
    headers: {
      Referer: this.site,
    },
  };

  private requestHeaders(): Record<string, string> {
    return {
      Cookie: 'site_access_gate=1',
      Referer: this.site,
    };
  }

  private normalizeCoverUrl(rawUrl?: string): string | undefined {
    if (!rawUrl) {
      return undefined;
    }

    try {
      const url = new URL(rawUrl, this.site);
      if (url.pathname.startsWith('/_next/image')) {
        const encodedOriginal = url.searchParams.get('url');
        if (encodedOriginal) {
          return new URL(
            decodeURIComponent(encodedOriginal),
            this.site,
          ).toString();
        }
      }
      return url.toString();
    } catch {
      return rawUrl;
    }
  }

  private normalizeNovelPath(rawPath: string): string {
    if (!rawPath) {
      return rawPath;
    }

    try {
      const url = new URL(rawPath, this.site);
      url.pathname = url.pathname.replace(/\/nghe\/\d+\/?$/, '');
      return url.pathname;
    } catch {
      return rawPath;
    }
  }

  private normalizeStatus(statusText: string): string {
    const status = statusText.toLowerCase();

    if (status.includes('hoàn')) {
      return NovelStatus.Completed;
    }
    if (status.includes('tạm')) {
      return NovelStatus.OnHiatus;
    }
    if (status.includes('đang') || status.includes('tiến hành')) {
      return NovelStatus.Ongoing;
    }

    return NovelStatus.Unknown;
  }

  private normalizeEscapedJson(text: string): string {
    return text
      .replace(/\\"/g, '"')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\\/g, '\\');
  }

  private parseChaptersFromHtml(
    html: string,
    novelPath: string,
  ): Plugin.ChapterItem[] {
    const escapedMatch = html.match(
      /\\"chapters\\":\[(.*?)\],\\"contentDescription\\"/s,
    );
    const plainMatch = html.match(/"chapters":\[(.*?)\],"contentDescription"/s);

    let rawArray = null;
    if (escapedMatch?.[1]) {
      rawArray = `[${this.normalizeEscapedJson(escapedMatch[1])}]`;
    } else if (plainMatch?.[1]) {
      rawArray = `[${plainMatch[1]}]`;
    }

    if (!rawArray) return [];

    let chapters: any[];
    try {
      chapters = JSON.parse(rawArray);
    } catch {
      return [];
    }

    return chapters
      .map(c => ({
        chapterNumber: c.chapterNumber,
        name: `${c.isLocked ? '🔒 ' : '📖 '}Chương ${c.chapterNumber}: ${c.title}`,
        path: `${novelPath}/doc/${c.chapterNumber}`,
      }))
      .sort((a, b) => a.chapterNumber - b.chapterNumber);
  }

  private async fetchUserCardsFromPage(
    pagePath: string,
  ): Promise<Plugin.NovelItem[]> {
    const res = await fetchApi(`${this.site}${pagePath}`, {
      headers: this.requestHeaders(),
    });
    if (!res.ok || (res.url || '').includes('/dang-nhap')) {
      return [];
    }
    const html = await res.text();
    const $ = loadCheerio(html);
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();

    $('a[href*="/truyen/"]').each((_, el) => {
      const link = $(el);
      const rawHref = link.attr('href') || '';
      if (rawHref.includes('/doc/') || rawHref.includes('/nghe/')) return;
      const path = this.normalizeNovelPath(rawHref).replace(/\/+$/, '');
      if (!/^\/truyen\/[^/?#]+$/.test(path) || seen.has(path)) return;

      const scope = link.closest('article, li, div');
      const title =
        scope.find('h3, h2').first().text().trim() ||
        link.attr('title')?.trim() ||
        link.text().replace(/\s+/g, ' ').trim();
      if (!title) return;

      seen.add(path);
      const rawCover =
        scope.find('img').first().attr('src') ||
        scope.find('img').first().attr('data-src') ||
        '';
      novels.push({
        name: title,
        path,
        cover: this.normalizeCoverUrl(rawCover),
      });
    });

    return novels;
  }

  private async fetchUserCollection(
    mode: 'favorites' | 'history',
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const sessionRes = await fetchApi(`${this.site}/api/auth/session`, {
      headers: { Accept: 'application/json' },
    });
    const session = (await sessionRes.json().catch(() => null)) as {
      user?: { id?: string | number };
    } | null;
    if (!session?.user?.id) {
      throw new Error(
        'Bạn chưa đăng nhập Tiểu Thuyết Mạng. Hãy mở WebView của nguồn để đăng nhập trước.',
      );
    }

    type Entry = {
      slug?: string;
      storySlug?: string;
      title?: string;
      coverUrl?: string;
      story?: TieuThuyetMangStory;
    };

    const mapEntries = (entries: Entry[]): Plugin.NovelItem[] => {
      const items: Plugin.NovelItem[] = [];
      const seen = new Set<string>();
      for (const entry of entries) {
        const story = entry?.story;
        const slug = (
          story?.slug ||
          entry?.slug ||
          entry?.storySlug ||
          ''
        ).trim();
        const title = (story?.title || entry?.title || '').trim();
        if (!slug || !title) continue;
        const path = `/truyen/${slug}`;
        if (seen.has(path)) continue;
        seen.add(path);
        items.push({
          name: title,
          path,
          cover: this.normalizeCoverUrl(story?.coverUrl || entry?.coverUrl),
        });
      }
      return items;
    };

    if (mode === 'favorites') {
      if (pageNo > 1) return [];
      const res = await fetchApi(`${this.site}/api/favorites`, {
        headers: { Accept: 'application/json' },
      });
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as {
          favorites?: Entry[];
        } | null;
        const mapped = mapEntries(json?.favorites || []);
        if (mapped.length > 0) return mapped;
      }
      return this.fetchUserCardsFromPage('/ca-nhan/truyen-yeu-thich');
    }

    const res = await fetchApi(
      `${this.site}/api/listening-history?page=${pageNo}&pageSize=20`,
      { headers: { Accept: 'application/json' } },
    );
    if (res.ok) {
      const json = (await res.json().catch(() => null)) as {
        history?: Entry[];
      } | null;
      const mapped = mapEntries(json?.history || []);
      if (mapped.length > 0) return mapped;
    }
    if (pageNo === 1) {
      return this.fetchUserCardsFromPage('/ca-nhan/lich-su');
    }
    return [];
  }

  async popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const source = options?.filters?.source?.value;
    if (source === 'favorites' || source === 'history') {
      return this.fetchUserCollection(source, pageNo);
    }
    const response = await fetchApi(
      `https://be.tieuthuyetmang.com/api/stories?sort=hot&page=${pageNo}&per_page=20`,
    );
    const json = (await response.json()) as {
      data: {
        id: string;
        title: string;
        slug: string;
        coverUrl: string;
        description: null;
        excerpt: string | null;
        contentDescription: string;
        status: string;
        viewCount: number;
        author: {
          id: string;
          name: string;
          slug: string;
        };
        categories: {
          id: string;
          name: string;
          slug: string;
        }[];
        chapters_count: number;
        latestChapter: {
          title: string;
          chapterNumber: number;
        };
        ratings_count: number;
        avgRating: number;
        createdAt: string;
        updatedAt: string;
      }[];
      total: number;
      per_page: number;
      current_page: number;
      last_page: number;
    };
    const novels: Plugin.NovelItem[] = [];
    json.data.forEach(item => {
      if (!item.slug || !item.title) {
        return;
      }
      novels.push({
        name: item.title,
        path: `/truyen/${item.slug}`,
        cover: this.normalizeCoverUrl(item.coverUrl),
      });
    });
    return novels;
  }

  /*
  async popularNovelsOld(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<Filters>,
  ): Promise<Plugin.NovelItem[]> {
    void options;
    if (pageNo > 1) {
      return [];
    }
    const url = new URL('/truyen', this.site);
    url.searchParams.set('editor_pick', '1');
    url.searchParams.set('sort', 'new');

    const response = await fetchApi(url.toString());
    const html = await response.text();
    const $ = loadCheerio(html);

    const novels: Plugin.NovelItem[] = [];

    $('article').each((_, article) => {
      const item = $(article);
      const title = item.find('h3').first().text().trim();
      const rawPath =
        item.find('a[href*="/truyen/"]').first().attr('href') || '';
      const rawCover = item.find('img').first().attr('src') || '';
      const path = this.normalizeNovelPath(rawPath);

      if (!title || !path.startsWith('/truyen/')) {
        return;
      }

      novels.push({
        name: title,
        path,
        cover: this.normalizeCoverUrl(rawCover),
      });
    });

    return novels;
  }
    */

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const response = await fetchApi(new URL(novelPath, this.site).toString(), {
      headers: this.requestHeaders(),
    });
    if (!response.ok) {
      throw new Error(
        `Failed to fetch novel page: ${response.status} ${response.statusText}`,
      );
    }
    const html = await response.text();
    const $ = loadCheerio(html);

    const title = $('h1').first().text().trim();
    const summary = $('.prose').text().trim() || '';

    const statusText =
      $('h1').next('div').find('span').first().text().trim() ||
      $('span')
        .filter((_, el) => $(el).text().toLowerCase().includes('trạng thái'))
        .first()
        .text()
        .trim();

    const genres = $('h1')
      .next('div')
      .find('span')
      .slice(1)
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(Boolean)
      .join(',');

    const author = $('a[href*="/tac-gia/"]').first().text().trim();

    const thumbnailRaw = $('h1')
      .closest('div.flex-1.min-w-0')
      .prev()
      .find('img')
      .first()
      .attr('src');

    const chapters = this.parseChaptersFromHtml(html, novelPath);
    const normalizedPath = this.normalizeNovelPath(novelPath);

    let fullSummary = summary;
    let rating: number | undefined;
    if (this.showRatingInSummary) {
      const slug = normalizedPath
        .replace(/^\/+truyen\//, '')
        .replace(/\/.*$/, '');
      if (slug) {
        try {
          const statsRes = await fetchApi(
            `https://be.tieuthuyetmang.com/api/stories/${encodeURIComponent(slug)}`,
            { headers: this.requestHeaders() },
          );
          if (statsRes.ok) {
            const stats = (await statsRes.json().catch(() => null)) as {
              avgRating?: number;
              ratings_count?: number;
              viewCount?: number;
              contentDescription?: string;
            } | null;
            if (stats) {
              const statParts: string[] = [];
              if (typeof stats.avgRating === 'number' && stats.avgRating > 0) {
                rating = stats.avgRating;
                const countStr =
                  typeof stats.ratings_count === 'number'
                    ? ` (${stats.ratings_count} đánh giá)`
                    : '';
                statParts.push(`⭐ ${stats.avgRating.toFixed(1)}/5${countStr}`);
              }
              if (typeof stats.viewCount === 'number' && stats.viewCount > 0) {
                statParts.push(
                  `👁️ ${stats.viewCount.toLocaleString('en-US')} lượt xem`,
                );
              }
              if (!fullSummary && stats.contentDescription) {
                fullSummary = stats.contentDescription.trim();
              }
              if (statParts.length) {
                fullSummary = [statParts.join(' · '), fullSummary]
                  .filter(Boolean)
                  .join('\n\n');
              }
            }
          }
        } catch {
          // Optional stats endpoint — ignore failures
        }
      }
    }

    return {
      path: normalizedPath,
      name: title || 'Untitled',
      cover: this.normalizeCoverUrl(thumbnailRaw),
      summary: fullSummary,
      author,
      genres,
      status: statusText
        ? this.normalizeStatus(statusText)
        : NovelStatus.Unknown,
      ...(typeof rating === 'number' ? { rating } : {}),
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const response = await fetchApi(
      new URL(chapterPath, this.site).toString(),
      {
        headers: this.requestHeaders(),
      },
    );
    const html = await response.text();
    const $ = loadCheerio(html);

    const chapterContent = $('.whitespace-pre-wrap').first();

    if (!chapterContent?.text().trim()) {
      throw new Error(
        'Không thể tải nội dung chương này. Hãy thử đăng nhập WebView trước.',
      );
    }

    return `<div>${chapterContent
      .html()
      ?.trim()
      .split('\n')
      .map(line => `<p>${encodeHtmlEntities(line)}</p>`)
      .join('<br>')}</div>`;
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    if (!searchTerm.trim() || pageNo > 1) {
      return [];
    }

    const api = new URL('https://be.tieuthuyetmang.com/api/search');
    api.searchParams.set('q', searchTerm);

    const response = await fetchApi(api.toString());
    const data = (await response.json()) as TieuThuyetMangSearchResponse;

    const novels: Plugin.NovelItem[] = [];

    (data.stories || []).forEach(item => {
      const slug = item.slug?.trim();
      const title = item.title?.trim();

      if (!slug || !title) {
        return;
      }

      novels.push({
        name: title,
        path: `/truyen/${slug}`,
        cover: this.normalizeCoverUrl(item.coverUrl),
      });
    });

    return novels;
  }

  resolveUrl(path: string, isNovel?: boolean): string {
    return this.site + path;
  }

  filters = {
    source: {
      type: FilterTypes.Picker,
      label: 'Tủ sách cá nhân',
      value: '',
      options: [
        { label: 'Mặc định (Truyện Hot)', value: '' },
        { label: 'Truyện yêu thích (Cần đăng nhập)', value: 'favorites' },
        { label: 'Lịch sử đọc / nghe (Cần đăng nhập)', value: 'history' },
      ],
    },
  } satisfies Filters;
}

export default new TieuThuyetMangPlugin();
