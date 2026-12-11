import { fetchApi } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';

import { Plugin } from '@/types/plugin';

import {
  PRESET_FILTER,
  resolvePresetOrFilters,
  resolveSavedSearchCommand,
  SAVED_SEARCH_SETTINGS,
} from './presets';

function encodeHtmlEntities(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

class PixivNovelPlugin implements Plugin.PagePlugin {
  id = 'pixiv.novel';
  name = 'Pixiv Novel';
  icon = 'icon.png';
  site = 'https://www.pixiv.net';
  version = '1.1.5';

  pluginSettings: Plugin.PluginSettings = {
    translateMode: {
      type: 'Select',
      label: 'Dịch chương (Google Translate)',
      value: 'off',
      options: [
        { label: 'Tắt (Tiếng Nhật gốc)', value: 'off' },
        { label: 'Tiếng Việt', value: 'vi' },
        { label: 'English', value: 'en' },
        { label: 'Song ngữ (Nhật - Việt)', value: 'bilingual_vi' },
      ],
    },
    ...SAVED_SEARCH_SETTINGS,
  };

  private get translateMode(): string {
    const val = storage.get('translateMode');
    return typeof val === 'string' && val ? val : 'off';
  }

  private async translateLinesChunk(
    lines: string[],
    targetLang: string,
  ): Promise<string[]> {
    const query = lines.join('\n');
    const url =
      `https://translate.googleapis.com/translate_a/single?client=gtx&sl=ja&tl=${encodeURIComponent(targetLang)}&dt=t&q=` +
      encodeURIComponent(query);
    try {
      const res = await fetchApi(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
          Accept: 'application/json',
        },
      });
      if (!res.ok) return lines;
      const data = (await res.json()) as unknown;
      if (!Array.isArray(data) || !Array.isArray(data[0])) return lines;
      const translated = (data[0] as unknown[])
        .map(seg =>
          Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : '',
        )
        .join('');
      const split = translated.split('\n');
      if (split.length === lines.length) {
        return split.map(s => s.trim());
      }
      return [translated.trim()];
    } catch {
      return lines;
    }
  }

  private cleanRubyForTranslate(line: string): string {
    return line
      .replace(/\[\[rb:([^>\]]+)\s*>\s*[^\]]+\]\]/g, '$1')
      .replace(/\[chapter:([^\]]+)\]/g, '$1');
  }

  private async buildTranslatedHtml(
    rawLines: string[],
    mode: string,
  ): Promise<string> {
    const targetLang = mode === 'en' ? 'en' : 'vi';
    const isBilingual = mode === 'bilingual_vi';

    // Pack raw Japanese text <= 280 chars per request so percent-encoded URLs stay short.
    const chunks: { orig: string[]; clean: string[] }[] = [];
    let curOrig: string[] = [];
    let curClean: string[] = [];
    let curLen = 0;

    for (const line of rawLines) {
      const cleaned = this.cleanRubyForTranslate(line);
      if (curOrig.length > 0 && curLen + cleaned.length + 1 > 280) {
        chunks.push({ orig: curOrig, clean: curClean });
        curOrig = [];
        curClean = [];
        curLen = 0;
      }
      curOrig.push(line);
      curClean.push(cleaned);
      curLen += cleaned.length + 1;
    }
    if (curOrig.length > 0) {
      chunks.push({ orig: curOrig, clean: curClean });
    }

    const translatedChunks: string[][] = new Array(chunks.length);
    for (let i = 0; i < chunks.length; i += 3) {
      const batch = chunks.slice(i, i + 3);
      const results = await Promise.all(
        batch.map(chunk => this.translateLinesChunk(chunk.clean, targetLang)),
      );
      for (let j = 0; j < results.length; j++) {
        translatedChunks[i + j] = results[j];
      }
    }

    const htmlParts: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const orig = chunks[i].orig;
      const trans = translatedChunks[i];
      if (trans.length === orig.length) {
        for (let j = 0; j < orig.length; j++) {
          if (isBilingual) {
            htmlParts.push(`<p>${encodeHtmlEntities(orig[j])}</p>`);
            htmlParts.push(`<p><em>${encodeHtmlEntities(trans[j])}</em></p>`);
          } else {
            htmlParts.push(`<p>${encodeHtmlEntities(trans[j])}</p>`);
          }
        }
      } else {
        if (isBilingual) {
          for (const line of orig) {
            htmlParts.push(`<p>${encodeHtmlEntities(line)}</p>`);
          }
        }
        for (const tLine of trans.join('\n').split('\n')) {
          const trimmed = tLine.trim();
          if (!trimmed) continue;
          htmlParts.push(
            isBilingual
              ? `<p><em>${encodeHtmlEntities(trimmed)}</em></p>`
              : `<p>${encodeHtmlEntities(trimmed)}</p>`,
          );
        }
      }
    }
    return `<div>${htmlParts.join('<br/>')}</div>`;
  }

  get imageRequestInit() {
    return {
      headers: {
        'Referer': 'https://www.pixiv.net',
      },
      method: 'GET',
    };
  }

  private headers: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
    'Referer': 'https://www.pixiv.net',
    'Accept': 'application/json',
  };

  /**
   * Fetch JSON from Pixiv AJAX API
   */
  private async fetchJson(url: string): Promise<any> {
    const result = await fetchApi(url, { headers: this.headers });
    const json = await result.json();
    if (json.error) {
      if (json.message === 'Ranking could not be found. Please try again.') {
        throw new Error(
          'Please log in to Pixiv via WebView to view R-18 content. / R-18コンテンツを閲覧するには、WebViewからPixivにログインしてください。',
        );
      }
      throw new Error(json.message || 'Pixiv API error');
    }
    return json.body;
  }

  private async getCurrentUserId(): Promise<string | null> {
    const res = await fetchApi(`${this.site}/ajax/user/self?lang=en`, {
      headers: this.headers,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      userData?: { id?: string | number } | null;
      body?: { userData?: { id?: string | number } | null };
    };
    const id = json?.userData?.id ?? json?.body?.userData?.id;
    return id != null && String(id).trim() ? String(id).trim() : null;
  }

  private async fetchUserBookmarks(
    pageNo: number,
    rest: 'show' | 'hide',
  ): Promise<Plugin.NovelItem[]> {
    const userId = await this.getCurrentUserId();
    if (!userId) {
      throw new Error(
        'Please log in to Pixiv via WebView to view your bookmarks. / ブックマークを表示するには、WebViewからPixivにログインしてください。',
      );
    }

    const limit = 48;
    const offset = Math.max(0, pageNo - 1) * limit;
    const url = new URL(
      `${this.site}/ajax/user/${encodeURIComponent(userId)}/novels/bookmarks`,
    );
    url.searchParams.set('tag', '');
    url.searchParams.set('offset', String(offset));
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('rest', rest);
    url.searchParams.set('lang', 'en');

    const body = await this.fetchJson(url.toString());
    const works = Array.isArray(body?.works) ? body.works : [];
    const novels: Plugin.NovelItem[] = [];
    const seenPaths = new Set<string>();

    for (const item of works) {
      const path = item.seriesId
        ? `/novel/series/${item.seriesId}`
        : item.id
          ? `/novel/show.php?id=${item.id}`
          : '';
      if (!path || seenPaths.has(path)) continue;
      seenPaths.add(path);

      novels.push({
        name:
          (item.seriesId ? item.seriesTitle : undefined) ||
          item.title ||
          'Untitled',
        path,
        cover: item.url || undefined,
      });
    }

    return novels;
  }

  /**
   * Get popular novel series from genre page or logged-in user bookmarks
   * Supports genre-specific and R-18 sub-category URLs
   */
  async popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<Filters>,
  ): Promise<Plugin.NovelItem[]> {
    const resolved = resolvePresetOrFilters(
      pageNo,
      options.filters,
      options.showLatestNovels,
    );
    if (resolved.kind === 'search') {
      return this.searchNovels(resolved.query, pageNo);
    }
    const activeFilters = resolved.filters;

    const source = (activeFilters?.source?.value as string) || '';
    if (source === 'bookmarks_public' || source === 'bookmarks_private') {
      return this.fetchUserBookmarks(
        pageNo,
        source === 'bookmarks_private' ? 'hide' : 'show',
      );
    }

    if (pageNo > 1) return [];

    const mode = (activeFilters?.mode?.value as string) || 'safe';
    const genre = (activeFilters?.genre?.value as string) || 'all';
    if (
      (mode == 'safe' && (genre == 'male' || genre == 'female')) ||
      (mode == 'r18' && (genre == 'all' || genre == 'for_kids'))
    ) {
      throw new Error(
        `The genre ${genre} does not exist in mode: ${mode == 'safe' ? 'all ages' : 'r18'}`,
      );
    }
    const url = new URL(`${this.site}/ajax/genre/novel/${genre}`);
    url.searchParams.set('mode', mode);
    url.searchParams.set('lang', 'en');
    const body = await this.fetchJson(url.toString());

    const novels: Plugin.NovelItem[] = [];
    const seriesList = body?.thumbnails?.novelSeries || [];

    for (const series of seriesList) {
      const coverUrl =
        series.cover?.urls?.['480mw'] ||
        series.cover?.urls?.['240mw'] ||
        undefined;
      const isOneshot = series.isOneshot === true;
      const path = isOneshot
        ? `/novel/show.php?id=${series.novelId}`
        : `/novel/series/${series.id}`;

      novels.push({
        name: series.title || 'Untitled',
        path,
        cover: coverUrl,
      });
    }

    return novels;
  }

  /**
   * Parse novel metadata - handles both series and oneshot novels
   */
  async parseNovel(
    novelPath: string,
  ): Promise<Plugin.SourceNovel & { totalPages: number }> {
    const seriesMatch = novelPath.match(/\/novel\/series\/(\d+)/);

    if (seriesMatch) {
      return this.parseSeriesNovel(seriesMatch[1], novelPath);
    }

    // Oneshot novel - /novel/show.php?id=XXX
    const novelIdMatch = novelPath.match(/id=(\d+)/);
    if (novelIdMatch) {
      return this.parseOneshotNovel(novelIdMatch[1], novelPath);
    }

    throw new Error('Invalid novel path');
  }

  /**
   * Parse a series novel with multiple chapters
   */
  private async parseSeriesNovel(
    seriesId: string,
    novelPath: string,
  ): Promise<Plugin.SourceNovel & { totalPages: number }> {
    // Get series metadata
    const seriesBody = await this.fetchJson(
      `${this.site}/ajax/novel/series/${seriesId}?lang=en`,
    );

    // Get first page of chapters (30 per page)
    const contentBody = await this.fetchJson(
      `${this.site}/ajax/novel/series_content/${seriesId}?limit=30&last_order=0&order_by=asc&lang=en`,
    );

    const coverUrl =
      seriesBody.cover?.urls?.['480mw'] ||
      seriesBody.cover?.urls?.['240mw'] ||
      seriesBody.firstEpisode?.url ||
      undefined;

    // Parse chapters from page.seriesContents
    const seriesContents = contentBody?.page?.seriesContents || [];
    const chapters: Plugin.ChapterItem[] = seriesContents.map(
      (item: any, index: number) => ({
        name: item.title
          ? `#${index + 1} ${item.title}`
          : `Chapter ${index + 1}`,
        path: `/ajax/novel/${item.id}`,
        chapterNumber: item.series?.contentOrder || index + 1,
        releaseTime: item.uploadTimestamp
          ? new Date(item.uploadTimestamp * 1000).toISOString()
          : '',
      }),
    );

    // Calculate total pages
    const totalEpisodes =
      seriesBody.publishedContentCount || seriesBody.total || chapters.length;
    const totalPages = Math.max(1, Math.ceil(totalEpisodes / 30));

    // Build tag/genre list
    const tags: string[] = seriesBody.tags || [];

    // Clean up caption HTML for summary
    let summary = seriesBody.caption || '';
    summary = summary.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');

    const novel: Plugin.SourceNovel & { totalPages: number } = {
      path: novelPath,
      name: seriesBody.title || 'Untitled',
      author: seriesBody.userName || 'Unknown',
      summary,
      genres: tags.join(','),
      cover: coverUrl,
      status: seriesBody.isConcluded
        ? NovelStatus.Completed
        : NovelStatus.Ongoing,
      chapters,
      totalPages,
    };

    return novel;
  }

  /**
   * Parse a oneshot (single-chapter) novel
   */
  private async parseOneshotNovel(
    novelId: string,
    novelPath: string,
  ): Promise<Plugin.SourceNovel & { totalPages: number }> {
    const body = await this.fetchJson(
      `${this.site}/ajax/novel/${novelId}?lang=en`,
    );

    const coverUrl = body.coverUrl || undefined;
    const tags: string[] = (body.tags?.tags || []).map((t: any) => t.tag || '');

    // Clean summary
    let summary = body.description || '';
    summary = summary.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');

    const novel: Plugin.SourceNovel & { totalPages: number } = {
      path: novelPath,
      name: body.title || 'Untitled',
      author: body.userName || 'Unknown',
      summary,
      genres: tags.join(','),
      cover: coverUrl,
      status: NovelStatus.Completed,
      chapters: [
        {
          name: body.title || 'Oneshot',
          path: `/ajax/novel/${novelId}`,
          releaseTime: body.createDate || '',
        },
      ],
      totalPages: 1,
    };

    return novel;
  }

  /**
   * Parse additional pages of chapters for series with 30+ chapters
   */
  async parsePage(novelPath: string, page: string): Promise<Plugin.SourcePage> {
    const seriesMatch = novelPath.match(/\/novel\/series\/(\d+)/);
    if (!seriesMatch) return { chapters: [] };

    const seriesId = seriesMatch[1];
    const pageNum = parseInt(page);
    const lastOrder = (pageNum - 1) * 30;

    const contentBody = await this.fetchJson(
      `${this.site}/ajax/novel/series_content/${seriesId}?limit=30&last_order=${lastOrder}&order_by=asc&lang=en`,
    );

    const seriesContents = contentBody?.page?.seriesContents || [];
    const chapters: Plugin.ChapterItem[] = seriesContents.map(
      (item: any, index: number) => ({
        name: item.title
          ? `#${lastOrder + index + 1} ${item.title}`
          : `Chapter ${lastOrder + index + 1}`,
        path: `/ajax/novel/${item.id}`,
        chapterNumber: item.series?.contentOrder || lastOrder + index + 1,
        releaseTime: item.uploadTimestamp
          ? new Date(item.uploadTimestamp * 1000).toISOString()
          : '',
      }),
    );

    return { chapters };
  }

  /**
   * Parse chapter content
   */
  async parseChapter(chapterPath: string): Promise<string> {
    const novelIdMatch = chapterPath.match(/\/ajax\/novel\/(\d+)/);
    if (!novelIdMatch) throw new Error('Invalid chapter path');

    const body = await this.fetchJson(
      `${this.site}/ajax/novel/${novelIdMatch[1]}?lang=en`,
    );

    const content = body?.content || '';
    const lines = content
      .split('\n')
      .map((line: string) => line.trim())
      .filter((line: string) => line.length > 0);

    const mode = this.translateMode;
    if (mode !== 'off' && lines.length > 0) {
      return this.buildTranslatedHtml(lines, mode);
    }

    return `<div>${lines
      .map((line: string) => `<p>${encodeHtmlEntities(line)}</p>`)
      .join('<br/>')}</div>`;
  }

  /**
   * Search novels by keyword
   */
  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const resolved = resolveSavedSearchCommand(searchTerm, pageNo);
    if (!resolved) return [];
    const encodedTerm = encodeURIComponent(resolved);
    const url = `${this.site}/ajax/search/novels/${encodedTerm}?word=${encodedTerm}&order=date_d&mode=all&p=${pageNo}&s_mode=s_tag&lang=en`;

    const body = await this.fetchJson(url);
    const novels: Plugin.NovelItem[] = [];

    // Novels from search results
    const data = body?.novel?.data || [];
    const seenPaths = new Set<string>();

    for (const item of data) {
      const path = item.seriesId
        ? `/novel/series/${item.seriesId}`
        : `/novel/show.php?id=${item.id}`;

      // Deduplicate series
      if (seenPaths.has(path)) continue;
      seenPaths.add(path);

      novels.push({
        name: item.title || 'Untitled',
        path,
        cover: item.url || undefined,
      });
    }

    return novels;
  }

  resolveUrl(path: string, isNovel?: boolean): string {
    if (isNovel) {
      return this.site + path;
    } else {
      // chapter path: /ajax/novel/<id> -> /novel/show.php?id=<id>
      return (
        this.site +
        `/novel/show.php?id=${path.replace('/ajax/novel/', '').trim()}`
      );
    }
  }

  get filters(): Filters {
    const getLabel = (jp: string, en: string) => `${jp} (${en})`;
    return {
      preset: PRESET_FILTER,
      source: {
        type: FilterTypes.Picker,
        label: getLabel('表示内容', 'Source'),
        value: '',
        options: [
          {
            label: getLabel('ジャンル別一覧', 'Genre Browse'),
            value: '',
          },
          {
            label: getLabel(
              'ブックマーク・公開 (※要ログイン)',
              'My Public Bookmarks (Login Required)',
            ),
            value: 'bookmarks_public',
          },
          {
            label: getLabel(
              'ブックマーク・非公開 (※要ログイン)',
              'My Private Bookmarks (Login Required)',
            ),
            value: 'bookmarks_private',
          },
        ],
      },
      mode: {
        type: FilterTypes.Picker,
        label: getLabel('モード', 'Mode'),
        value: 'safe',
        options: [
          { label: getLabel('全年齢', 'All Ages'), value: 'safe' },
          {
            label: getLabel('R-18 (※要ログイン)', 'R-18 (Login Required)'),
            value: 'r18',
          },
        ],
      },
      genre: {
        type: FilterTypes.Picker,
        label: getLabel('ジャンル', 'Genre'),
        value: 'all',
        options: [
          {
            label: getLabel(
              'すべて (全年齢のみ)',
              'All Genres (All Ages Only)',
            ),
            value: 'all',
          },
          { label: getLabel('恋愛', 'Romance'), value: 'romance' },
          {
            label: getLabel('異世界ファンタジー', 'Isekai Fantasy'),
            value: 'isekai_fantasy',
          },
          {
            label: getLabel('現代ファンタジー', 'Contemporary Fantasy'),
            value: 'contemporary_fantasy',
          },
          { label: getLabel('ミステリー', 'Mystery'), value: 'mystery' },
          { label: getLabel('ホラー', 'Horror'), value: 'horror' },
          { label: getLabel('SF', 'Sci-Fi'), value: 'sci-fi' },
          { label: getLabel('純文学', 'Literature'), value: 'literature' },
          { label: getLabel('ヒューマンドラマ', 'Drama'), value: 'drama' },
          {
            label: getLabel('歴史・時代', 'Historical pieces'),
            value: 'historical_pieces',
          },
          { label: getLabel('ボーイズラブ', 'BL'), value: 'bl' },
          { label: getLabel('百合', 'Yuri'), value: 'yuri' },
          {
            label: getLabel('童話 (全年齢のみ)', 'For Kids (All Ages Only)'),
            value: 'for_kids',
          },
          { label: getLabel('詩', 'Poetry'), value: 'poetry' },
          {
            label: getLabel('ノンフィクション', 'Essays/non-fiction'),
            value: 'non_fiction',
          },
          { label: getLabel('脚本', 'Screenplays'), value: 'screenplays' },
          { label: getLabel('レビュー', 'Reviews'), value: 'reviews' },
          { label: getLabel('その他', 'Other'), value: 'other' },
          {
            label: getLabel(
              '男性に人気 (R18のみ)',
              'Popular with male (R18 Only)',
            ),
            value: 'male',
          },
          {
            label: getLabel(
              '女性に人気 (R18のみ)',
              'Popular with female (R18 Only)',
            ),
            value: 'female',
          },
        ],
      },
    } satisfies Filters;
  }
}

export default new PixivNovelPlugin();
