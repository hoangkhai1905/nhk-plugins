import { fetchApi } from '@libs/fetch';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';
import { CheerioAPI, load as parseHTML } from 'cheerio';

import { Plugin } from '@/types/plugin';

import filters from './filters';
import {
  resolvePresetOrFilters,
  resolveSavedSearchCommand,
  SAVED_SEARCH_SETTINGS,
} from './presets';

const SITE = 'https://archiveofourown.org';
const REQUEST_HEADERS = {
  Cookie: 'view_adult=true',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

const VIETNAMESE_UNIQUE_CHARS =
  /[đơưĐƠƯảạấầẩẫậắằẳẵặẻẹếềểễệỉịỏọốồổỗộớờởỡợủụứừửữựỷỹỵ]/g;

function hasVietnameseText(text: string): boolean {
  const matches = text.match(VIETNAMESE_UNIQUE_CHARS);
  return Boolean(matches && matches.length >= 3);
}

function encodeHtmlEntities(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function setTagNames(
  params: URLSearchParams,
  parameter: string,
  value: string,
): void {
  const tagNames = (value || '')
    .split(',')
    .map(v => v.trim())
    .filter(Boolean);
  if (tagNames.length > 0) {
    params.set(`work_search[${parameter}]`, tagNames.join(','));
  }
}

function extractInlineComments($: CheerioAPI, limit = 5): string[] {
  const lines: string[] = [];
  $('#comments_placeholder li.comment')
    .slice(0, limit)
    .each((_, el) => {
      const authorEl = $(el).find('h4.heading.byline a').first();
      const author =
        authorEl.text().trim() ||
        $(el)
          .find('h4.heading.byline')
          .first()
          .text()
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 40) ||
        'Guest';
      const content = $(el)
        .find('blockquote.userstuff')
        .first()
        .text()
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180);
      if (content) {
        lines.push(`• ${author}: ${content}`);
      }
    });
  return lines;
}

class ArchiveOfOurOwnPlugin implements Plugin.PluginBase {
  id = 'archiveofourown';
  name = 'Archive Of Our Own';
  icon = 'icon.png';
  site = SITE;
  version = '1.0.1';
  filters = filters;

  pluginSettings: Plugin.PluginSettings = {
    translateMode: {
      type: 'Select',
      label: 'Dịch chương (Google Translate)',
      value: 'auto_en',
      options: [
        {
          label: 'Tự động → Tiếng Anh (Trừ Tiếng Việt)',
          value: 'auto_en',
        },
        {
          label: 'Song ngữ (Gốc + Tiếng Anh, trừ Tiếng Việt)',
          value: 'bilingual_en',
        },
        { label: 'Tắt (Giữ nguyên bản gốc)', value: 'off' },
        { label: 'Tự động → Tiếng Việt', value: 'auto_vi' },
      ],
    },
    searchLanguage: {
      type: 'Select',
      label: 'Ngôn ngữ khi tìm kiếm (Search Language)',
      value: '',
      options: [
        { label: 'All Languages (Đa ngôn ngữ)', value: '' },
        { label: 'English', value: 'en' },
        { label: 'Tiếng Việt', value: 'vi' },
        { label: 'Español', value: 'es' },
        { label: '中文-普通话 國語', value: 'zh' },
        { label: '日本語', value: 'ja' },
        { label: '한국어', value: 'ko' },
        { label: 'Français', value: 'fr' },
        { label: 'Deutsch', value: 'de' },
        { label: 'Русский', value: 'ru' },
      ],
    },
    username: {
      value: '',
      label: 'Tên tài khoản AO3 (tùy chọn — bỏ trống nếu đã đăng nhập WebView)',
      type: 'Text',
    },
    showRatingInSummary: {
      value: true,
      label: 'Hiện Kudos, Bookmarks, Hits & Bình luận trong tóm tắt',
      type: 'Switch',
    },
    showChapterComments: {
      value: false,
      label: 'Hiện bình luận ở cuối chương',
      type: 'Switch',
    },
    ...SAVED_SEARCH_SETTINGS,
  };

  private get translateMode(): string {
    const val = storage.get('translateMode');
    return typeof val === 'string' && val ? val : 'auto_en';
  }

