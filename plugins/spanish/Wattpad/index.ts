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
const SPANISH_LANGUAGE_ID = '5';

const WATTPAD_GENRES = [
  { label: 'Todos', value: '' },
  { label: 'Romance', value: 'romance' },
  { label: 'Fanfiction', value: 'fanfiction' },
  { label: 'LGBTQ+', value: 'lgbt' },
  { label: 'Hombres Lobo', value: 'werewolf' },
  { label: 'Novela Juvenil', value: 'teenfiction' },
  { label: 'Fantasía', value: 'fantasy' },
  { label: 'Historia Corta', value: 'shortstory' },
  { label: 'New Adult', value: 'newadult' },
  { label: 'Ficción Histórica', value: 'historicalfiction' },
  { label: 'Paranormal', value: 'paranormal' },
  { label: 'Humor', value: 'humor' },
  { label: 'Terror', value: 'horror' },
  { label: 'Misterio', value: 'mystery' },
  { label: 'Suspenso', value: 'thriller' },
  { label: 'Ciencia Ficción', value: 'sciencefiction' },
  { label: 'Aventura', value: 'adventure' },
  { label: 'No Ficción', value: 'nonfiction' },
  { label: 'Poesía', value: 'poetry' },
];

const WATTPAD_LANGUAGES = [
  { label: 'Español', value: '5' },
  { label: 'English', value: '1' },
  { label: 'Tiếng Việt', value: '19' },
  { label: 'Todos los idiomas', value: '' },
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
    (value.parts === undefined || Array.isArray(value.parts))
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
    // Fall back to raw path matching when path is not URL-shaped.
  }
  return value.match(/^\d+/)?.[0] ?? value;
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

class WattpadSpanishPlugin implements Plugin.PluginBase {
  id = 'wattpad.es';
  name = 'Wattpad';
  icon = 'icon.png';
  site = SITE;
  version = '1.0.5';

