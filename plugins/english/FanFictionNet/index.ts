import { fetchApi } from '@libs/fetch';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';
import { CheerioAPI, load } from 'cheerio';

import { Plugin } from '@/types/plugin';

import filters from './filters';
import {
  resolvePresetOrFilters,
  resolveSavedSearchCommand,
  SAVED_SEARCH_SETTINGS,
} from './presets';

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

type FetchedDoc = {
  $: CheerioAPI;
  status: number;
  url: string;
  title: string;
  htmlLen: number;
  zCount: number;
  bsCount: number;
  snippet: string;
};

class FanFictionNetPlugin implements Plugin.PluginBase {
  id = 'fanfiction.net';
  name = 'FanFiction.Net';
  icon = 'icon.png';
  site = 'https://www.fanfiction.net';
  version = '1.1.0';
  filters = filters;

  pluginSettings: Plugin.PluginSettings = {
    searchMode: {
      type: 'Select',
      label: 'Chế độ tìm kiếm / Search Mode',
      value: 'auto',
      options: [
        { label: 'Tự động (Truyện → Tác giả nếu trống)', value: 'auto' },
        { label: 'Chỉ tìm tên truyện (Stories)', value: 'story' },
        { label: 'Tìm theo tác giả (Authors)', value: 'author' },
      ],
    },
    searchMatchMode: {
      type: 'Select',
      label: 'Độ khớp tên truyện (Search Match)',
      value: 'smart',
      options: [
        {
          label: 'Thông minh (Match Title + Xếp khớp chính xác lên đầu)',
          value: 'smart',
        },
        {
          label: 'Khớp chính xác tên truyện (Exact / Phrase Filter)',
          value: 'exact',
        },
        {
          label: 'Tìm lỏng LIKE như FFN mặc định (Any Match)',
          value: 'all',
        },
      ],
    },
    userId: {
      type: 'Text',
      label: 'FFN User ID / Link Profile (Tải Favorites không cần đăng nhập)',
      value: '',
    },
    cookie: {
      type: 'Text',
      label: 'Cookie FFN thủ công (tùy chọn khi WebView không lưu phiên)',
      value: '',
    },
    debugLog: {
      type: 'Switch',
      label: 'Hiện modal log debug nếu kết quả trống (Debug Modal)',
      value: true,
    },
    ...SAVED_SEARCH_SETTINGS,
  };

  private get searchMode(): string {
    const val = storage.get('searchMode');
    return val === 'story' || val === 'author' ? val : 'auto';
  }

  private get searchMatchMode(): string {
    const val = storage.get('searchMatchMode');
    return val === 'exact' || val === 'all' ? val : 'smart';
  }

  private get userId(): string {
    const val = storage.get('userId');
    return typeof val === 'string' ? val.trim() : '';
  }

  private get manualCookie(): string {
    const val = storage.get('cookie');
    return typeof val === 'string' ? val.trim() : '';
  }

  private get debugLog(): boolean {
    return storage.get('debugLog') !== false;
  }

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

  private async fetchDocumentWithMeta(pathOrUrl: string): Promise<FetchedDoc> {
    const targetUrl = pathOrUrl.startsWith('http')
      ? pathOrUrl
      : `${this.site}${this.normalizePath(pathOrUrl)}`;

    const headers: Record<string, string> = {
      Accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      Referer: `${this.site}/`,
    };
    const cookie = this.manualCookie;
    if (cookie) {
      headers.Cookie = cookie;
    }

    const response = await fetchApi(targetUrl, { headers });
    const html = await response.text();
    assertPageAccessible(response, html);
    const $ = load(html);
    const title = $('title').text().replace(/\s+/g, ' ').trim();
    const snippetEl = $('body').clone();
    snippetEl.find('script, style').remove();
    const snippet = snippetEl.text().replace(/\s+/g, ' ').trim().slice(0, 240);
    return {
      $,
      status: response.status,
      url: response.url || targetUrl,
      title,
      htmlLen: html.length,
      zCount: $('.z-list').length,
      bsCount: $('.bs').length,
      snippet,
    };
  }