  private get searchLanguage(): string {
    const val = storage.get('searchLanguage');
    return typeof val === 'string' ? val : '';
  }

  private get showRatingInSummary(): boolean {
    return storage.get('showRatingInSummary') !== false;
  }

  private get showChapterComments(): boolean {
    return Boolean(storage.get('showChapterComments'));
  }

  private normalizePath(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed) return '/';
    if (/^https?:\/\//i.test(trimmed)) {
      const u = new URL(trimmed);
      return `${u.pathname}${u.search}`;
    }
    return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  }

  private async fetchHtml(
    url: string,
    retriedAdult = false,
  ): Promise<{ $: CheerioAPI; html: string; finalUrl: string }> {
    const res = await fetchApi(url, { headers: REQUEST_HEADERS });
    const html = await res.text();
    const finalUrl = res.url || url;

    if (res.status === 404) {
      throw new Error('Không tìm thấy trang hoặc tác phẩm trên AO3 (404).');
    }
    if (
      res.status === 429 ||
      (html.length < 2000 && /Retry later/i.test(html))
    ) {
      throw new Error(
        'AO3 đang giới hạn tần suất (HTTP 429). Vui lòng đợi vài giây rồi thử lại.',
      );
    }
    if (res.status === 503 && /Page Responding Too Slowly/i.test(html)) {
      throw new Error(
        'AO3 phản hồi chậm (503). Hãy chọn thêm Language hoặc Tag/Từ khóa trong Bộ lọc để thu hẹp tìm kiếm.',
      );
    }
    const pageTitle = (html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '')
      .trim()
      .toLowerCase();
    if (
      res.status === 403 ||
      res.status === 503 ||
      /^(?:just a moment|attention required|bot verification|one moment|un instant|redirecting)/i.test(
        pageTitle,
      ) ||
      /\bcloudflare\b/i.test(pageTitle)
    ) {
      throw new Error(
        'AO3 yêu cầu xác thực bảo mật. Hãy mở WebView của nguồn để kiểm tra rồi thử lại.',
      );
    }

    const hasChapters = html.includes('id="chapters"');
    if (
      !hasChapters &&
      (/restricted=true/i.test(html) || /\/users\/login/i.test(finalUrl))
    ) {
      throw new Error(
        'Tác phẩm hoặc trang này yêu cầu đăng nhập AO3. Hãy mở WebView của nguồn để đăng nhập trước.',
      );
    }
    if (!hasChapters && html.includes('could have adult content')) {
      if (!retriedAdult) {
        const retryUrl = new URL(finalUrl, SITE);
        retryUrl.searchParams.set('view_adult', 'true');
        const origParams = new URL(url, SITE).searchParams;
        if (origParams.get('show_comments') === 'true') {
          retryUrl.searchParams.set('show_comments', 'true');
        }
        return this.fetchHtml(retryUrl.toString(), true);
      }
      throw new Error(
        'AO3 yêu cầu xác nhận nội dung 18+. Hãy mở WebView của nguồn xác nhận một lần rồi thử lại.',
      );
    }
    if (!res.ok) {
      throw new Error(`AO3 returned HTTP ${res.status}`);
    }

    return { $: parseHTML(html), html, finalUrl };
  }

  private parseWorkList($: CheerioAPI): Plugin.NovelItem[] {
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();

    $('li.work, li.bookmark').each((_, ele) => {
      const card = $(ele);
      const link = card.find('h4.heading > a[href^="/works/"]').first();
      const name = link.text().trim();
      const href = link.attr('href')?.trim();
      if (!href || !name) return;

      const cleanPath = href.replace(/^\//, '').split('?')[0];
      if (!/^works\/\d+/.test(cleanPath) || seen.has(cleanPath)) return;
      seen.add(cleanPath);

      novels.push({
        name,
        path: cleanPath,
      });
    });

    if (novels.length > 0) return novels;

    // Subscriptions list (dl.subscription dt a[href^="/works/"])
    $('dl.subscription dt a[href^="/works/"]').each((_, ele) => {
      const href = $(ele).attr('href')?.trim();
      const name = $(ele).text().trim();
      if (!href || !name) return;
      const cleanPath = href.replace(/^\//, '').split('?')[0];
      if (seen.has(cleanPath)) return;
      seen.add(cleanPath);
      novels.push({ name, path: cleanPath });
    });

    return novels;
  }

  private async resolveUsername(): Promise<string> {
    const configured = String(storage.get('username') || '')
      .trim()
      .replace(/^@/, '');
    if (configured) return configured;

    const { $ } = await this.fetchHtml(`${SITE}/`);
    const greetingLink = $('#greeting a[href^="/users/"]').first().attr('href');
    const match = greetingLink?.match(/^\/users\/([^/?#]+)/);
    if (match?.[1]) {
      return decodeURIComponent(match[1]);
    }

    throw new Error(
      'Bạn chưa đăng nhập AO3. Hãy mở WebView của nguồn để đăng nhập hoặc nhập Tên tài khoản AO3 trong Cài đặt plugin.',
    );
  }

  private async fetchUserShelf(
    source: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const username = encodeURIComponent(await this.resolveUsername());
    let path = '';
    if (source === 'bookmarks') {
      path = `/users/${username}/bookmarks?page=${pageNo}`;
    } else if (source === 'subscriptions') {
      path = `/users/${username}/subscriptions?type=works&page=${pageNo}`;
    } else if (source === 'to-read') {
      path = `/users/${username}/readings?show=to-read&page=${pageNo}`;
    } else {
      path = `/users/${username}/readings?page=${pageNo}`;
    }

    const { $ } = await this.fetchHtml(`${SITE}${path}`);
    return this.parseWorkList($);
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

    const applied = resolved.filters;
    const source = applied?.source?.value || '';
    if (
      source === 'bookmarks' ||
      source === 'subscriptions' ||
      source === 'to-read' ||
      source === 'history'
    ) {
      return this.fetchUserShelf(source, pageNo);
    }

    const language = applied?.language?.value ?? filters.language.value;
    const sortCol = options?.showLatestNovels
      ? 'revised_at'
      : applied?.sort?.value || filters.sort.value;
    const sortDir = applied?.sortdir?.value || filters.sortdir.value;
    const ratings = applied?.ratings?.value || '';
    const completion = applied?.completion?.value || '';
    const crossover = applied?.crossover?.value || '';
    const categories = applied?.categories?.value || [];
    const warnings = applied?.warningsFilter?.value || [];
    const fandoms = applied?.fandoms?.value || '';
    const characters = applied?.characters?.value || '';
    const relationships = applied?.relationships?.value || '';
    const additionalTags = applied?.additionalTags?.value || '';
    const excludedTags = applied?.excludedTags?.value || '';
    const singlechap = Boolean(applied?.singlechap?.value);
    const author = applied?.author?.value || '';
    const dateFilter = applied?.dateFilter?.value?.trim() || '';
    const dateIncrements =
      applied?.dateIncrements?.value || filters.dateIncrements.value;
    const words = applied?.words?.value || '';
    const hits = applied?.hits?.value || '';
    const bookmarks = applied?.bookmarks?.value || '';
    const comments = applied?.comments?.value || '';
    const kudos = applied?.kudos?.value || '';

    const params = new URLSearchParams({
      commit: 'Search',
      page: String(pageNo),
      'work_search[sort_column]': sortCol,
      'work_search[sort_direction]': sortDir,
    });
    if (language) params.set('work_search[language_id]', language);
    if (ratings) params.set('work_search[rating_ids]', ratings);
    if (completion) params.set('work_search[complete]', completion);
    if (crossover) params.set('work_search[crossover]', crossover);
    for (const c of categories) {
      params.append('work_search[category_ids][]', c);
    }
    for (const w of warnings) {
      params.append('work_search[archive_warning_ids][]', w);
    }
    setTagNames(params, 'fandom_names', fandoms);
    setTagNames(params, 'character_names', characters);
    setTagNames(params, 'relationship_names', relationships);
    setTagNames(params, 'freeform_names', additionalTags);
    setTagNames(params, 'excluded_tag_names', excludedTags);
    if (singlechap) params.set('work_search[single_chapter]', '1');
    if (author) params.set('work_search[creators]', author);
    if (dateFilter && dateIncrements) {
      params.set(
        'work_search[revised_at]',
        `${dateFilter} ${dateIncrements.replace(/\+/g, ' ')}`,
      );
    }
    const defaultHits =
      !hits &&
      !language &&
      !author &&
      !fandoms &&
      !characters &&
      !relationships &&
      !additionalTags &&
      !words &&
      !bookmarks &&
      !comments &&
      !kudos &&
      !dateFilter
        ? sortCol === 'revised_at' || sortCol === 'created_at'
          ? '>0'
          : '>1000'
        : hits;
    if (words) params.set('work_search[word_count]', words);
    if (defaultHits) params.set('work_search[hits]', defaultHits);
    if (bookmarks) params.set('work_search[bookmarks_count]', bookmarks);
    if (comments) params.set('work_search[comments_count]', comments);
    if (kudos) params.set('work_search[kudos_count]', kudos);

    const { $ } = await this.fetchHtml(
      `${SITE}/works/search?${params.toString()}`,
    );
    return this.parseWorkList($);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = resolveSavedSearchCommand(searchTerm, pageNo);
    if (!query) return [];

    // Direct work URL or /works/<id>
    const workMatch = query.match(/(?:^|\/)works\/(\d+)/i);
    if (workMatch?.[1]) {
      const workPath = `works/${workMatch[1]}`;
      const { $ } = await this.fetchHtml(`${SITE}/${workPath}?view_adult=true`);
      const title = $('h2.title').text().trim() || `AO3 Work ${workMatch[1]}`;
      return pageNo === 1 ? [{ name: title, path: workPath }] : [];
    }

    const params = new URLSearchParams({
      commit: 'Search',
      page: String(pageNo),
    });
    const lang = this.searchLanguage;
    if (lang) params.set('work_search[language_id]', lang);

    const authorPrefix = query.match(/^(?:author:|creator:|@)\s*(.+)$/i);
    if (authorPrefix?.[1]) {
      params.set('work_search[creators]', authorPrefix[1].trim());
      params.set('work_search[sort_column]', 'kudos_count');
    } else {
      params.set('work_search[query]', query);
    }

    const { $ } = await this.fetchHtml(
      `${SITE}/works/search?${params.toString()}`,
    );
    return this.parseWorkList($);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = this.normalizePath(novelPath).split('?')[0];
    const workUrl = new URL(cleanPath, SITE);
    workUrl.searchParams.set('view_adult', 'true');
    if (this.showRatingInSummary) {
      workUrl.searchParams.set('show_comments', 'true');
    }

    const navUrl = new URL(
      workUrl.pathname.replace(/\/$/, '') + '/navigate',
      SITE,
    );
    navUrl.searchParams.set('view_adult', 'true');

    const [{ $ }, { $: $nav }] = await Promise.all([
      this.fetchHtml(workUrl.toString()),
      this.fetchHtml(navUrl.toString()),
    ]);

    const name = $('h2.title').first().text().trim() || 'Untitled';
    const byline = $('.byline');
    const authors = byline
      .find('a[rel="author"]')
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(Boolean);
    const author =
      authors.join(', ') || byline.first().text().trim() || undefined;

    const tagText = (selector: string) =>
      $(selector)
        .map((_, el) => $(el).text().trim())
        .get()
        .filter(Boolean);

    const genres = [
      ...tagText('dd.fandom.tags li a.tag'),
      ...tagText('dd.category.tags li a.tag'),
      ...tagText('dd.freeform.tags li a.tag'),
    ]
      .filter((tag, idx, all) => all.indexOf(tag) === idx)
      .join(',');

    const statusText = $('dt.status').text();
    const status = statusText.includes('Updated')
      ? NovelStatus.Ongoing
      : NovelStatus.Completed;

    const summaryBlock = $('.summary blockquote.userstuff').clone();
    summaryBlock.find('br').replaceWith('\n');
    summaryBlock.find('p').each((_, el) => {
      $(el).append('\n\n');
    });
    const baseSummary = summaryBlock
      .text()
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    let summary = baseSummary;
    if (this.showRatingInSummary) {
      const kudos = $('dl.stats dd.kudos').first().text().trim();
      const bookmarks = $('dl.stats dd.bookmarks').first().text().trim();
      const commentsCount = $('dl.stats dd.comments').first().text().trim();
      const hits = $('dl.stats dd.hits').first().text().trim();
      const words = $('dl.stats dd.words').first().text().trim();
      const chaptersStat = $('dl.stats dd.chapters').first().text().trim();
      const lang = $('dd.language').first().text().trim();

      const statParts: string[] = [];
      if (kudos) statParts.push(`⭐ ${kudos} kudos`);
      if (bookmarks) statParts.push(`🔖 ${bookmarks} bookmarks`);
      if (commentsCount) statParts.push(`💬 ${commentsCount} comments`);
      if (hits) statParts.push(`👁️ ${hits} hits`);
      if (words) statParts.push(`📝 ${words} words`);
      if (chaptersStat) statParts.push(`📖 ${chaptersStat}`);
      if (lang) statParts.push(`🌐 ${lang}`);

      const metaRows = [
        ['Fandom', tagText('dd.fandom.tags li a.tag').join(' · ')],
        ['Rating', tagText('dd.rating.tags li a.tag').join(' · ')],
        ['Warnings', tagText('dd.warning.tags li a.tag').join(' · ')],
        ['Series', tagText('dd.series li a.tag').join(' · ')],
        ['Relationships', tagText('dd.relationship.tags li a.tag').join(' · ')],
        ['Characters', tagText('dd.character.tags li a.tag').join(' · ')],
      ]
        .filter(([, val]) => Boolean(val))
        .map(([label, val]) => `${label}: ${val}`);

      const inlineComments = extractInlineComments($, 5);
      const sections: string[] = [];
      if (statParts.length > 0) sections.push(statParts.join(' · '));
      if (baseSummary) sections.push(baseSummary);
      if (metaRows.length > 0) sections.push(metaRows.join('\n'));
      if (inlineComments.length > 0) {
        sections.push(`--- Bình luận mới ---\n${inlineComments.join('\n')}`);
      }
      summary = sections.join('\n\n');
    }

    const chapters: Plugin.ChapterItem[] = [];
    $nav('ol.index li').each((i, el) => {
      const a = $nav(el).find('a');
      const href = a.attr('href')?.trim();
      if (!href) return;
      const releaseTimeText = $nav(el)
        .find('span.datetime')
        .text()
        .replace(/[()]/g, '')
        .trim();
      chapters.push({
        name: a.text().trim() || `Chapter ${i + 1}`,
        path: href.replace(/^\//, ''),
        chapterNumber: i + 1,
        releaseTime: releaseTimeText
          ? new Date(releaseTimeText).toISOString()
          : null,
      });
    });

    if (chapters.length === 0) {
      if (!$('h2.title').length) {
        throw new Error('AO3 trả về trang không chứa thông tin tác phẩm.');
      }
      const releaseTimeText = $('.wrapper dd.published').text().trim();
      chapters.push({
        name,
        path: cleanPath.replace(/^\//, ''),
        chapterNumber: 1,
        releaseTime: releaseTimeText
          ? new Date(releaseTimeText).toISOString()
          : null,
      });
    }

    return {
      path: cleanPath.replace(/^\//, ''),
      name,
      author,
      summary,
      genres,
      status,
      chapters,
    };
  }

  private async requestTranslation(
    text: string,
    sl: string,
    tl: string,
  ): Promise<{ text: string; detectedLang?: string } | null> {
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

  private async translateLines(
    lines: string[],
    tl: string,
    skipVietnamese: boolean,
  ): Promise<{ lines: string[]; detectedLang?: string }> {
    const joined = lines.join('\n');
    const resp = await this.requestTranslation(joined, 'auto', tl);
    if (resp) {
      const langLower = resp.detectedLang?.toLowerCase();
      if (skipVietnamese && langLower === 'vi') {
        return { lines, detectedLang: 'vi' };
      }
      if (tl === 'en' && langLower === 'en') {
        return { lines, detectedLang: 'en' };
      }
      const split = resp.text.split('\n');
      if (split.length === lines.length) {
        return {
          lines: split.map(s => s.trim()),
          detectedLang: resp.detectedLang,
        };
      }
      if (lines.length === 1) {
        return { lines: [resp.text.trim()], detectedLang: resp.detectedLang };
      }
    }

    const fallbackLines = await Promise.all(
      lines.map(async line => {
        const single = await this.requestTranslation(line, 'auto', tl);
        if (!single) return line;
        const langLower = single.detectedLang?.toLowerCase();
        if (skipVietnamese && langLower === 'vi') return line;
        if (tl === 'en' && langLower === 'en') return line;
        return single.text.trim();
      }),
    );
    return { lines: fallbackLines, detectedLang: resp?.detectedLang };
  }

  private async translateChapterHtml(
    html: string,
    workLang: string,
    mode: string,
  ): Promise<string> {
    if (mode === 'off') return html;

    const targetLang = mode === 'auto_vi' ? 'vi' : 'en';
    const isBilingual = mode === 'bilingual_en';
    const skipVietnamese = targetLang === 'en';
    const langLower = workLang.toLowerCase();

    if (
      skipVietnamese &&
      (langLower.includes('tiếng việt') || langLower.includes('vietnamese'))
    ) {
      return html;
    }
    if (targetLang === 'en' && langLower === 'english') {
      return html;
    }
    if (
      targetLang === 'vi' &&
      (langLower.includes('tiếng việt') || langLower.includes('vietnamese'))
    ) {
      return html;
    }

    const $ = parseHTML(html, null, false);
    const fullText = $.root().text();
    if (skipVietnamese && hasVietnameseText(fullText)) {
      return html;
    }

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
      // Compact chunk limit safe for CJK/Cyrillic/Latin percent-encoding
      const maxLen = /[\u3000-\u9FFF\uAC00-\uD7AF\u0400-\u04FF]/.test(item.text)
        ? 300
        : 850;
      if (current.length > 0 && curLen + item.text.length + 1 > maxLen) {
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
      const results = await Promise.all(
        batch.map(chunk =>
          this.translateLines(
            chunk.map(c => c.text),
            targetLang,
            skipVietnamese,
          ),
        ),
      );
      for (let b = 0; b < batch.length; b++) {
        const chunk = batch[b];
        const res = results[b];
        const detected = res.detectedLang?.toLowerCase();
        if (skipVietnamese && detected === 'vi') continue;
        if (targetLang === 'en' && detected === 'en') continue;

        for (let k = 0; k < chunk.length; k++) {
          const out = res.lines[k];
          if (!out || out === chunk[k].text) continue;
          if (isBilingual) {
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

  async parseChapter(chapterPath: string): Promise<string> {
    const url = new URL(this.normalizePath(chapterPath), SITE);
    url.searchParams.set('view_adult', 'true');
    if (this.showChapterComments) {
      url.searchParams.set('show_comments', 'true');
    }

    const { $ } = await this.fetchHtml(url.toString());
    const workLang = $('dd.language').first().text().trim();

    $('h3.title').each((_, el) => {
      const $h3 = $(el);
      const $a = $h3.find('a');
      $a.removeAttr('href');
      const aText = $a.text().trim();
      const nextSiblingText = $h3
        .contents()
        .filter((__, node) => node.nodeType === 3)
        .text()
        .trim();
      $h3.html(
        `${encodeHtmlEntities(aText)}<br>${encodeHtmlEntities(nextSiblingText)}`,
      );
    });
    $('h3.landmark.heading#work').remove();

    let chapterHtml =
      $('div#chapters > div').html() || $('div#chapters').html() || '';
    if (!chapterHtml.trim()) {
      throw new Error('Không tìm thấy nội dung chương trên AO3.');
    }

    const mode = this.translateMode;
    if (mode !== 'off') {
      chapterHtml = await this.translateChapterHtml(
        chapterHtml,
        workLang,
        mode,
      );
    }

    if (this.showChapterComments) {
      const comments = extractInlineComments($, 5);
      if (comments.length > 0) {
        const listHtml = comments
          .map(c => `<p>${encodeHtmlEntities(c)}</p>`)
          .join('\n');
        chapterHtml += `\n<hr/><div class="ao3-comments"><h4>Bình luận bạn đọc</h4>${listHtml}</div>`;
      }
    }

    return chapterHtml;
  }

  resolveUrl(path: string, isNovel?: boolean): string {
    const clean = this.normalizePath(path);
    const u = new URL(clean, SITE);
    u.searchParams.set('view_adult', 'true');
    return u.toString();
  }
}

export default new ArchiveOfOurOwnPlugin();
