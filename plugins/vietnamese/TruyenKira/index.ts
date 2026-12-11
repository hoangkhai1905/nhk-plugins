import { fetchApi } from '@libs/fetch';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';

import { Plugin } from '@/types/plugin';

import filters from './filters';

function encodeHtmlEntities(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SITE = 'https://truyenkira.net';
const API = SITE.replace('://', '://api.');

const CHAPTERS_PER_VOLUME = 50;

type ComicListItem = {
  id: string;
  title: string;
  thumbnail?: string | null;
  status?: string;
  type?: string;
};

type ComicListResponse = {
  comics: ComicListItem[];
  current_page: number;
  total_pages: number;
};

type ComicDetail = {
  id: string;
  title: string;
  thumbnail?: string | null;
  description?: string | null;
  author?: { name?: string } | null;
  authors?: string;
  status?: string;
  type?: string;
  genres?: { id: string; name: string }[];
  other_names?: string | null;
  total_views?: number;
  followers?: number;
  chapters?: {
    id: number;
    name: string;
    coinPrice?: number;
    unlockAt?: string;
  }[];
};

type ChapterContentResponse = {
  type?: string;
  images?: { page: number; src: string }[];
  textContent?: string | null;
  chapter_name?: string;
};

class TruyenKiraPlugin implements Plugin.PluginBase {
  id = 'truyenkira.vn';
  name = 'TruyenKira';
  site = SITE;
  icon = 'icon.png';
  version = '1.0.4';
  webStorageUtilized = true;
  customCSS = 'style.css';
  customJS = 'index.js';
  filters = filters;

  pluginSettings: Plugin.PluginSettings = {
    showRatingInSummary: {
      value: true,
      label: 'Hiển thị thống kê & bình luận trong mô tả',
      type: 'Switch',
    },
  };

  private get showRatingInSummary(): boolean {
    const val = storage.get('showRatingInSummary');
    return val === undefined || val === null ? true : Boolean(val);
  }

  private readonly requestHeaders = {
    Accept: 'application/json',
    Referer: SITE + '/',
    Origin: SITE,
  };

  private async fetchJson<T>(url: string): Promise<T> {
    const res = await fetchApi(url, { headers: this.requestHeaders });
    if (!res.ok) {
      throw new Error(`Request failed ${res.status}: ${url}`);
    }
    return (await res.json()) as T;
  }

  private toNovelItem(c: ComicListItem): Plugin.NovelItem {
    return {
      name: c.title,
      path: `/comics/${c.id}`,
      cover: c.thumbnail || undefined,
    };
  }

  private async fetchLibrary(
    mode: 'followed' | 'reading-history' | 'purchased',
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    if (mode === 'followed') {
      if (pageNo > 1) return [];
      const rawFollowed = storage.get('kirakira_followed');
      let parsed: unknown = rawFollowed;
      if (typeof rawFollowed === 'string') {
        try {
          parsed = JSON.parse(rawFollowed);
        } catch {
          parsed = [];
        }
      }
      const list = Array.isArray(parsed) ? parsed : [];
      const items: Plugin.NovelItem[] = [];
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const item = entry as {
          id?: string | number;
          title?: string;
          thumbnail?: string;
        };
        if (!item.id || !item.title) continue;
        items.push({
          name: String(item.title),
          path: `/comics/${String(item.id)}`,
          cover: item.thumbnail ? String(item.thumbnail) : undefined,
        });
      }
      if (items.length === 0) {
        throw new Error(
          'Chưa có truyện theo dõi trong bộ nhớ WebView. Hãy mở WebView của TruyenKira, truy cập Tủ truyện rồi đóng lại để đồng bộ.',
        );
      }
      return items;
    }

    const token = String(storage.get('auth_token') || '').trim();
    if (!token) {
      throw new Error(
        'Bạn chưa đăng nhập TruyenKira. Hãy mở WebView của nguồn để đăng nhập rồi đóng lại.',
      );
    }

    const headers = {
      ...this.requestHeaders,
      Authorization: `Bearer ${token}`,
    };

    if (mode === 'purchased') {
      if (pageNo > 1) return [];
      const res = await fetchApi(`${API}/users/me/purchased-comics`, {
        headers,
      });
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          'Phiên đăng nhập TruyenKira đã hết hạn. Hãy mở WebView để đăng nhập lại.',
        );
      }
      if (!res.ok) {
        throw new Error(`Request failed ${res.status}: purchased-comics`);
      }
      const json = (await res.json().catch(() => null)) as {
        data?: {
          items?: {
            id?: string | number;
            comicId?: string | number;
            title?: string;
            comicTitle?: string;
            thumbnail?: string;
          }[];
        };
      } | null;

      return (json?.data?.items || [])
        .filter(item => item && (item.comicId || item.id))
        .map(item => ({
          name: String(item.title || item.comicTitle || 'Truyện'),
          path: `/comics/${String(item.comicId || item.id)}`,
          cover: item.thumbnail || undefined,
        }));
    }

    const res = await fetchApi(
      `${API}/users/me/reading-history?page=${pageNo}`,
      { headers },
    );
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        'Phiên đăng nhập TruyenKira đã hết hạn. Hãy mở WebView để đăng nhập lại.',
      );
    }
    if (!res.ok) {
      throw new Error(`Request failed ${res.status}: reading-history`);
    }
    const json = (await res.json().catch(() => null)) as {
      data?: {
        history?: {
          comicId?: string | number;
          title?: string;
          comicTitle?: string;
          thumbnail?: string;
          comicThumbnail?: string;
        }[];
      };
    } | null;

    return (json?.data?.history || [])
      .filter(item => item && item.comicId)
      .map(item => ({
        name: String(item.title || item.comicTitle || 'Truyện'),
        path: `/comics/${String(item.comicId)}`,
        cover: item.thumbnail || item.comicThumbnail || undefined,
      }));
  }

  async popularNovels(
    pageNo: number,
    {
      filters: activeFilters,
      showLatestNovels,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const library = activeFilters?.library?.value;
    if (
      library === 'followed' ||
      library === 'reading-history' ||
      library === 'purchased'
    ) {
      return this.fetchLibrary(library, pageNo);
    }

    const sort =
      activeFilters?.sort?.value ??
      (showLatestNovels ? 'updated' : this.filters.sort.value);
    const status = activeFilters?.status?.value ?? this.filters.status.value;
    const genres = activeFilters?.genres?.value ?? this.filters.genres.value;

    const params = new URLSearchParams({
      sort: sort || 'updated',
      status: status || 'all',
      page: String(pageNo),
    });
    if (genres?.length) {
      params.set('genres', genres.join(','));
    }

    const data = await this.fetchJson<ComicListResponse>(
      `${API}/new-comics?${params.toString()}`,
    );
    return (data.comics || []).map(c => this.toNovelItem(c));
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const slug = novelPath.replace(/^\/+/, '').replace(/^comics\//, '');
    const data = await this.fetchJson<ComicDetail>(`${API}/comics/${slug}`);

    const baseSummary = data.description || '';
    let summary = baseSummary;
    if (this.showRatingInSummary) {
      const infoLines: string[] = [];
      const statParts: string[] = [];
      if (data.followers != null) {
        statParts.push(
          `❤️ ${Number(data.followers).toLocaleString('vi-VN')} theo dõi`,
        );
      }
      if (data.total_views != null) {
        statParts.push(
          `👁️ ${Number(data.total_views).toLocaleString('vi-VN')} lượt xem`,
        );
      }
      if (statParts.length > 0) infoLines.push(statParts.join(' · '));

      const commentsJson = await this.fetchJson<{
        comments?: {
          username?: string;
          display_name?: string;
          chapter?: string;
          content?: string;
        }[];
      }>(`${API}/comics/${data.id}/comments?page=1`).catch(() => null);

      const comments = (commentsJson?.comments || []).slice(0, 5);
      if (comments.length > 0) {
        infoLines.push('💬 Bình luận:');
        for (const c of comments) {
          const user = c.display_name || c.username || 'Độc giả';
          const chap = c.chapter ? ` (${c.chapter})` : '';
          const text = String(c.content || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 180);
          if (text) infoLines.push(`• ${user}${chap}: ${text}`);
        }
      }

      if (infoLines.length > 0) {
        summary = [baseSummary, `───────\n${infoLines.join('\n')}`]
          .filter(Boolean)
          .join('\n\n');
      }
    }

    const novel: Plugin.SourceNovel = {
      path: `/comics/${data.id}`,
      name: data.title,
      cover: data.thumbnail || undefined,
      author: data.author?.name || data.authors || '',
      summary,
      genres: (data.genres || []).map(g => g.name).join(','),
      status: this.mapStatus(data.status),
    };

    if (data.type) {
      novel.genres = `${data.type === 'novel' ? 'Novel' : 'Manga'}${
        novel.genres ? ',' + novel.genres : ''
      }`;
    }

    // API returns chapters newest-first; group into volumes of 50 like the site
    const chapters = (data.chapters || [])
      .slice()
      .sort((a, b) => a.id - b.id)
      .map(ch => {
        const chapterNumber = this.parseChapterNumber(ch.name) ?? ch.id;
        const volStart =
          Math.floor((chapterNumber - 1) / CHAPTERS_PER_VOLUME) *
            CHAPTERS_PER_VOLUME +
          1;
        const chapter: Plugin.ChapterItem = {
          name: ch.name,
          path: `/chapters/${data.id}/${ch.id}`,
          chapterNumber,
          page: `Chương ${volStart} - ${volStart + CHAPTERS_PER_VOLUME - 1}`,
        };
        if (ch.unlockAt) {
          chapter.releaseTime = new Date(ch.unlockAt)
            .toISOString()
            .split('T')[0];
        }
        return chapter;
      });

    novel.chapters = chapters;
    return novel;
  }

  private parseChapterNumber(name: string): number | null {
    const m = name.match(/(?:chương|chapter)\s*(\d+(?:\.\d+)?)/i);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isNaN(n) || n <= 0 ? null : n;
  }

  private mapStatus(status?: string): string {
    switch ((status || '').toLowerCase()) {
      case 'updating':
      case 'ongoing':
      case 'đang cập nhật':
        return NovelStatus.Ongoing;
      case 'completed':
      case 'hoàn thành':
        return NovelStatus.Completed;
      case 'paused':
      case 'hiatus':
        return NovelStatus.OnHiatus;
      case 'cancelled':
      case 'dropped':
        return NovelStatus.Cancelled;
      default:
        return NovelStatus.Unknown;
    }
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const match = chapterPath.match(/\/chapters\/([^/]+)\/(\d+)/);
    if (!match) {
      throw new Error('Invalid chapter path: ' + chapterPath);
    }
    const [, slug, chapterId] = match;
    const res = await fetchApi(`${API}/comics/${slug}/chapters/${chapterId}`, {
      headers: this.requestHeaders,
    });
    if (res.status === 401 || res.status === 402 || res.status === 403) {
      throw new Error('Chapter requires login or purchase');
    }
    if (!res.ok) {
      throw new Error(`Request failed ${res.status}: ${chapterPath}`);
    }
    const data = (await res.json()) as ChapterContentResponse;

    if (data.images && data.images.length > 0) {
      const figures = data.images
        .sort((a, b) => a.page - b.page)
        .map(
          img =>
            `<figure><img src="${encodeHtmlEntities(
              img.src,
            )}" alt="Page ${img.page}" loading="lazy" /></figure>`,
        )
        .join('\n');
      return `<div class="truyenkira-pages">\n${figures}\n</div>`;
    }

    const text = (data.textContent || '').trim();
    if (!text) {
      throw new Error('Chapter content is empty or locked.');
    }

    const paragraphs = text
      .split(/\n{1,}/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => `<p>${encodeHtmlEntities(line)}</p>`)
      .join('\n');

    return `<div>\n${paragraphs}\n</div>`;
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const params = new URLSearchParams({
      q: searchTerm,
      page: String(pageNo),
    });
    const data = await this.fetchJson<ComicListResponse>(
      `${API}/search?${params.toString()}`,
    );
    return (data.comics || []).map(c => this.toNovelItem(c));
  }

  resolveUrl(path: string): string {
    return SITE + path;
  }

  imageRequestInit: Plugin.ImageRequestInit = {
    headers: {
      Referer: SITE + '/',
    },
  };
}

export default new TruyenKiraPlugin();