  private async fetchDocument(pathOrUrl: string): Promise<CheerioAPI> {
    const doc = await this.fetchDocumentWithMeta(pathOrUrl);
    return doc.$;
  }

  private formatDebugError(label: string, docs: FetchedDoc[]): Error {
    const lines = docs.map(
      (d, idx) =>
        `#${idx + 1} HTTP ${d.status} | len=${d.htmlLen} | z=${d.zCount} bs=${d.bsCount}\nURL: ${d.url}\nTitle: ${d.title || '(none)'}\nText: ${d.snippet}`,
    );
    return new Error(`[FFN Debug: ${label}]\n${lines.join('\n---\n')}`);
  }

  private parseStoryList(
    $: CheerioAPI,
    desktopSelector = '.z-list',
  ): Plugin.NovelItem[] {
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();

    // Desktop template (.z-list)
    $(desktopSelector).each((_, element) => {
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

    if (novels.length > 0) return novels;

    // Mobile template (.bs cards served to Android Mobile User-Agents)
    $('.bs').each((_, element) => {
      const card = $(element);
      const storyLink = card
        .find('a[href^="/s/"]')
        .filter((__, anchor) => {
          const href = $(anchor).attr('href') || '';
          const txt = $(anchor).text().replace(/\s+/g, ' ').trim();
          return (
            /^\/s\/\d+/.test(href) &&
            txt.length > 0 &&
            txt !== '»' &&
            txt !== '«'
          );
        })
        .first();

      const rawHref = storyLink.attr('href');
      const name = storyLink.text().replace(/\s+/g, ' ').trim();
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

  private parseAccountStoryTable($: CheerioAPI): Plugin.NovelItem[] {
    const fromCards = this.parseStoryList($);
    if (fromCards.length > 0) return fromCards;

    // Desktop /favorites/story.php & /alert/story.php use #gui_table1 tables
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();
    const links = $('#gui_table1, #content, table').length
      ? $('#gui_table1, #content, table').find('a[href*="/s/"]')
      : $('a[href*="/s/"]');

    links.each((_, el) => {
      const rawHref = $(el).attr('href') || '';
      if (!/\/s\/\d+/.test(rawHref)) return;
      const name = $(el).text().replace(/\s+/g, ' ').trim();
      if (!name || name === '»' || name === '«' || /^\d+$/.test(name)) return;
      const path = this.normalizePath(rawHref);
      if (seen.has(path)) return;
      seen.add(path);
      novels.push({ name, path });
    });

    return novels;
  }

  private async fetchAuthorStories(
    authorPathOrUrl: string,
    pageNo: number,
  ): Promise<{ stories: Plugin.NovelItem[]; docs: FetchedDoc[] }> {
    const path = this.normalizePath(authorPathOrUrl);
    const doc = await this.fetchDocumentWithMeta(path);
    const { $ } = doc;
    const allStories = $('.z-list.mystories').length
      ? this.parseStoryList($, '.z-list.mystories')
      : $('.z-list').length
        ? this.parseStoryList($, '.z-list:not(.favstories)')
        : this.parseStoryList($);
    const pageSize = 25;
    const start = Math.max(pageNo - 1, 0) * pageSize;
    return {
      stories: allStories.slice(start, start + pageSize),
      docs: [doc],
    };
  }

  private async fetchProfileFavorites(
    userInput: string,
    pageNo: number,
  ): Promise<{ stories: Plugin.NovelItem[]; docs: FetchedDoc[] }> {
    const trimmed = userInput.trim();
    if (!trimmed) {
      throw new Error(
        'Vui lòng nhập FFN User ID (ví dụ: 2269863 hoặc https://www.fanfiction.net/u/2269863/) vào Cài đặt plugin → FFN User ID.',
      );
    }

    let profilePath = '';
    const directMatch = trimmed.match(/\/u\/(\d+)/i);
    if (directMatch) {
      profilePath = `/u/${directMatch[1]}/`;
    } else if (/^\d+$/.test(trimmed)) {
      profilePath = `/u/${trimmed}/`;
    } else {
      const candidates = await this.lookupWriters(trimmed);
      if (candidates.length > 0) {
        const lower = trimmed.toLowerCase();
        const exact = candidates.find(c => c.name.toLowerCase() === lower);
        profilePath = (exact || candidates[0]).href;
      }
    }

    if (!profilePath) {
      throw new Error(
        `Không tìm thấy profile FFN cho "${trimmed}". Hãy thử nhập trực tiếp User ID số (vd: 1234567).`,
      );
    }

    const doc = await this.fetchDocumentWithMeta(profilePath);
    const { $ } = doc;
    const favs = $('.z-list.favstories').length
      ? this.parseStoryList($, '.z-list.favstories')
      : this.parseStoryList($);

    const pageSize = 25;
    const start = Math.max(pageNo - 1, 0) * pageSize;
    return {
      stories: favs.slice(start, start + pageSize),
      docs: [doc],
    };
  }

  private async fetchAccountSavedStories(
    kind: 'favorites' | 'follows',
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const candidates =
      kind === 'favorites'
        ? [
            `${this.site}/m/f_story.php`,
            `${this.site}/favorites/story.php`,
            'https://m.fanfiction.net/m/f_story.php',
          ]
        : [
            `${this.site}/m/a_story.php`,
            `${this.site}/alert/story.php`,
            'https://m.fanfiction.net/m/a_story.php',
          ];

    let lastNeedsLogin = false;
    const docs: FetchedDoc[] = [];

    for (const url of candidates) {
      try {
        const doc = await this.fetchDocumentWithMeta(url);
        docs.push(doc);
        const bodyText = doc.$.text();
        const stories = this.parseAccountStoryTable(doc.$);
        if (stories.length > 0) {
          const pageSize = 25;
          const start = Math.max(pageNo - 1, 0) * pageSize;
          return stories.slice(start, start + pageSize);
        }
        if (
          /please login|sign in|\/m\/login\.php|\/login\.php|login with/i.test(
            bodyText,
          )
        ) {
          lastNeedsLogin = true;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.includes('HTTP 404')) {
          continue;
        }
        throw err;
      }
    }

    if (pageNo > 1) return [];

    if (lastNeedsLogin || docs.length === 0) {
      throw new Error(
        'Chưa nhận được phiên đăng nhập FanFiction.Net từ WebView. ' +
          'Mẹo: (1) Không cần đăng nhập: điền FFN User ID vào Cài đặt plugin và chọn filter "My Profile Favorites (User ID)" để tải toàn bộ Favorites công khai; ' +
          'hoặc (2) Mở WebView đăng nhập bằng Email/Mật khẩu (tránh nút Google Sign-In hay bị Android WebView chặn), hoặc dán Cookie vào Cài đặt plugin.',
      );
    }

    return [];
  }

  private extractWriterCandidates(
    $: CheerioAPI,
  ): { href: string; name: string }[] {
    const candidates: { href: string; name: string }[] = [];
    const seenUsers = new Set<string>();
    $('a[href^="/u/"]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const idMatch = href.match(/^\/u\/(\d+)/);
      if (!idMatch || seenUsers.has(idMatch[1])) return;
      seenUsers.add(idMatch[1]);
      const name = ($(el).find('b').first().text() || $(el).text())
        .replace(/\s+/g, ' ')
        .trim();
      candidates.push({ href: `/u/${idMatch[1]}/`, name });
    });
    return candidates;
  }

  private async lookupWriters(
    query: string,
  ): Promise<{ href: string; name: string }[]> {
    for (const searchType of ['author', 'writer']) {
      const url = new URL(`${this.site}/search/`);
      url.searchParams.set('keywords', query);
      url.searchParams.set('ready', '1');
      url.searchParams.set('type', searchType);
      const doc = await this.fetchDocumentWithMeta(url.toString());
      const candidates = this.extractWriterCandidates(doc.$);
      if (candidates.length > 0) return candidates;
    }
    return [];
  }

  private async resolveAuthorStories(
    authorInput: string,
    pageNo: number,
  ): Promise<{ stories: Plugin.NovelItem[]; docs: FetchedDoc[] }> {
    const trimmed = authorInput.trim();
    if (!trimmed) return { stories: [], docs: [] };

    const directMatch = trimmed.match(/\/u\/(\d+)(?:\/[^/?#]*)?/i);
    if (directMatch) {
      return this.fetchAuthorStories(`/u/${directMatch[1]}/`, pageNo);
    }

    if (/^\d{4,}$/.test(trimmed)) {
      return this.fetchAuthorStories(`/u/${trimmed}/`, pageNo);
    }

    const docs: FetchedDoc[] = [];
    let candidates: { href: string; name: string }[] = [];

    for (const searchType of ['author', 'writer']) {
      const url = new URL(`${this.site}/search/`);
      url.searchParams.set('keywords', trimmed);
      url.searchParams.set('ready', '1');
      url.searchParams.set('type', searchType);
      const doc = await this.fetchDocumentWithMeta(url.toString());
      docs.push(doc);
      candidates = this.extractWriterCandidates(doc.$);
      if (candidates.length > 0) break;
    }

    if (candidates.length === 0) return { stories: [], docs };

    const lowerQuery = trimmed.toLowerCase();
    const exact = candidates.find(c => c.name.toLowerCase() === lowerQuery);
    const target = exact || candidates[0];
    const fetched = await this.fetchAuthorStories(target.href, pageNo);
    return { stories: fetched.stories, docs: [...docs, ...fetched.docs] };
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

    const activeFilters = resolved.filters;
    const authorFilter = activeFilters?.author?.value?.trim();
    if (authorFilter && !showLatestNovels) {
      const { stories, docs } = await this.resolveAuthorStories(
        authorFilter,
        pageNo,
      );
      if (
        stories.length === 0 &&
        pageNo === 1 &&
        this.debugLog &&
        docs.length
      ) {
        throw this.formatDebugError(`Author "${authorFilter}"`, docs);
      }
      return stories;
    }

    const customFandom = activeFilters?.fandomPath?.value?.trim();
    let basePath = customFandom
      ? this.normalizePath(customFandom)
      : activeFilters?.category?.value || this.filters.category.value;

    if (showLatestNovels && !customFandom) {
      basePath = '/j/0/0/0/';
    }

    if (!basePath || basePath === '/') {
      basePath = this.filters.category.value;
    }

    if (basePath === '__profile_favorites__') {
      const { stories } = await this.fetchProfileFavorites(this.userId, pageNo);
      return stories;
    }

    if (basePath === '/m/f_story.php' || basePath === '/m/a_story.php') {
      return this.fetchAccountSavedStories(
        basePath === '/m/f_story.php' ? 'favorites' : 'follows',
        pageNo,
      );
    }

    if (basePath.startsWith('/j/')) {
      if (pageNo > 1) return [];
      const doc = await this.fetchDocumentWithMeta(basePath);
      const stories = this.parseStoryList(doc.$);
      if (stories.length === 0 && this.debugLog) {
        throw this.formatDebugError('Latest /j/0/0/0/', [doc]);
      }
      return stories;
    }

    if (!basePath.endsWith('/')) {
      basePath += '/';
    }

    const url = new URL(`${this.site}${basePath}`);
    const srt = showLatestNovels
      ? '1'
      : activeFilters?.sort?.value || this.filters.sort.value;
    const s = activeFilters?.status?.value ?? this.filters.status.value;
    const r = activeFilters?.rating?.value || this.filters.rating.value;
    const lan = activeFilters?.language?.value ?? this.filters.language.value;

    url.searchParams.set('srt', srt);
    url.searchParams.set('r', r);
    if (s && s !== '0') url.searchParams.set('s', s);
    if (lan && lan !== '0') url.searchParams.set('lan', lan);
    if (pageNo > 1) url.searchParams.set('p', String(pageNo));

    const doc = await this.fetchDocumentWithMeta(url.toString());
    const stories = this.parseStoryList(doc.$);
    if (stories.length === 0 && pageNo === 1 && this.debugLog) {
      throw this.formatDebugError('popularNovels', [doc]);
    }
    return stories;
  }

  private rankAndFilterStories(
    stories: Plugin.NovelItem[],
    rawQuery: string,
    strictPhrase: boolean,
  ): Plugin.NovelItem[] {
    const normalize = (s: string) =>
      s.toLowerCase().replace(/\s+/g, ' ').trim();
    const q = normalize(rawQuery);
    if (!q) return stories;
    const tokens = q.split(' ').filter(t => t.length > 1);

    const scoreTitle = (title: string): number => {
      const t = normalize(title);
      if (t === q) return 100;
      if (t.startsWith(q)) return 85;
      if (t.includes(q)) return 70;
      if (tokens.length > 0 && tokens.every(tok => t.includes(tok))) return 50;
      return 10;
    };

    const scored = stories.map((story, idx) => ({
      story,
      idx,
      score: scoreTitle(story.name),
    }));

    const mode = this.searchMatchMode;
    const filtered =
      strictPhrase || mode === 'exact'
        ? scored.filter(item =>
            strictPhrase ? item.score >= 70 : item.score >= 50,
          )
        : scored;

    const pool =
      filtered.length > 0 || strictPhrase || mode === 'exact'
        ? filtered
        : scored;

    pool.sort((a, b) => b.score - a.score || a.idx - b.idx);
    return pool.map(item => item.story);
  }

  private async searchStories(
    query: string,
    pageNo: number,
  ): Promise<{ stories: Plugin.NovelItem[]; doc: FetchedDoc }> {
    const quotedMatch = query.match(/^["'](.+)["']$/);
    const cleanQuery = (quotedMatch ? quotedMatch[1] : query).trim();
    const strictPhrase = Boolean(quotedMatch);
    const matchMode = this.searchMatchMode;

    const runFetch = async (matchParam: 'title' | 'any') => {
      const url = new URL(`${this.site}/search/`);
      url.searchParams.set('keywords', cleanQuery);
      url.searchParams.set('ready', '1');
      url.searchParams.set('type', 'story');
      url.searchParams.set('match', matchParam);
      if (pageNo > 1) {
        url.searchParams.set('ppage', String(pageNo));
      }
      const doc = await this.fetchDocumentWithMeta(url.toString());
      return { stories: this.parseStoryList(doc.$), doc };
    };

    if (matchMode === 'all' && !strictPhrase) {
      return runFetch('any');
    }

    const titleRes = await runFetch('title');
    if (titleRes.stories.length > 0 || strictPhrase || matchMode === 'exact') {
      return {
        stories: this.rankAndFilterStories(
          titleRes.stories,
          cleanQuery,
          strictPhrase,
        ),
        doc: titleRes.doc,
      };
    }

    if (pageNo === 1) {
      const anyRes = await runFetch('any');
      return {
        stories: this.rankAndFilterStories(anyRes.stories, cleanQuery, false),
        doc: anyRes.doc,
      };
    }

    return titleRes;
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = resolveSavedSearchCommand(searchTerm, pageNo);
    if (!query) return [];

    const favPrefix = query.match(/^(?:fav:|favorites:)\s*(.+)$/i);
    if (favPrefix?.[1]) {
      const { stories } = await this.fetchProfileFavorites(
        favPrefix[1],
        pageNo,
      );
      return stories;
    }

    if (/\/u\/\d+/i.test(query)) {
      const { stories, docs } = await this.resolveAuthorStories(query, pageNo);
      if (
        stories.length === 0 &&
        pageNo === 1 &&
        this.debugLog &&
        docs.length
      ) {
        throw this.formatDebugError(`searchNovels("${query}")`, docs);
      }
      return stories;
    }

    const authorPrefix = query.match(/^(?:author:|tacgia:|@)\s*(.+)$/i);
    if (authorPrefix?.[1]) {
      const { stories, docs } = await this.resolveAuthorStories(
        authorPrefix[1],
        pageNo,
      );
      if (
        stories.length === 0 &&
        pageNo === 1 &&
        this.debugLog &&
        docs.length
      ) {
        throw this.formatDebugError(`searchNovels("${query}")`, docs);
      }
      return stories;
    }

    const mode = this.searchMode;
    if (mode === 'author') {
      const { stories, docs } = await this.resolveAuthorStories(query, pageNo);
      if (
        stories.length === 0 &&
        pageNo === 1 &&
        this.debugLog &&
        docs.length
      ) {
        throw this.formatDebugError(`searchNovels[author]("${query}")`, docs);
      }
      return stories;
    }

    const storyRes = await this.searchStories(query, pageNo);
    if (storyRes.stories.length > 0 || mode === 'story' || pageNo > 1) {
      if (storyRes.stories.length === 0 && pageNo === 1 && this.debugLog) {
        throw this.formatDebugError(`searchNovels("${query}")`, [storyRes.doc]);
      }
      return storyRes.stories;
    }

    const authorRes = await this.resolveAuthorStories(query, pageNo);
    if (authorRes.stories.length === 0 && this.debugLog) {
      throw this.formatDebugError(`searchNovels[auto]("${query}")`, [
        storyRes.doc,
        ...authorRes.docs,
      ]);
    }
    return authorRes.stories;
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
      if (/^(?:Status:\s*)?Complete$/i.test(part)) {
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
        !part.includes('&') &&
        /^[A-Za-zÀ-ỹ\s]+$/.test(part)
      ) {
        continue;
      }
      if (part.includes('/') || part.includes(' & ')) {
        const normalizedGenres = part
          .replace(/Hurt\/Comfort/gi, 'Hurt__SLASH__Comfort')
          .replace(/\s+&\s+/g, '/');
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
    const isDesktop = profileTop.length > 0;
    const mobileContent = $('#content');

    const name = isDesktop
      ? profileTop.find('b.xcontrast_txt').first().text().trim() ||
        $('title')
          .text()
          .replace(/ \| FanFiction.*$/i, '')
          .trim()
      : mobileContent.find('div[align="center"] b').first().text().trim() ||
        $('title')
          .text()
          .replace(/ \| FanFiction.*$/i, '')
          .trim();

    if (!name) {
      throw new Error('Could not parse story metadata from FanFiction.Net.');
    }

    const author = isDesktop
      ? profileTop.find('a.xcontrast_txt[href^="/u/"]').first().text().trim()
      : mobileContent.find('a[href^="/u/"]').first().text().trim();

    let summary = isDesktop
      ? profileTop.find('div.xcontrast_txt').first().text().trim()
      : '';
    if (!summary) {
      const firstPara = $('#storycontent p').first().text().trim();
      if (/^Summary:/i.test(firstPara)) {
        summary = firstPara.replace(/^Summary:\s*/i, '').trim();
      }
    }

    const coverEl = (isDesktop ? profileTop : mobileContent)
      .find('img.cimage')
      .first();
    const cover = this.resolveUrlOrUndefined(
      coverEl.attr('data-original') || coverEl.attr('src'),
    );

    const metaText = isDesktop
      ? profileTop.find('span.xgray.xcontrast_txt').text().trim()
      : mobileContent.text().replace(/\s+/g, ' ').trim();
    const { genres, status } = this.parseStoryMetadata(
      isDesktop ? metaText : metaText.replace(/,\s*/g, ' - '),
    );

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
    } else if (storyId) {
      let maxChapter = 1;
      $(`a[href^="/s/${storyId}/"]`).each((_, a) => {
        const m = ($(a).attr('href') || '').match(/^\/s\/\d+\/(\d+)/);
        if (m) {
          const n = Number(m[1]);
          if (n > maxChapter) maxChapter = n;
        }
      });
      const textMatch = metaText.match(/\bChapters:\s*(\d+)/i);
      if (textMatch) {
        const n = Number(textMatch[1]);
        if (n > maxChapter) maxChapter = n;
      }
      for (let i = 1; i <= maxChapter; i++) {
        chapters.push({
          name: `Chapter ${i}`,
          path: `/s/${storyId}/${i}${slug}`,
          chapterNumber: i,
        });
      }
    } else {
      chapters.push({
        name: 'Chapter 1',
        path: normalizedPath,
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
    const storyContainer = $('#storytext, #storytextp, #storycontent').first();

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
