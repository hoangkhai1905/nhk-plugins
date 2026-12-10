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
  throw new Error(`TruyenFullMoi returned HTTP ${response.status}`);
}

function assertNoChallenge(html: string): void {
  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim().toLowerCase() : '';
  if (title && (CHALLENGE_TITLES.has(title) || /\bcloudflare\b/i.test(title))) {
    throw new Error('Cloudflare verification required in WebView');
  }
}

class TruyenFullMoiPlugin implements Plugin.PagePlugin {
  id = 'truyenfullmoi.net';
  name = 'Truyện Full Mới (Truyện Hay TQ)';
  icon = 'icon.png';
  site = 'https://truyenhaytq.com';
  version = '1.1.1';
  filters = {
    category: {
      label: 'Danh mục',
      type: FilterTypes.Picker,
      value: '',
      options: [
        { label: 'Tất cả', value: '' },
        { label: 'Truyện Full', value: 'truyen-full' },
        { label: 'Tiên Hiệp', value: 'truyen-tien-hiep' },
        { label: 'Kiếm Hiệp', value: 'truyen-kiem-hiep' },
        { label: 'Huyền Huyễn', value: 'truyen-huyen-huyen' },
        { label: 'Đô Thị', value: 'truyen-do-thi' },
        { label: 'Ngôn Tình', value: 'truyen-ngon-tinh' },
        { label: 'Khoa Huyễn', value: 'truyen-khoa-huyen' },
        { label: 'Linh Dị', value: 'truyen-linh-di' },
        { label: 'Lịch Sử', value: 'truyen-lich-su' },
      ],
    },
  } satisfies Filters;

  private async page(path: string, listing = false) {
    const url = this.resolveUrl(path);
    const response = checkResponse(await fetchApi(url), listing);
    if (response.status === 404) return load('');
    const html = await response.text();
    assertNoChallenge(html);
    return load(html);
  }

  private async list(path: string): Promise<Plugin.NovelItem[]> {
    const $ = await this.page(path, true);
    const novels = new Map<string, Plugin.NovelItem>();
    $('.col-list-info .truyen-title a[href]').each((_, el) => {
      const a = $(el);
      const url = new URL(a.attr('href')!, this.site);
      const name = a.text().trim();
      if (
        !name ||
        url.origin !== this.site ||
        !/^\/[^/]+\.\d+\/$/.test(url.pathname)
      )
        return;
      const img = a.closest('.col-list-info').siblings().find('img').first();
      const src = img.attr('data-src') || img.attr('src');
      novels.set(url.pathname, {
        path: url.pathname,
        name,
        cover: src ? new URL(src, this.site).href : undefined,
      });
    });
    return [...novels.values()];
  }

  popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ) {
    const selected = options.filters?.category?.value;
    const category = this.filters.category.options.find(
      option => option.value === selected,
    );
    const section =
      category?.value ||
      (options.showLatestNovels ? 'truyen-moi-cap-nhat' : 'truyen-hot');
    return this.list(`/${section}/${pageNo > 1 ? `trang-${pageNo}/` : ''}`);
  }

  searchNovels(searchTerm: string, pageNo: number) {
    const tukhoa = searchTerm.trim();
    if (!tukhoa) return Promise.resolve([]);
    return this.list(
      `/tim-kiem/?${new URLSearchParams({ tukhoa, paged: String(pageNo) })}`,
    );
  }

  private chapters($: ReturnType<typeof load>): Plugin.ChapterItem[] {
    const chapters = new Map<string, Plugin.ChapterItem>();
    $('.list-chapter li a[href]').each((_, el) => {
      const a = $(el);
      const url = new URL(a.attr('href')!, this.site);
      const name = a.text().trim();
      if (
        name &&
        url.origin === this.site &&
        /^\/[^/]+\/[^/]+\.html$/.test(url.pathname)
      ) {
        chapters.set(url.pathname, { path: url.pathname, name });
      }
    });
    return [...chapters.values()];
  }

  async parseNovel(
    path: string,
  ): Promise<Plugin.SourceNovel & { totalPages: number }> {
    const $ = await this.page(path);
    const name = $('h1, h3.title').first().text().trim();
    if (!name) throw new Error('Novel not found');
    const cover = $('img[itemprop="image"]').first().attr('src');
    const info = $('.info').first();
    const state = info
      .find('div')
      .filter((_, el) => /^trạng thái:/i.test($(el).text().trim()))
      .last()
      .text();
    let totalPages = 1;
    $('.pagination a[href]').each((_, el) => {
      const url = new URL($(el).attr('href')!, this.site);
      if (url.origin !== this.site || !url.pathname.startsWith(path)) return;
      const page = Number(url.pathname.match(/\/trang-(\d+)\/$/)?.[1]);
      if (Number.isSafeInteger(page)) totalPages = Math.max(totalPages, page);
    });
    return {
      path,
      name,
      author:
        info.find('[itemprop="author"]').first().text().trim() || undefined,
      summary: $('.desc-text').first().text().trim() || undefined,
      genres:
        info
          .find('[itemprop="genre"]')
          .map((_, el) => $(el).text().trim())
          .get()
          .join(',') || undefined,
      cover: cover ? new URL(cover, this.site).href : undefined,
      status: /hoàn thành|hoàn tất|full/i.test(state)
        ? NovelStatus.Completed
        : /đang (ra|cập nhật)/i.test(state)
          ? NovelStatus.Ongoing
          : NovelStatus.Unknown,
      totalPages,
      chapters: this.chapters($),
    };
  }

  async parsePage(path: string, page: string): Promise<Plugin.SourcePage> {
    if (!/^[1-9]\d*$/.test(page)) return { chapters: [] };
    return {
      chapters: this.chapters(
        await this.page(page === '1' ? path : `${path}trang-${page}/`),
      ),
    };
  }

  async parseChapter(path: string): Promise<string> {
    const $ = await this.page(path);
    const content = $('#chapter-c').first();
    content.find('script, style, form, iframe, ins').remove();
    const html = content.html()?.trim();
    if (!html || !content.text().trim())
      throw new Error('Chapter content is empty');
    return html;
  }

  resolveUrl(path: string): string {
    return this.site + path;
  }
}

export default new TruyenFullMoiPlugin();
