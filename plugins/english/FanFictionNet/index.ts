import { fetchApi } from '@libs/fetch';
import { NovelStatus } from '@libs/novelStatus';
import { CheerioAPI, load } from 'cheerio';

import { Plugin } from '@/types/plugin';

import filters from './filters';

const CLOUDFLARE_MESSAGE =
  'FanFiction.Net requires Cloudflare verification. Open the site in WebView, complete the check, and try again.';

const CHALLENGE_TITLES = new Set([
  'bot verification',
  'you are being redirected...',
  'un instant...',
  'one moment...',
  'just a moment...',
  'redirecting...',
  'attention required! | cloudflare',
]);

function assertPageAccessible(response: Response, html: string): void {
  if (!response.ok) {
    if (response.status === 403 || response.status === 503) {
      throw new Error(`${CLOUDFLARE_MESSAGE} (HTTP ${response.status})`);
    }
    throw new Error(
      `Failed to fetch FanFiction.Net (HTTP ${response.status}).`,
    );
  }

  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim().toLowerCase() : '';
  if (title && (CHALLENGE_TITLES.has(title) || /\bcloudflare\b/i.test(title))) {
    throw new Error(CLOUDFLARE_MESSAGE);
  }
}

class FanFictionNetPlugin implements Plugin.PluginBase {
  id = 'fanfiction.net';
  name = 'FanFiction.Net';
  icon = 'icon.png';
  site = 'https://www.fanfiction.net';
  version = '1.0.1';
  filters = filters;

  imageRequestInit: Plugin.ImageRequestInit = {
    headers: {
      Referer: `${this.site}/`,
    },
  };

