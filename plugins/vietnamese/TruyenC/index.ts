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

function checkResponse(response: Response, search = false): Response {
  if (response.ok || (search && response.status === 404)) return response;
  throw new Error(`TruyenC returned HTTP ${response.status}`);
}

function assertNoChallenge(html: string): void {
  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim().toLowerCase() : '';
  if (title && (CHALLENGE_TITLES.has(title) || /\bcloudflare\b/i.test(title))) {
    throw new Error('Cloudflare verification required in WebView');
  }
}

const categories = [
  { label: 'Truyện ma', value: '/tim-truyen-ma' },
  { label: 'Kiếm hiệp', value: '/truyen-kiem-hiep' },
  { label: 'Truyện cười', value: '/tim-truyen-cuoi' },
];

const searchKey = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();

class TruyenCPlugin implements Plugin.PluginBase {
  id = 'truyenc.com';
  name = 'Truyện C';
  icon = 'icon.png';
  site = 'https://truyenc.com';
  version = '1.0.1';
  imageRequestInit = { headers: { Referer: 'https://truyenc.com/' } };
  filters = {
    category: {
      label: 'Thể loại',
      type: FilterTypes.Picker,
      value: categories[0].value,
      options: categories,
    },
  } satisfies Filters;

  private async read(url: string, listing = false) {
    const response = checkResponse(await fetchApi(url), listing);
    if (response.status === 404) return load('');
    const html = await response.text();
    assertNoChallenge(html);
    return load(html);
  }

  private async list(
    category: string,
    page: number,
  ): Promise<Plugin.NovelItem[]> {
    const $ = await this.read(`${this.site}${category}?page=${page}`, true);
    const novels = new Map<string, Plugin.NovelItem>();
    $('a[href] > img.story-image').each((_, el) => {
      const img = $(el);
      const url = new URL(img.parent().attr('href')!, this.site);
      const name = (
        img.closest('.d-flex').find('h2').first().text() ||
        img.attr('alt') ||
        ''
      ).trim();
      if (
        !name ||
        url.origin !== this.site ||
        !/^\/truyen\/[^/]+$/.test(url.pathname)
      )
        return;
      const src = img.attr('src');
      novels.set(url.pathname, {
        name,
        path: url.pathname,
        cover: src ? new URL(src, this.site).href : undefined,
      });
    });
    return [...novels.values()];
  }

  popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ) {
    const picked = options.filters?.category?.value;
    const category =
      categories.find(entry => entry.value === picked) || categories[0];
    return this.list(category.value, pageNo);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = searchKey(searchTerm);
    if (!query || pageNo !== 1) return [];
    // No source search endpoint: match titles in the front pages of the supported catalogs.
    const groups = await Promise.all(
      categories.map(category => this.list(category.value, 1)),
    );
    const results = new Map<string, Plugin.NovelItem>();
    for (const novel of groups.flat()) {
      if (searchKey(novel.name).includes(query)) results.set(novel.path, novel);
    }
    return [...results.values()];
  }

  async parseNovel(path: string): Promise<Plugin.SourceNovel> {
    const $ = await this.read(this.resolveUrl(path));
    const name = $('.page-title h1').first().text().trim();
    if (!name) throw new Error('Novel not found');
    const cover = $('img.story-image').first().attr('src');
    const state = $('p.h6').first().text();
    const chapters = new Map<string, Plugin.ChapterItem>();
    $('.story-chap-item').each((_, el) => {
      const item = $(el);
      const href =
        item.attr('href') || item.find('a[href]').first().attr('href');
      const name = item.find('.story-chap-name').text().trim();
      if (!href || !name) return;
      const url = new URL(href, this.site);
      if (
        url.origin === this.site &&
        /^\/truyen\/[^/]+\/[^/]+$/.test(url.pathname)
      ) {
        chapters.set(url.pathname, { name, path: url.pathname });
      }
    });
    if (!chapters.size && $('.story-content').text().trim())
      chapters.set(path, { path, name });
    return {
      path,
      name,
      cover: cover ? new URL(cover, this.site).href : undefined,
      author: $('h3.h6 b').first().text().trim() || undefined,
      summary:
        $('.card-full-left p')
          .map((_, el) => $(el).text().trim())
          .get()
          .filter(Boolean)
          .join('\n') || undefined,
      status: /hoàn thành|hoàn tất/i.test(state)
        ? NovelStatus.Completed
        : /đang (ra|cập nhật)/i.test(state)
          ? NovelStatus.Ongoing
          : NovelStatus.Unknown,
      chapters: [...chapters.values()],
    };
  }

  async parseChapter(path: string): Promise<string> {
    const $ = await this.read(this.resolveUrl(path));
    const content = $('.story-content').first();
    content.find('script, style, iframe, ins, form').remove();
    const html = content.html()?.trim();
    if (!html || !content.text().trim())
      throw new Error('Chapter content is empty');
    return html;
  }

  resolveUrl(path: string): string {
    return this.site + path;
  }
}

export default new TruyenCPlugin();
