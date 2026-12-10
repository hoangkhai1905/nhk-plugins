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
  throw new Error(`Truyen4U returned HTTP ${response.status}`);
}

function assertNoChallenge(html: string): void {
  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim().toLowerCase() : '';
  if (title && (CHALLENGE_TITLES.has(title) || /\bcloudflare\b/i.test(title))) {
    throw new Error('Cloudflare verification required in WebView');
  }
}

class Truyen4UPlugin implements Plugin.PluginBase {
  id = 'truyen4u.com';
  name = 'Truyen4U';
  icon = 'icon.png';
  site = 'https://truyen4u.com';
  version = '1.1.3';
  imageRequestInit = { headers: { Referer: 'https://truyen4u.com/' } };
  filters = {
    genre: {
      label: 'Thể loại',
      type: FilterTypes.Picker,
      value: 'ngon-tinh',
      options: [
        { label: 'Phiêu Lưu', value: 'phieu-luu' },
        { label: 'Hành Động', value: 'hanh-dong' },
        { label: 'Viễn Tưởng', value: 'vien-tuong' },
        { label: 'Bí Ẩn', value: 'bi-an' },
        { label: 'Hài Hước', value: 'hai-huoc' },
        { label: 'Cổ Điển', value: 'co-dien' },
        { label: 'Lịch Sử', value: 'lich-su' },
        { label: 'Tiểu Thuyết', value: 'tieu-thuyet' },
        { label: 'Truyện Ngắn', value: 'truyen-ngan' },
        { label: 'Ngôn Tình', value: 'ngon-tinh' },
        { label: 'Kinh Dị', value: 'kinh-di' },
        { label: 'Siêu Nhiên', value: 'sieu-nhien' },
      ],
    },
  } satisfies Filters;

  private async page(url: string, list = false) {
    const response = checkResponse(await fetchApi(url), list);
    if (response.status === 404) return load('');
    const html = await response.text();
    assertNoChallenge(html);
    return load(html);
  }

  private async list(path: string): Promise<Plugin.NovelItem[]> {
    const $ = await this.page(this.resolveUrl(path), true);
    const stories = $('.storylist .story');
    const novels = new Map<string, Plugin.NovelItem>();
    stories.each((_, el) => {
      const story = $(el);
      const link = story.find('h2 a').first();
      const href = link.attr('href') || story.find('a.thumbnail').attr('href');
      const name = link.text().trim();
      if (!href || !name) return;
      const url = new URL(href, this.site);
      if (url.origin !== this.site || !/^\/[^/]+-\d+\/$/.test(url.pathname))
        return;
      const img = story.find('a.thumbnail img').first();
      const src = img.attr('data-src') || img.attr('src');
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
    if (!Number.isSafeInteger(pageNo) || pageNo < 1) return Promise.resolve([]);
    const genre = options.filters?.genre?.value;
    const selected = this.filters.genre.options.find(
      option => option.value === genre,
    );
    // The homepage only has fixed previews, not a paginated all-genres list.
    // Fall back for callers still sending the old empty "Tất cả" value.
    const path = `/the-loai/${selected?.value || this.filters.genre.value}/`;
    const params = new URLSearchParams();
    if (options.showLatestNovels) params.set('filter', 'new');
    if (pageNo > 1) params.set('page', String(pageNo));
    const query = params.toString();
    return this.list(query ? `${path}?${query}` : path);
  }

  searchNovels(searchTerm: string, pageNo: number) {
    const query = searchTerm.trim();
    return query
      ? this.list(`/tim-kiem/${encodeURIComponent(query)}?page=${pageNo}`)
      : Promise.resolve([]);
  }

  async parseNovel(path: string): Promise<Plugin.SourceNovel> {
    const $ = await this.page(this.resolveUrl(path));
    const name = $('h1.title').first().text().trim();
    if (!name) throw new Error('Novel not found');
    const cover = $('.center.thumb img, img[itemprop="image"]')
      .first()
      .attr('src');
    const state = $('p.story_completed').text().trim();
    const chapters = new Map<string, Plugin.ChapterItem>();
    // The last chapter list is the full table of contents, not the recent preview.
    $('.chapters')
      .last()
      .find('li a[href]')
      .each((_, el) => {
        const a = $(el);
        const url = new URL(a.attr('href')!, this.site);
        const name = a.text().trim();
        if (
          url.origin === this.site &&
          url.pathname.startsWith(path) &&
          url.pathname !== path &&
          name
        ) {
          chapters.set(url.pathname, { path: url.pathname, name });
        }
      });
    return {
      path,
      name,
      cover: cover ? new URL(cover, this.site).href : undefined,
      author: $('p.author a').first().text().trim() || undefined,
      genres:
        $('p.story_categories a')
          .map((_, el) => $(el).text().trim())
          .get()
          .join(',') || undefined,
      summary: $('.description').first().text().trim() || undefined,
      status: /hoàn thành|hoàn tất/i.test(state)
        ? NovelStatus.Completed
        : /đang cập nhật|đang ra/i.test(state)
          ? NovelStatus.Ongoing
          : NovelStatus.Unknown,
      chapters: [...chapters.values()],
    };
  }

  async parseChapter(path: string): Promise<string> {
    const $ = await this.page(this.resolveUrl(path));
    const content = $('.chapter-content, .chapter-body').first();
    content.find('script, style, form, iframe, ins, .chapter-end').remove();
    const html = content.html()?.trim();
    if (!html || (!content.text().trim() && !content.find('img').length))
      throw new Error('Chapter content is empty');
    return html;
  }

  resolveUrl(path: string): string {
    return this.site + path;
  }
}

export default new Truyen4UPlugin();
