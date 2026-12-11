import { fetchApi } from '@libs/fetch';
import type { Filters } from '@libs/filterInputs';
import { FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';
import { load as loadCheerio } from 'cheerio';

import { Plugin } from '@/types/plugin';

import {
  PRESET_FILTER,
  resolvePresetOrFilters,
  resolveSavedSearchCommand,
  SAVED_SEARCH_SETTINGS,
} from './presets';

const SITE = 'https://www.wattpad.com';
const API_HOSTS = ['https://api.wattpad.com', SITE];
const PAGE_SIZE = 20;
const VIETNAMESE_LANGUAGE_ID = 19;
const VIETNAMESE_UNIQUE_CHARACTERS = /[ăâđôơư]/i;
const VIETNAMESE_TERMS = [
  'truyện',
  'tiếng việt',
  'ngôn tình',
  'tình yêu',
  'người',
  'không',
  'được',
  'một',
  'những',
  'chàng',
  'nàng',
];

const WATTPAD_GENRES = [
  { label: 'Tất cả', value: '' },
  { label: 'Romance', value: 'romance' },
  { label: 'Fanfiction', value: 'fanfiction' },
  { label: 'LGBTQ+', value: 'lgbt' },
  { label: 'Werewolf', value: 'werewolf' },
  { label: 'New Adult', value: 'newadult' },
  { label: 'Fantasy', value: 'fantasy' },
  { label: 'Short Story', value: 'shortstory' },
  { label: 'Teen Fiction', value: 'teenfiction' },
  { label: 'Historical Fiction', value: 'historicalfiction' },
  { label: 'Paranormal', value: 'paranormal' },
  { label: 'Humor', value: 'humor' },
  { label: 'Horror', value: 'horror' },
  { label: 'Contemporary Lit', value: 'contemporarylit' },
  { label: 'Diverse Lit', value: 'diverselit' },
  { label: 'Mystery', value: 'mystery' },
  { label: 'Thriller', value: 'thriller' },
  { label: 'Science Fiction', value: 'sciencefiction' },
  { label: 'Adventure', value: 'adventure' },
  { label: 'Non-Fiction', value: 'nonfiction' },
  { label: 'Poetry', value: 'poetry' },
];

const WATTPAD_LANGUAGES = [
  { label: 'Tiếng Việt', value: '19' },
  { label: 'English', value: '1' },
  { label: 'Español', value: '5' },
  { label: 'Tất cả ngôn ngữ', value: '' },
];

type WattpadPart = {
  id: string | number;
  title?: string;
  createDate?: string;
  draft?: boolean;
};

type WattpadStory = {
  id: string | number;
  title?: string;
  cover?: string;
  description?: string;
  tags?: string[];
  completed?: boolean;
  voteCount?: number;
  readCount?: number;
  commentCount?: number;
  language?: { id?: number | string; name?: string };
  user?: { name?: string };
  parts?: WattpadPart[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isWattpadStory(value: unknown): value is WattpadStory {
  if (!isRecord(value)) return false;
  const id = value.id;
  return (
    (typeof id === 'string' || typeof id === 'number') &&
    String(id).length > 0 &&
    (value.title === undefined || typeof value.title === 'string') &&
    (value.description === undefined ||
      typeof value.description === 'string') &&
    (value.tags === undefined || Array.isArray(value.tags)) &&
    (value.parts === undefined || Array.isArray(value.parts)) &&
    (value.language === undefined ||
      (isRecord(value.language) &&
        (value.language.id === undefined ||
          typeof value.language.id === 'number' ||
          typeof value.language.id === 'string') &&
        (value.language.name === undefined ||
          typeof value.language.name === 'string')))
  );
}

function isWattpadPart(value: unknown): value is WattpadPart {
  if (!isRecord(value)) return false;
  const id = value.id;
  return (
    (typeof id === 'string' || typeof id === 'number') &&
    String(id).length > 0 &&
    (value.title === undefined || typeof value.title === 'string') &&
    (value.createDate === undefined || typeof value.createDate === 'string') &&
    (value.draft === undefined || typeof value.draft === 'boolean')
  );
}

function getStories(response: unknown): WattpadStory[] {
  if (!isRecord(response) || !Array.isArray(response.stories)) return [];
  return response.stories.filter(isWattpadStory);
}

function getParts(parts: unknown): WattpadPart[] {
  if (!Array.isArray(parts)) return [];
  return parts.filter(isWattpadPart);
}

function getId(path: string): string {
  const value = path.trim();

  try {
    const url = new URL(value, SITE);
    const queryId = url.searchParams.get('id');
    if (queryId) return queryId;

    const storyId = url.pathname.match(/\/story\/(\d+)/)?.[1];
    if (storyId) return storyId;

    const pathId = url.pathname
      .split('/')
      .reverse()
      .find(segment => /^\d+(?:-|$)/.test(segment))
      ?.match(/^\d+/)?.[0];
    if (pathId) return pathId;
  } catch {
    // Fall back to the raw plugin path when it is not URL-shaped.
  }

  return value.match(/^\d+/)?.[0] ?? value;
}

function getVietnameseScore(story: WattpadStory): number {
  const declaredLanguage =
    typeof story.language?.name === 'string'
      ? story.language.name.toLowerCase()
      : '';
  let score =
    (story.language?.id != null &&
      Number(story.language.id) === VIETNAMESE_LANGUAGE_ID) ||
    declaredLanguage.includes('vietnam') ||
    declaredLanguage.includes('việt')
      ? 100
      : 0;
  const tags = Array.isArray(story.tags)
    ? story.tags.filter(tag => typeof tag === 'string')
    : [];
  const searchableText = [story.title, story.description, ...tags]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase();

  if (VIETNAMESE_UNIQUE_CHARACTERS.test(searchableText)) score += 20;
  score += VIETNAMESE_TERMS.filter(term =>
    searchableText.includes(term),
  ).length;
  return score;
}

function parseBrowseStories(html: string): WattpadStory[] {
  const $ = loadCheerio(html);
  const stories = new Map<string, WattpadStory>();

  $('a[href*="/story/"]').each((_, element) => {
    const href = $(element).attr('href');
    const storyId = href?.match(/\/story\/(\d+)/)?.[1];
    if (!storyId) return;

    const title = $(element).text().replace(/\s+/g, ' ').trim();
    const image = $(element).find('img').first();
    const cover =
      image.attr('src') ||
      image.attr('data-src') ||
      image.attr('data-original');
    const current = stories.get(storyId);

    if (!current && !title && !cover) return;
    stories.set(storyId, {
      id: storyId,
      title: title || current?.title,
      cover: cover || current?.cover,
    });
  });

  return [...stories.values()];
}

class WattpadPlugin implements Plugin.PluginBase {
  id = 'wattpad';
  name = 'Wattpad';
  icon = 'icon.png';
  site = SITE;
  version = '1.1.0';

  pluginSettings: Plugin.PluginSettings = {
    username: {
      value: '',
      label:
        'Tên tài khoản Wattpad (tùy chọn — bỏ trống nếu đã đăng nhập WebView)',
      type: 'Text',
    },
    showRatingInSummary: {
      value: true,
      label: 'Hiện lượt xem, bình chọn & bình luận trong tóm tắt',
      type: 'Switch',
    },
    translateMode: {
      type: 'Select',
      label: 'Dịch chương (Google Translate)',
      value: 'off',
      options: [
        { label: 'Tắt (Bản gốc)', value: 'off' },
        { label: 'Tây Ban Nha → Tiếng Anh', value: 'es_en' },
        { label: 'Tự động → Tiếng Anh', value: 'auto_en' },
        { label: 'Tây Ban Nha → Tiếng Việt', value: 'es_vi' },
        { label: 'Song ngữ (Tây Ban Nha + Anh)', value: 'bilingual_es_en' },
      ],
    },
    ...SAVED_SEARCH_SETTINGS,
  };

  private get translateMode(): string {
    const val = storage.get('translateMode');
    return typeof val === 'string' && val ? val : 'off';
  }

  private async requestTranslation(
    text: string,
    sl: string,
    tl: string,
  ): Promise<string | null> {
    const url =
      `https://translate.googleapis.com/translate_a/single?client=gtx` +
      `&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;
    try {
      const res = await fetchApi(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
          Accept: 'application/json',
        },
      });
      if (!res.ok) return null;
      const data = (await res.json()) as unknown;
      if (!Array.isArray(data) || !Array.isArray(data[0])) return null;
      return (data[0] as unknown[])
        .map(seg =>
          Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : '',
        )
        .join('');
    } catch {
      return null;
    }
  }

  private async translateLines(
    lines: string[],
    sl: string,
    tl: string,
  ): Promise<string[]> {
    const joined = lines.join('\n');
    const translated = await this.requestTranslation(joined, sl, tl);
    if (translated != null) {
      const split = translated.split('\n');
      if (split.length === lines.length) {
        return split.map(s => s.trim());
      }
      if (lines.length === 1) {
        return [translated.trim()];
      }
    }

    return Promise.all(
      lines.map(async line => {
        const single = await this.requestTranslation(line, sl, tl);
        return single != null ? single.trim() : line;
      }),
    );
  }

  private async translateChapterHtml(
    html: string,
    mode: string,
  ): Promise<string> {
    const config =
      mode === 'es_en'
        ? { sl: 'es', tl: 'en', bilingual: false }
        : mode === 'auto_en'
          ? { sl: 'auto', tl: 'en', bilingual: false }
          : mode === 'es_vi'
            ? { sl: 'es', tl: 'vi', bilingual: false }
            : mode === 'bilingual_es_en'
              ? { sl: 'es', tl: 'en', bilingual: true }
              : null;
    if (!config) return html;

    const $ = loadCheerio(html, null, false);
    const items: { el: ReturnType<typeof $>; text: string }[] = [];

    $('p, h1, h2, h3, h4, h5, h6, li, blockquote').each((_, node) => {
      const el = $(node);
      if (
        el.find('p, h1, h2, h3, h4, h5, h6, li, blockquote, img').length > 0
      ) {
        return;
      }
      const text = el.text().replace(/\s+/g, ' ').trim();
      if (!text || !/[A-Za-zÀ-ÿ0-9\u0400-\uFFFF]/.test(text)) return;
      items.push({ el, text });
    });

    if (items.length === 0) return html;

    const chunks: (typeof items)[] = [];
    let current: typeof items = [];
    let curLen = 0;

    for (const item of items) {
      if (current.length > 0 && curLen + item.text.length + 1 > 900) {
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
      const translatedBatch = await Promise.all(
        batch.map(chunk =>
          this.translateLines(
            chunk.map(c => c.text),
            config.sl,
            config.tl,
          ),
        ),
      );
      for (let b = 0; b < batch.length; b++) {
        const chunk = batch[b];
        const translated = translatedBatch[b];
        for (let k = 0; k < chunk.length; k++) {
          const out = translated[k];
          if (!out || out === chunk[k].text) continue;
          if (config.bilingual) {
            const em = $('<em></em>').text(out);
            chunk[k].el.append('<br/>').append(em);
          } else {
            chunk[k].el.text(out);
          }
        }
      }
    }

    return $.html();
  }

  filters = {
    preset: PRESET_FILTER,
    source: {
      label: 'Nguồn danh sách',
      type: FilterTypes.Picker,
      value: '',
      options: [
        { label: 'Mặc định (Danh sách chung)', value: '' },
        {
          label: 'Danh sách đọc (Cần đăng nhập / Tên tài khoản)',
          value: 'reading-lists',
        },
      ],
    },
    language: {
      label: 'Ngôn ngữ truyện',
      type: FilterTypes.Picker,
      value: String(VIETNAMESE_LANGUAGE_ID),
      options: WATTPAD_LANGUAGES,
    },
    genre: {
      label: 'Thể loại',
      type: FilterTypes.Picker,
      value: '',
      options: WATTPAD_GENRES,
    },
  } satisfies Filters;

  private toPathAndQuery(pathOrUrl: string): string {
    if (pathOrUrl.startsWith('/')) return pathOrUrl;
    try {
      const u = new URL(pathOrUrl, SITE);
      return `${u.pathname}${u.search}`;
    } catch {
      return `/${pathOrUrl}`;
    }
  }

  private async fetchWithFailover(pathOrUrl: string): Promise<Response> {
    const rel = this.toPathAndQuery(pathOrUrl);
    let lastError: unknown;
    let lastResponse: Response | null = null;

    for (const host of API_HOSTS) {
      try {
        const res = await fetchApi(`${host}${rel}`);
        if (res.status === 0 || res.status >= 520) {
          lastResponse = res;
          continue;
        }
        return res;
      } catch (err) {
        lastError = err;
      }
    }

    if (lastResponse) return lastResponse;
    throw lastError instanceof Error
      ? lastError
      : new Error('Wattpad network request failed');
  }

  private async fetchJson(pathOrUrl: string): Promise<unknown> {
    const response = await this.fetchWithFailover(pathOrUrl);
    if (!response.ok)
      throw new Error(`Wattpad request failed: HTTP ${response.status}`);
    return response.json();
  }

  private getStoriesUrl(pageNo: number, language?: string): string {
    const offset = Math.max(pageNo - 1, 0) * PAGE_SIZE;
    const params = new URLSearchParams({
      offset: String(offset),
      limit: String(PAGE_SIZE),
    });
    if (language) params.set('language', language);
    return `/api/v3/stories?${params.toString()}`;
  }

  private getSearchUrl(pageNo: number, searchTerm: string): string {
    const offset = Math.max(pageNo - 1, 0) * PAGE_SIZE;
    const params = new URLSearchParams({
      query: searchTerm.trim(),
      language: String(VIETNAMESE_LANGUAGE_ID),
      limit: String(PAGE_SIZE),
      offset: String(offset),
    });
    return `/v4/search/stories?${params.toString()}`;
  }

  private getBrowseUrl(pageNo: number, genre: string): string {
    const url = new URL(`/stories/${encodeURIComponent(genre)}`, SITE);
    if (pageNo > 1) url.searchParams.set('page', String(pageNo));
    return url.toString();
  }

  private async fetchBrowseStories(
    pageNo: number,
    genre: string,
    language?: string,
  ): Promise<WattpadStory[]> {
    try {
      const offset = Math.max(pageNo - 1, 0) * PAGE_SIZE;
      const params = new URLSearchParams({
        fields: 'stories(id,title,cover,description,tags,language,user)',
        tag: genre,
        limit: String(PAGE_SIZE),
        offset: String(offset),
      });
      if (language) params.set('language', language);
      const stories = getStories(
        await this.fetchJson(`/v4/stories?${params.toString()}`),
      );
      if (stories.length > 0) return stories;
    } catch {
      // Fall back to www browse HTML if tag API fails
    }

    const res = await fetchApi(this.getBrowseUrl(pageNo, genre));
    if (!res.ok) {
      throw new Error(`Wattpad browse request failed: HTTP ${res.status}`);
    }
    return parseBrowseStories(await res.text());
  }

  private mapStories(stories: WattpadStory[]): Plugin.NovelItem[] {
    return [...stories]
      .sort(
        (storyA, storyB) =>
          getVietnameseScore(storyB) - getVietnameseScore(storyA),
      )
      .flatMap(story => {
        if (!story.title || story.id == null) return [];
        return [
          {
            name: story.title,
            path: String(story.id),
            cover: story.cover || undefined,
          },
        ];
      });
  }

  private async resolveReadingListUsername(): Promise<string> {
    const configured = String(storage.get('username') || '')
      .trim()
      .replace(/^@/, '');
    if (configured) return configured;

    const response = await this.fetchWithFailover(
      '/api/v3/internal/current_user',
    );
    if (response.ok) {
      const data = (await response.json().catch(() => null)) as {
        username?: string;
        name?: string;
        user?: { username?: string; name?: string };
      } | null;
      const detected = (
        data?.username ||
        data?.user?.username ||
        data?.name ||
        data?.user?.name ||
        ''
      ).trim();
      if (detected) return detected;
    }

    throw new Error(
      'Bạn chưa đăng nhập Wattpad. Hãy mở WebView của nguồn để đăng nhập hoặc nhập Tên tài khoản Wattpad trong Cài đặt plugin.',
    );
  }

  private async fetchReadingListStories(
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const username = await this.resolveReadingListUsername();
    const limit = 5;
    const offset = Math.max(pageNo - 1, 0) * limit;
    const listsUrl =
      `${SITE}/api/v3/users/${encodeURIComponent(username)}/lists` +
      `?fields=${encodeURIComponent('lists(id,name,numStories,stories(id,title,cover)),nextUrl')}` +
      `&limit=${limit}&offset=${offset}`;
    const listsData = await this.fetchJson(listsUrl);
    const lists =
      isRecord(listsData) && Array.isArray(listsData.lists)
        ? listsData.lists.filter(isRecord)
        : [];
    if (lists.length === 0) return [];

    const items: Plugin.NovelItem[] = [];
    const seenIds = new Set<string>();

    const pushStories = (rawStories: unknown[]) => {
      for (const story of rawStories.filter(isWattpadStory)) {
        const id = String(story.id);
        if (!story.title || seenIds.has(id)) continue;
        seenIds.add(id);
        items.push({
          name: story.title,
          path: id,
          cover: story.cover || undefined,
        });
      }
    };

    for (const list of lists) {
      const inlineStories = Array.isArray(list.stories) ? list.stories : [];
      const total = typeof list.numStories === 'number' ? list.numStories : 0;
      const listId = list.id != null ? String(list.id) : '';

      if (listId && total > inlineStories.length) {
        let nextUrl: string | null =
          `${SITE}/api/v3/lists/${encodeURIComponent(listId)}/stories` +
          `?limit=100&offset=0&fields=${encodeURIComponent('stories(id,title,cover),nextUrl')}`;
        let guard = 0;
        while (nextUrl && guard < 5) {
          guard += 1;
          const pageData = await this.fetchJson(nextUrl);
          if (isRecord(pageData) && Array.isArray(pageData.stories)) {
            pushStories(pageData.stories);
          }
          nextUrl =
            isRecord(pageData) && typeof pageData.nextUrl === 'string'
              ? pageData.nextUrl
              : null;
        }
      } else {
        pushStories(inlineStories);
      }
    }

    return items;
  }

  async popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const resolved = resolvePresetOrFilters(
      pageNo,
      options?.filters,
      options?.showLatestNovels,
    );
    if (resolved.kind === 'search') {
      return this.searchNovels(resolved.query, pageNo);
    }

    const active = resolved.filters;
    const source = active?.source?.value as string | undefined;
    if (source === 'reading-lists') {
      return this.fetchReadingListStories(pageNo);
    }

    const genre = active?.genre?.value as string | undefined;
    const language =
      (active?.language?.value as string | undefined) ??
      String(VIETNAMESE_LANGUAGE_ID);
    if (genre) {
      return this.mapStories(
        await this.fetchBrowseStories(pageNo, genre, language),
      );
    }

    const response = await this.fetchJson(this.getStoriesUrl(pageNo, language));
    return this.mapStories(getStories(response));
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const storyId = getId(novelPath);
    const response = await this.fetchJson(
      `/api/v3/stories/${encodeURIComponent(storyId)}`,
    );
    if (!isWattpadStory(response)) {
      throw new Error('Invalid Wattpad story response');
    }
    const story = response;
    const chapters = getParts(story.parts)
      .filter(part => part.draft !== true && Boolean(part.title))
      .map((part, index) => ({
        name: part.title as string,
        path: String(part.id),
        chapterNumber: index + 1,
        ...(part.createDate ? { releaseTime: part.createDate } : {}),
      }));

    const statParts: string[] = [];
    if (storage.get('showRatingInSummary') !== false) {
      if (typeof story.readCount === 'number' && story.readCount > 0) {
        statParts.push(
          `👁️ ${story.readCount.toLocaleString('en-US')} lượt đọc`,
        );
      }
      if (typeof story.voteCount === 'number' && story.voteCount > 0) {
        statParts.push(
          `⭐ ${story.voteCount.toLocaleString('en-US')} bình chọn`,
        );
      }
      if (typeof story.commentCount === 'number' && story.commentCount > 0) {
        statParts.push(
          `💬 ${story.commentCount.toLocaleString('en-US')} bình luận`,
        );
      }
    }
    const summary = [statParts.join(' · '), story.description || '']
      .filter(Boolean)
      .join('\n\n');

    return {
      name: story.title ?? storyId,
      path: String(story.id),
      cover: story.cover || undefined,
      author: story.user?.name,
      summary: summary || undefined,
      genres: Array.isArray(story.tags) ? story.tags.join(', ') : undefined,
      status: story.completed ? NovelStatus.Completed : NovelStatus.Ongoing,
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const chapterId = getId(chapterPath);
    const response = await this.fetchWithFailover(
      `/apiv2/storytext?id=${encodeURIComponent(chapterId)}`,
    );
    if (!response.ok) {
      throw new Error(
        `Wattpad chapter request failed: HTTP ${response.status}`,
      );
    }
    const html = await response.text();
    const mode = this.translateMode;
    if (mode !== 'off') {
      return this.translateChapterHtml(html, mode);
    }
    return html;
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = resolveSavedSearchCommand(searchTerm, pageNo);
    if (!query) return [];
    const response = await this.fetchJson(this.getSearchUrl(pageNo, query));
    return this.mapStories(getStories(response));
  }

  resolveUrl(path: string, isNovel?: boolean): string {
    const id = getId(path);
    return isNovel ? `${SITE}/story/${id}` : `${SITE}/${id}`;
  }
}

export default new WattpadPlugin();
