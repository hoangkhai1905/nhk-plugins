import { fetchApi } from '@libs/fetch';
import { type Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import { load } from 'cheerio';

import type { Plugin } from '@/types/plugin';

const CHALLENGE_TITLES = new Set([
  'bot verification',
  'you are being redirected...',
  'un instant...',
  'one moment...',
  'just a moment...',
  'redirecting...',
  'attention required! | cloudflare',
]);

function checkResponse(response: Response): Response {
  if (response.ok) return response;
  throw new Error(`AppTruyenChu returned HTTP ${response.status}`);
}

function assertNoChallenge(html: string): void {
  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim().toLowerCase() : '';
  if (title && (CHALLENGE_TITLES.has(title) || /\bcloudflare\b/i.test(title))) {
    throw new Error('Cloudflare verification required in WebView');
  }
}

type ChapterOption = { slugId?: unknown; label?: unknown };

class AppTruyenChuPlugin implements Plugin.PluginBase {
  id = 'apptruyenchu.app';
  name = 'App Truyện Chữ';
  icon = 'icon.png';
  site = 'https://apptruyenchu.app';
  version = '1.1.1';
  filters = {
    genre: {
      label: 'Thể loại',
      type: FilterTypes.Picker,
      value: '',
      options: [
        { label: 'Tất cả', value: '' },
        { label: 'Ngôn tình', value: 'ngon-tinh' },
        { label: 'Huyền huyễn', value: 'huyen-huyen' },
        { label: 'Đô thị', value: 'do-thi' },
        { label: 'Xuyên không', value: 'xuyen-khong' },
        { label: 'Cổ đại', value: 'co-dai' },
        { label: 'Hệ thống', value: 'he-thong' },
        { label: 'Tiên hiệp', value: 'tien-hiep' },
        { label: 'Hiện đại', value: 'hien-dai' },
        { label: 'Đam mỹ', value: 'dam-my' },
        { label: 'Sủng', value: 'sung' },
      ],
    },
    status: {
      label: 'Trạng thái',
      type: FilterTypes.Picker,
      value: '',
      options: [
        { label: 'Tất cả', value: '' },
        { label: 'Đang ra', value: 'UPDATING' },
        { label: 'Hoàn thành', value: 'COMPLETED' },
      ],
    },
  } satisfies Filters;

  private chapterAction?: Promise<string>;

  private async loadPage(url: string) {
    const response = checkResponse(await fetchApi(url));
    const html = await response.text();
    assertNoChallenge(html);
    return { $: load(html), html };
  }

  private coverUrl(src?: string) {
    if (!src) return undefined;
    const url = new URL(src, this.site);
    const image =
      url.origin === this.site && url.pathname === '/_next/image'
        ? new URL(url.searchParams.get('url') || src, this.site)
        : url;
    return /^https?:$/.test(image.protocol) ? image.href : undefined;
  }

  private async list(params: URLSearchParams): Promise<Plugin.NovelItem[]> {
    const { $ } = await this.loadPage(`${this.site}/truyen?${params}`);
    const novels = new Map<string, Plugin.NovelItem>();
    // Streamed Next.js cards may arrive in a hidden segment outside <main>.
    $(
      'main a[href^="/truyen/"], div[hidden][id^="S:"] a[href^="/truyen/"]',
    ).each((_, el) => {
      const link = $(el);
      const { pathname: path } = new URL(link.attr('href')!, this.site);
      const name = link.find('h3').text().trim();
      if (/^\/truyen\/[^/]+$/.test(path) && name && !novels.has(path)) {
        novels.set(path, {
          path,
          name,
          cover: this.coverUrl(link.find('img').attr('src')),
        });
      }
    });
    return [...novels.values()];
  }

  popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ) {
    const params = new URLSearchParams({
      page: String(pageNo),
      sort: options.showLatestNovels ? '1' : '5',
    });
    const cate = options.filters?.genre?.value;
    const status = options.filters?.status?.value;
    if (cate) params.set('cate', cate);
    if (status) params.set('status', status);
    return this.list(params);
  }

  searchNovels(searchTerm: string, pageNo: number) {
    const keyword = searchTerm.trim();
    return keyword
      ? this.list(new URLSearchParams({ keyword, page: String(pageNo) }))
      : Promise.resolve([]);
  }

  private async findChapterAction($: ReturnType<typeof load>) {
    // Next.js assigns a new action ID when the site redeploys.
    const chunks = new Set(
      $('script[src^="/_next/static/chunks/"]')
        .map((_, el) => $(el).attr('src'))
        .get(),
    );
    const actions = await Promise.all(
      [...chunks].map(async path => {
        try {
          const response = await fetchApi(this.site + path);
          if (!response.ok) return undefined;
          return (await response.text()).match(
            /createServerReference\)\(\s*["']([a-f0-9]{40}(?:[a-f0-9]{2})?)["'][^;]{0,180}["']fetchChaptersOfBook["']/,
          )?.[1];
        } catch {
          return undefined;
        }
      }),
    );
    const action = actions.find(Boolean);
    if (!action) throw new Error('Could not find fetchChaptersOfBook action');
    return action;
  }

  private async chapters(
    url: string,
    path: string,
    bookId: string,
    $: ReturnType<typeof load>,
  ) {
    try {
      const action = await (this.chapterAction ??= this.findChapterAction($));
      const response = checkResponse(
        await fetchApi(url, {
          method: 'POST',
          headers: {
            Accept: 'text/x-component',
            'Content-Type': 'text/plain;charset=UTF-8',
            'Next-Action': action,
          },
          body: JSON.stringify([bookId]),
        }),
      );
      const row = (await response.text())
        .split('\n')
        .find(line => line.startsWith('1:'));
      let options: unknown;
      try {
        options = JSON.parse(row?.slice(2) || 'null');
      } catch {
        throw new Error('Invalid chapter list JSON response');
      }
      if (!Array.isArray(options))
        throw new Error('Invalid chapter list response');
      const chapters = new Map<string, Plugin.ChapterItem>();
      for (const option of options as (ChapterOption | null)[]) {
        if (
          typeof option?.slugId !== 'string' ||
          typeof option.label !== 'string'
        )
          continue;
        const name = option.label.trim();
        if (
          !name ||
          !/^[^/\\?#]+$/.test(option.slugId) ||
          /^\.{1,2}$/.test(option.slugId)
        )
          continue;
        const chapterPath = `${path}/${option.slugId}`;
        chapters.set(chapterPath, { name, path: chapterPath });
      }
      return [...chapters.values()];
    } catch (error) {
      this.chapterAction = undefined;
      throw error;
    }
  }

  async parseNovel(path: string): Promise<Plugin.SourceNovel> {
    const url = this.resolveUrl(path);
    const { $, html } = await this.loadPage(url);
    const title = $('main h1').first();
    const name = title.text().trim();
    const bookId = html.match(
      /\\?"bookId\\?"\s*:\s*\\?"([a-f0-9]{24})\\?"/,
    )?.[1];
    if (!name || !bookId) throw new Error('Invalid novel page response');
    const statusText = title.siblings('p').last().text().trim().toLowerCase();
    const genres = new Set(
      $('main a[href^="/truyen?cate="]')
        .map((_, el) => $(el).text().trim())
        .get(),
    );
    return {
      name,
      path,
      cover: this.coverUrl($('meta[property="og:image"]').attr('content')),
      author: title.next('p').text().trim() || undefined,
      summary:
        $('main section p.whitespace-pre-line').first().text().trim() ||
        undefined,
      genres: [...genres].filter(Boolean).join(',') || undefined,
      status: /hoàn thành|hoàn tất/.test(statusText)
        ? NovelStatus.Completed
        : statusText.includes('đang ra')
          ? NovelStatus.Ongoing
          : NovelStatus.Unknown,
      chapters: await this.chapters(url, path, bookId, $),
    };
  }

  async parseChapter(path: string): Promise<string> {
    const { $ } = await this.loadPage(this.resolveUrl(path));
    const content = $('main article div.reader-text').first();
    content.find('script, style, iframe, button, form').remove();
    const html = content.html()?.trim();
    if (!html || !content.text().trim()) {
      const article = $('main article').text();
      throw new Error(
        /chương.*(kho[áả]|đăng nhập)|mở kho[áả]/i.test(article)
          ? 'Chapter requires login or unlock'
          : 'Chapter content is empty',
      );
    }
    return `<div style="white-space:pre-wrap">${html}</div>`;
  }

  resolveUrl(path: string): string {
    return this.site + path;
  }
}

export default new AppTruyenChuPlugin();