  pluginSettings: Plugin.PluginSettings = {
    username: {
      value: '',
      label:
        'Usuario de Wattpad (opcional — déjalo vacío si ya iniciaste sesión en WebView)',
      type: 'Text',
    },
    showRatingInSummary: {
      value: true,
      label: 'Mostrar lecturas, votos y comentarios en la sinopsis',
      type: 'Switch',
    },
    translateMode: {
      type: 'Select',
      label: 'Traducción de capítulos (Google Translate)',
      value: 'off',
      options: [
        { label: 'Desactivada (Original)', value: 'off' },
        { label: 'Español → English', value: 'es_en' },
        { label: 'Auto → English', value: 'auto_en' },
        { label: 'Español → Tiếng Việt', value: 'es_vi' },
        { label: 'Bilingüe (Español + English)', value: 'bilingual_es_en' },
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

    // Fallback to per-paragraph translation if Google changes newline count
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
      label: 'Origen de la lista',
      type: FilterTypes.Picker,
      value: '',
      options: [
        { label: 'Populares / Catálogo', value: '' },
        {
          label: 'Listas de lectura (Requiere sesión o usuario)',
          value: 'reading-lists',
        },
      ],
    },
    language: {
      label: 'Idioma',
      type: FilterTypes.Picker,
      value: SPANISH_LANGUAGE_ID,
      options: WATTPAD_LANGUAGES,
    },
    genre: {
      label: 'Género',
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
    if (!response.ok) {
      throw new Error(`Wattpad request failed: HTTP ${response.status}`);
    }
    return response.json();
  }

  private mapStories(stories: WattpadStory[]): Plugin.NovelItem[] {
    return stories.flatMap(story => {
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
      'No has iniciado sesión en Wattpad. Abre el plugin en WebView para iniciar sesión o ingresa tu usuario de Wattpad en la configuración.',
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
      (active?.language?.value as string | undefined) ?? SPANISH_LANGUAGE_ID;

    if (genre) {
      try {
        const offset = Math.max(pageNo - 1, 0) * PAGE_SIZE;
        const params = new URLSearchParams({
          fields: 'stories(id,title,cover,description,tags,language,user)',
          tag: genre,
          limit: String(PAGE_SIZE),
          offset: String(offset),
        });
        if (language) params.set('language', language);
        const tagResp = await this.fetchJson(
          `/v4/stories?${params.toString()}`,
        );
        const tagStories =
          isRecord(tagResp) && Array.isArray(tagResp.stories)
            ? tagResp.stories.filter(isWattpadStory)
            : [];
        if (tagStories.length > 0) return this.mapStories(tagStories);
      } catch {
        // Fall back to www browse HTML if tag API fails
      }
      const url = new URL(`/stories/${encodeURIComponent(genre)}`, SITE);
      if (pageNo > 1) url.searchParams.set('page', String(pageNo));
      const htmlRes = await fetchApi(url.toString());
      if (!htmlRes.ok) {
        throw new Error(
          `Wattpad browse request failed: HTTP ${htmlRes.status}`,
        );
      }
      return this.mapStories(parseBrowseStories(await htmlRes.text()));
    }

    const offset = Math.max(pageNo - 1, 0) * PAGE_SIZE;
    const params = new URLSearchParams({
      offset: String(offset),
      limit: String(PAGE_SIZE),
    });
    if (language) params.set('language', language);

    const response = await this.fetchJson(
      `/api/v3/stories?${params.toString()}`,
    );
    const stories =
      isRecord(response) && Array.isArray(response.stories)
        ? response.stories.filter(isWattpadStory)
        : [];
    return this.mapStories(stories);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const storyId = getId(novelPath);
    const response = await this.fetchJson(
      `/api/v3/stories/${encodeURIComponent(storyId)}`,
    );
    if (!isWattpadStory(response)) {
      throw new Error('Invalid Wattpad story response');
    }

    const parts = Array.isArray(response.parts)
      ? response.parts.filter(isWattpadPart)
      : [];
    const chapters = parts
      .filter(part => part.draft !== true && Boolean(part.title))
      .map((part, index) => ({
        name: part.title as string,
        path: String(part.id),
        chapterNumber: index + 1,
        ...(part.createDate ? { releaseTime: part.createDate } : {}),
      }));

    const statParts: string[] = [];
    if (storage.get('showRatingInSummary') !== false) {
      if (typeof response.readCount === 'number' && response.readCount > 0) {
        statParts.push(
          `👁️ ${response.readCount.toLocaleString('en-US')} lecturas`,
        );
      }
      if (typeof response.voteCount === 'number' && response.voteCount > 0) {
        statParts.push(
          `⭐ ${response.voteCount.toLocaleString('en-US')} votos`,
        );
      }
      if (
        typeof response.commentCount === 'number' &&
        response.commentCount > 0
      ) {
        statParts.push(
          `💬 ${response.commentCount.toLocaleString('en-US')} comentarios`,
        );
      }
    }
    const summary = [statParts.join(' · '), response.description || '']
      .filter(Boolean)
      .join('\n\n');

    return {
      name: response.title ?? storyId,
      path: String(response.id),
      cover: response.cover || undefined,
      author: response.user?.name,
      summary: summary || undefined,
      genres: Array.isArray(response.tags)
        ? response.tags.join(', ')
        : undefined,
      status: response.completed ? NovelStatus.Completed : NovelStatus.Ongoing,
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
    const offset = Math.max(pageNo - 1, 0) * PAGE_SIZE;
    const params = new URLSearchParams({
      query,
      language: SPANISH_LANGUAGE_ID,
      limit: String(PAGE_SIZE),
      offset: String(offset),
    });
    const response = await this.fetchJson(
      `/v4/search/stories?${params.toString()}`,
    );
    const stories =
      isRecord(response) && Array.isArray(response.stories)
        ? response.stories.filter(isWattpadStory)
        : [];
    return this.mapStories(stories);
  }

  resolveUrl(path: string, isNovel?: boolean): string {
    const id = getId(path);
    return isNovel ? `${SITE}/story/${id}` : `${SITE}/${id}`;
  }
}

export default new WattpadSpanishPlugin();
