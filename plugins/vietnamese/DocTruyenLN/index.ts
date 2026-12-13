import { fetchApi } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import { CheerioAPI, load as parseHTML } from 'cheerio';

import { Plugin } from '@/types/plugin';

class DocTruyenLNPlugin implements Plugin.PagePlugin {
  id = 'doctruyenln';
  name = 'DocTruyenLN';
  icon = 'icon.png';
  site = 'https://quykiep.com';
  version = '1.0.10';

  imageRequestInit = {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
      'Referer': 'https://quykiep.com',
      'Accept':
        'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8',
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache',
    },
  };

  private absoluteUrl(path?: string): string | undefined {
    if (!path) return undefined;
    return path.startsWith('http') ? path : `${this.site}${path}`;
  }

  parseNovels(loadedCheerio: CheerioAPI) {
    const novels: Plugin.NovelItem[] = [];

    loadedCheerio('[itemtype*="schema.org/Book"]').each((_, ele) => {
      const data = loadedCheerio(ele);
      const titleEl = data.find('h3 a[href*="/truyen/"]').first();

      const name = titleEl.attr('title') || titleEl.text().trim();
      const path = titleEl.attr('href');

      if (!name || !path) return;
      const img = data.find('img').first();
      const cover = this.absoluteUrl(img.attr('data-src') || img.attr('src'));

      if (name.length > 2 && !novels.some(n => n.path === path)) {
        novels.push({ name, path, cover });
      }
    });
    return novels;
  }

  async popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    // Saved filters may still hold the old `truyen-*-ds` values.
    const sortValue = (options.filters?.sort?.value || 'truyen-hot').replace(
      /-ds$/,
      '',
    );
    let url = `${this.site}/truyen/danh-sach/${sortValue}`;

    if (pageNo > 1) {
      url += `?page=${pageNo}`;
    }

    const result = await fetchApi(url);
    const body = await result.text();
    const loadedCheerio = parseHTML(body);

    return this.parseNovels(loadedCheerio);
  }

  async parseNovel(
    novelPath: string,
  ): Promise<Plugin.SourceNovel & { totalPages: number }> {
    const url = this.site + novelPath;
    const result = await fetchApi(url);
    if (!result.ok) throw new Error(`HTTP ${result.status}`);
    const body = await result.text();

    const canonical = body.match(
      /<link\s+rel="canonical"\s+href="([^"]+)"\s*\/?>/i,
    )?.[1];
    if (canonical === `${this.site}/`) {
      throw new Error('404 Not Found');
    }

    const loadedCheerio = parseHTML(body);
    const novel: Plugin.SourceNovel & { totalPages: number } = {
      path: novelPath,
      name: loadedCheerio('h1').text().trim() || 'Không có tiêu đề',
      chapters: [],
      totalPages: 1,
      cover: this.absoluteUrl(
        loadedCheerio('meta[property="og:image"]').attr('content'),
      ),
      author: loadedCheerio('a[href^="/tac-gia/"]').first().text().trim(),
    };

    const introSection = loadedCheerio('#bookIntro').length
      ? loadedCheerio('#bookIntro')
      : loadedCheerio('[itemprop="description"]');
    novel.summary = introSection
      .find('p, li, b')
      .map((_, el) => loadedCheerio(el).text().trim())
      .get()
      .filter(Boolean)
      .join('\n');

    const genres: string[] = [];
    loadedCheerio(
      'a[itemprop="genre"], div.flex.flex-wrap.gap-2 > a[href*="/truyen-"], div.flex.flex-wrap.gap-2 > a[href*="/tag/"]',
    ).each((_, el) => {
      const text = loadedCheerio(el).text().trim();
      if (text && !genres.includes(text)) genres.push(text);
    });
    novel.genres = genres.join(',');

    const statusText = loadedCheerio('body').text();
    if (statusText.includes('Hoàn thành')) {
      novel.status = NovelStatus.Completed;
    } else if (statusText.includes('Đang ra')) {
      novel.status = NovelStatus.Ongoing;
    } else {
      novel.status = NovelStatus.Unknown;
    }

    const chapterListUrl = `${url}/danh-sach-chuong`;
    const chapterResult = await fetchApi(chapterListUrl);
    const chapterBody = await chapterResult.text();
    const chapterCheerio = parseHTML(chapterBody);

    let lastPage = 1;
    chapterCheerio('a[href*="page="]').each((_, el) => {
      const page = Number(
        chapterCheerio(el)
          .attr('href')
          ?.match(/page=(\d+)/)?.[1],
      );
      if (page > lastPage) lastPage = page;
    });
    novel.totalPages = lastPage;
    novel.chapters = this.parseChapters(chapterCheerio);

    return novel;
  }

  parseChapters(loadedCheerio: CheerioAPI): Plugin.ChapterItem[] {
    const chapters: Plugin.ChapterItem[] = [];

    loadedCheerio('a[href*="/chuong-"]').each((i, el) => {
      if (i === 0) return;
      const $el = loadedCheerio(el);
      const name = $el.text().trim();
      const path = $el.attr('href');
      if (
        name &&
        path &&
        path.includes('/chuong-') &&
        !chapters.some(c => c.path === path)
      ) {
        chapters.push({ name, path, releaseTime: '' });
      }
    });
    return chapters;
  }

  async parsePage(novelPath: string, page: string): Promise<Plugin.SourcePage> {
    const url = `${this.site}${novelPath}/danh-sach-chuong?page=${page}`;
    const result = await fetchApi(url);
    const body = await result.text();

    return {
      chapters: this.parseChapters(parseHTML(body)),
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const result = await fetchApi(this.site + chapterPath);
    const body = await result.text();
    const loadedCheerio = parseHTML(body);

    const contentContainer = loadedCheerio(
      '#chapter-content, .chapter-content, .chapter-c, div.text-justify',
    ).first();
    contentContainer.find('script, iframe, ins, .ads, .ads-container').remove();

    return contentContainer.html() || loadedCheerio('body').text() || '';
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    if (pageNo > 1) {
      return [];
    }
    const searchUrl = `${this.site}/api/book-search`;

    const result = await fetchApi(searchUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': this.site,
        'Referer': `${this.site}/tim-kiem`,
        'User-Agent': this.imageRequestInit.headers['User-Agent'],
      },
      body: JSON.stringify({ keyword: searchTerm }),
    });

    const json = (await result.json()) as { data: any[] };
    return (json.data || [])
      .map(item => ({
        name: item.name,
        path: `/truyen/${item.slug}`,
        cover: `https://static.quykiep.com${item.coverUrl.replace('default.jpg', '150.jpg')}`,
      }))
      .filter(novel => novel.name && novel.path);
  }

  filters = {
    sort: {
      type: FilterTypes.Picker,
      label: 'Sắp xếp',
      value: 'truyen-hot',
      options: [
        { label: 'Truyện mới cập nhật', value: 'truyen-moi' },
        { label: 'Truyện hot', value: 'truyen-hot' },
        { label: 'Truyện full', value: 'truyen-full' },
      ],
    },
  } satisfies Filters;
}

export default new DocTruyenLNPlugin();