  private normalizePath(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed) return '/';
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      const parsed = new URL(trimmed);
      return `${parsed.pathname}${parsed.search}`;
    }
    return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  }

  private resolveUrlOrUndefined(rawUrl?: string): string | undefined {
    const trimmed = rawUrl?.trim();
    if (!trimmed) return undefined;
    try {
      const resolved = new URL(trimmed, this.site);
      if (resolved.protocol === 'http:') {
        resolved.protocol = 'https:';
      }
      return /^https?:$/.test(resolved.protocol) ? resolved.href : undefined;
    } catch {
      return undefined;
    }
  }

  private async fetchDocument(pathOrUrl: string): Promise<CheerioAPI> {
    const targetUrl = pathOrUrl.startsWith('http')
      ? pathOrUrl
      : `${this.site}${this.normalizePath(pathOrUrl)}`;

    const response = await fetchApi(targetUrl, {
      headers: {
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: `${this.site}/`,
      },
    });
    const html = await response.text();
    assertPageAccessible(response, html);
    return load(html);
  }

  private parseStoryList($: CheerioAPI): Plugin.NovelItem[] {
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();

    $('.z-list').each((_, element) => {
      const card = $(element);
      const titleLink = card.find('a.stitle').first();
      const rawHref = titleLink.attr('href');
      const name = titleLink.text().replace(/\s+/g, ' ').trim();
      if (!rawHref || !name) return;

      const path = this.normalizePath(rawHref);
      if (seen.has(path)) return;
      seen.add(path);

      const coverEl = card.find('img.cimage').first();
      const cover = this.resolveUrlOrUndefined(
        coverEl.attr('data-original') || coverEl.attr('src'),
      );

      novels.push({ name, path, cover });
    });

    return novels;
  }

  async popularNovels(
    pageNo: number,
    {
      filters: appliedFilters,
      showLatestNovels,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const customFandom = appliedFilters?.fandomPath?.value?.trim();
    let basePath = customFandom
      ? this.normalizePath(customFandom)
      : appliedFilters?.category?.value ?? this.filters.category.value;

    if (showLatestNovels && !customFandom) {
      basePath = '/j/0/0/0/';
    }

    if (basePath.startsWith('/j/')) {
      if (pageNo > 1) return [];
      const $ = await this.fetchDocument(basePath);
      return this.parseStoryList($);
    }

    if (!basePath.endsWith('/')) {
      basePath += '/';
    }

    const url = new URL(`${this.site}${basePath}`);
    const srt = showLatestNovels
      ? '1'
      : appliedFilters?.sort?.value ?? this.filters.sort.value;
    const s = appliedFilters?.status?.value ?? this.filters.status.value;
    const r = appliedFilters?.rating?.value ?? this.filters.rating.value;
    const lan = appliedFilters?.language?.value ?? this.filters.language.value;

    url.searchParams.set('srt', srt);
    url.searchParams.set('r', r);
    if (s && s !== '0') url.searchParams.set('s', s);
    if (lan && lan !== '0') url.searchParams.set('lan', lan);
    if (pageNo > 1) url.searchParams.set('p', String(pageNo));

    const $ = await this.fetchDocument(url.toString());
    return this.parseStoryList($);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = searchTerm.trim();
    if (!query) return [];

    const url = new URL(`${this.site}/search/`);
    url.searchParams.set('keywords', query);
    url.searchParams.set('ready', '1');
    url.searchParams.set('type', 'story');
    if (pageNo > 1) {
      url.searchParams.set('ppage', String(pageNo));
    }

    const $ = await this.fetchDocument(url.toString());
    return this.parseStoryList($);
  }

  private parseStoryMetadata(rawMeta: string): {
    genres: string;
    status: string;
  } {
    const parts = rawMeta
      .split(' - ')
      .map(part => part.trim())
      .filter(Boolean);

    let status: string = NovelStatus.Ongoing;
    const genres: string[] = [];

    for (const part of parts) {
      if (/^Status:\s*Complete$/i.test(part)) {
        status = NovelStatus.Completed;
        continue;
      }
      if (
        /^(Rated:|Chapters:|Words:|Reviews:|Favs:|Follows:|Updated:|Published:|id:|Crossover)/i.test(
          part,
        )
      ) {
        continue;
      }
      if (
        parts.indexOf(part) === 1 &&
        !part.includes('/') &&
        /^[A-Za-zÀ-ỹ\s]+$/.test(part)
      ) {
        continue;
      }
      if (part.includes('/')) {
        const normalizedGenres = part.replace(
          /Hurt\/Comfort/gi,
          'Hurt__SLASH__Comfort',
        );
        for (const g of normalizedGenres.split('/')) {
          const clean = g.replace(/__SLASH__/g, '/').trim();
          if (clean) genres.push(clean);
        }
      } else if (
        /^(Adventure|Angst|Crime|Drama|Family|Fantasy|Friendship|General|Horror|Humor|Hurt\/Comfort|Mystery|Parody|Poetry|Romance|Sci-Fi|Spiritual|Supernatural|Suspense|Tragedy|Western)$/i.test(
          part,
        )
      ) {
        genres.push(part);
      }
    }

    return { genres: genres.join(','), status };
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const normalizedPath = this.normalizePath(novelPath);
    const $ = await this.fetchDocument(normalizedPath);

    const profileTop = $('#profile_top');
    const name =
      profileTop.find('b.xcontrast_txt').first().text().trim() ||
      $('title')
        .text()
        .replace(/ \| FanFiction.*$/i, '')
        .trim();

    if (!name) {
      throw new Error('Could not parse story metadata from FanFiction.Net.');
    }

    const author = profileTop
      .find('a.xcontrast_txt[href^="/u/"]')
      .first()
      .text()
      .trim();

    const summary = profileTop.find('div.xcontrast_txt').first().text().trim();

    const coverEl = profileTop.find('img.cimage').first();
    const cover = this.resolveUrlOrUndefined(
      coverEl.attr('data-original') || coverEl.attr('src'),
    );

    const metaText = profileTop.find('span.xgray.xcontrast_txt').text().trim();
    const { genres, status } = this.parseStoryMetadata(metaText);

    const storyIdMatch = normalizedPath.match(
      /\/s\/(\d+)(?:\/\d+(?:\/([^/?#]+))?)?/,
    );
    const storyId = storyIdMatch?.[1] || '';
    const slug = storyIdMatch?.[2] ? `/${storyIdMatch[2]}` : '';

    const chapters: Plugin.ChapterItem[] = [];
    const options = $('#chap_select').first().find('option');

    if (options.length > 0 && storyId) {
      options.each((_, opt) => {
        const value = $(opt).attr('value')?.trim();
        const label = $(opt).text().replace(/\s+/g, ' ').trim();
        if (!value || !label) return;
        const chapterNum = Number(value);
        chapters.push({
          name: label,
          path: `/s/${storyId}/${value}${slug}`,
          chapterNumber: Number.isNaN(chapterNum) ? undefined : chapterNum,
        });
      });
    } else {
      chapters.push({
        name: 'Chapter 1',
        path: storyId ? `/s/${storyId}/1${slug}` : normalizedPath,
        chapterNumber: 1,
      });
    }

    return {
      path: normalizedPath,
      name,
      cover,
      author,
      summary,
      genres,
      status,
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const $ = await this.fetchDocument(chapterPath);
    const storyContainer = $('#storytext, #storytextp').first();

    if (!storyContainer.length) {
      throw new Error('Chapter content not found on FanFiction.Net.');
    }

    storyContainer.find('script, style, iframe, ins').remove();
    const html = (storyContainer.html() || '').trim();
    if (!html) {
      throw new Error('Chapter content is empty.');
    }

    return `<div>\n${html}\n</div>`;
  }

  resolveUrl(path: string): string {
    return `${this.site}${this.normalizePath(path)}`;
  }
}

export default new FanFictionNetPlugin();
