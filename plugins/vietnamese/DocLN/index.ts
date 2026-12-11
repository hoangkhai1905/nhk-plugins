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
import {
  decodeProtectedContent,
  escapeHtml,
  parseDmyToIso,
  parseProtectedChunks,
  resolveAssetUrl,
  urlToPath,
} from './utils';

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
      throw new Error(
        `DocLN đang yêu cầu xác thực (${response.status}). Hãy mở WebView rồi thử lại.`,
      );
    }
    throw new Error(`Không thể tải trang DocLN (HTTP ${response.status}).`);
  }

  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim().toLowerCase() : '';
  if (title && (CHALLENGE_TITLES.has(title) || /\bcloudflare\b/i.test(title))) {
    throw new Error(
      'DocLN đang bật kiểm tra Cloudflare. Hãy mở WebView để xác thực rồi thử lại.',
    );
  }
}

class DocLNPlugin implements Plugin.PluginBase {
  id = 'docln.sbs';
  name = 'DocLN';
  icon = 'icon.png';
  site = 'https://docln.sbs';
  version = '1.0.4';
  filters = filters;

  pluginSettings: Plugin.PluginSettings = {
    showAllChapters: {
      value: false,
      label:
        'Hiển thị tất cả chương không chia theo Volume ([{volume}]: {chapter})',
      type: 'Switch',
    },
    showTitleInfo: {
      value: false,
      label: 'Hiển thị tên Volume và Chương ở đầu nội dung',
      type: 'Switch',
    },
    showRatingInSummary: {
      value: true,
      label: 'Hiển thị đánh giá & bình luận nổi bật trong mô tả',
      type: 'Switch',
    },
    ...SAVED_SEARCH_SETTINGS,
  };

  imageRequestInit: Plugin.ImageRequestInit = {
    headers: {
      Referer: `${this.site}/`,
    },
  };

  private get showAllChapters(): boolean {
    return Boolean(storage.get('showAllChapters'));
  }

  private get showTitleInfo(): boolean {
    return Boolean(storage.get('showTitleInfo'));
  }

  private get showRatingInSummary(): boolean {
    const val = storage.get('showRatingInSummary');
    return val === undefined || val === null ? true : Boolean(val);
  }

  private async loadDocumentWithResponse(
    pathOrUrl: string,
  ): Promise<{ $: CheerioAPI; response: Response }> {
    const targetUrl = pathOrUrl.startsWith('http')
      ? pathOrUrl
      : `${this.site}${urlToPath(pathOrUrl)}`;

    const response = await fetchApi(targetUrl);
    const html = await response.text();
    assertPageAccessible(response, html);

    const $ = load(html);
    const errorPage = $('.error-page');
    if (errorPage.length) {
      const errorName = errorPage.find('.error-name').first().text().trim();
      const errorNote = errorPage.find('.error-note').first().text().trim();
      throw new Error(
        [errorName, errorNote].filter(Boolean).join(' - ') ||
          'DocLN error page',
      );
    }

    return { $, response };
  }

  private async loadDocument(pathOrUrl: string): Promise<CheerioAPI> {
    const { $ } = await this.loadDocumentWithResponse(pathOrUrl);
    return $;
  }

  private extractShelfNovelPath(rawHref: string | undefined): string {
    const raw = rawHref ? urlToPath(rawHref) : '';
    const pathname = raw.split('?')[0].split('#')[0].replace(/\/+$/, '');
    if (!/^\/(?:truyen|sang-tac|ai-dich)\/[^/]+$/.test(pathname)) return '';
    return pathname;
  }

  private parseBookshelfNovels($: CheerioAPI): Plugin.NovelItem[] {
    const cardResults = this.parseNovelCards($);
    if (cardResults.length > 0) return cardResults;

    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();

    const containers = $(
      'table.listext-table tbody tr, table.listext-table tr, .listall-item, .bookmark-item',
    );

    const inspectLink = (
      link: ReturnType<CheerioAPI>,
      scope: ReturnType<CheerioAPI>,
    ) => {
      const path = this.extractShelfNovelPath(link.attr('href'));
      if (!path || seen.has(path)) return;
      const name =
        link.attr('title')?.trim() || link.text().replace(/\s+/g, ' ').trim();
      if (!name) return;

      seen.add(path);
      const ratioEl = scope.find('.img-in-ratio').first();
      const imgEl = scope.find('img').first();
      const rawCover =
        ratioEl.attr('data-bg') ||
        ratioEl.attr('style')?.match(/url\(['"]?(.*?)['"]?\)/i)?.[1] ||
        imgEl.attr('data-src') ||
        imgEl.attr('src');

      novels.push({
        name,
        path,
        cover: resolveAssetUrl(rawCover, this.site),
      });
    };

    containers.each((_, row) => {
      const scope = $(row);
      const link = scope
        .find(
          '.series-name a, .series-title a, a[href*="/truyen/"], a[href*="/sang-tac/"], a[href*="/ai-dich/"]',
        )
        .first();
      if (link.length) inspectLink(link, scope);
    });

    if (novels.length > 0) return novels;

    $(
      'main a[href*="/truyen/"], main a[href*="/sang-tac/"], main a[href*="/ai-dich/"]',
    ).each((_, element) => {
      const link = $(element);
      inspectLink(link, link.closest('tr, li, div'));
    });

    return novels;
  }

  private async fetchBookshelf(pageNo: number): Promise<Plugin.NovelItem[]> {
    const url = new URL(`${this.site}/ke-sach`);
    if (pageNo > 1) {
      url.searchParams.set('page', String(pageNo));
    }

    const { $, response } = await this.loadDocumentWithResponse(url.toString());
    const finalUrl = (response.url || '').toLowerCase();
    const looksLikeLoginPage =
      finalUrl.includes('/login') ||
      ($('form[action*="/login"]').length > 0 &&
        $('a[href*="/logout"]').length === 0 &&
        $('form#logout-form').length === 0);

    if (looksLikeLoginPage) {
      throw new Error(
        'Bạn chưa đăng nhập DocLN. Hãy mở WebView của nguồn để đăng nhập trước.',
      );
    }

    if (pageNo > 1) {
      const pageNums = $('.paging_item.page_num');
      if (pageNums.length === 0) return [];
      const current = $('.paging_item.current').first().text().trim();
      if (current && current !== String(pageNo)) return [];
    }

    return this.parseBookshelfNovels($);
  }

  private parseNovelCards($: CheerioAPI): Plugin.NovelItem[] {
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();

    $('.thumb-item-flow').each((_, element) => {
      const link = $(element).find('.series-title a').first();
      const path = urlToPath(link.attr('href') || '');
      const name =
        link.attr('title')?.trim() || link.text().replace(/\s+/g, ' ').trim();

      if (!name || !path || seen.has(path)) return;
      seen.add(path);

      const coverEl = $(element).find('.img-in-ratio').first();
      const rawCover =
        coverEl.attr('data-bg') ||
        coverEl.attr('style')?.match(/url\(['"]?(.*?)['"]?\)/i)?.[1];

      novels.push({
        name,
        path,
        cover: resolveAssetUrl(rawCover, this.site),
      });
    });

    return novels;
  }

  async popularNovels(
    pageNo: number,
    {
      filters: rawFilters,
      showLatestNovels,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const resolved = resolvePresetOrFilters(
      pageNo,
      rawFilters,
      showLatestNovels,
    );
    if (resolved.kind === 'search') {
      return this.searchNovels(resolved.query, pageNo);
    }

    const appliedFilters = resolved.filters;
    const bookshelf =
      appliedFilters?.bookshelf?.value ?? this.filters.bookshelf.value;
    if (bookshelf === 'ke-sach') {
      return this.fetchBookshelf(pageNo);
    }

    const url = new URL(`${this.site}/tim-kiem-nang-cao`);

    const title = appliedFilters?.title?.value ?? this.filters.title.value;
    const author = appliedFilters?.author?.value ?? this.filters.author.value;
    const illustrator =
      appliedFilters?.illustrator?.value ?? this.filters.illustrator.value;
    const status = appliedFilters?.status?.value ?? this.filters.status.value;
    const seriestype =
      appliedFilters?.seriestype?.value ?? this.filters.seriestype.value;
    const sapxep = showLatestNovels
      ? 'capnhat'
      : appliedFilters?.sapxep?.value ?? this.filters.sapxep.value;
    const genres = appliedFilters?.genres?.value ?? this.filters.genres.value;

    url.searchParams.set('title', title);
    url.searchParams.set('author', author);
    url.searchParams.set('illustrator', illustrator);
    url.searchParams.set('status', status);
    url.searchParams.set('sapxep', sapxep);
    url.searchParams.set('seriestype', seriestype);

    if (genres.include?.length) {
      url.searchParams.set('selectgenres', genres.include.join(','));
    }
    if (genres.exclude?.length) {
      url.searchParams.set('rejectgenres', genres.exclude.join(','));
    }
    if (pageNo > 1) {
      url.searchParams.set('page', String(pageNo));
    }

    const $ = await this.loadDocument(url.toString());
    return this.parseNovelCards($);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const keyword = resolveSavedSearchCommand(searchTerm, pageNo);
    if (!keyword) return [];

    const url = new URL(`${this.site}/tim-kiem`);
    url.searchParams.set('keywords', keyword);
    if (pageNo > 1) {
      url.searchParams.set('page', String(pageNo));
    }

    const $ = await this.loadDocument(url.toString());
    return this.parseNovelCards($);
  }

  private mapNovelStatus(rawStatus: string): string {
    const normalized = rawStatus.trim().toLowerCase();
    if (normalized.includes('đang tiến hành')) return NovelStatus.Ongoing;
    if (normalized.includes('tạm ngưng')) return NovelStatus.OnHiatus;
    if (normalized.includes('hoàn thành')) return NovelStatus.Completed;
    return NovelStatus.Unknown;
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const normalizedPath = urlToPath(novelPath);
    const $ = await this.loadDocument(normalizedPath);

    const name = $('.series-name').first().text().replace(/\s+/g, ' ').trim();
    if (!name) {
      throw new Error('Không tìm thấy thông tin truyện trên DocLN.');
    }

    const coverEl = $('.series-cover .img-in-ratio').first();
    const rawCover =
      coverEl.attr('data-bg') ||
      coverEl.attr('style')?.match(/url\(['"]?(.*?)['"]?\)/i)?.[1];

    const baseSummary = $('.summary-content p')
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(Boolean)
      .join('\n');

    let summary = baseSummary;
    if (this.showRatingInSummary) {
      const infoLines: string[] = [];
      $('.statistic-list .statistic-item').each((_, el) => {
        const label = $(el).find('.statistic-name').first().text().trim();
        const val = $(el)
          .find('.statistic-value')
          .first()
          .text()
          .replace(/\s+/g, ' ')
          .trim();
        if (!label || !val) return;
        if (/đánh giá/i.test(label)) {
          infoLines.push(`⭐ Đánh giá: ${val}`);
        } else if (/lượt xem/i.test(label)) {
          infoLines.push(`👁️ Lượt xem: ${val}`);
        }
      });

      const comments: string[] = [];
      $('.ln-comment-item')
        .slice(0, 5)
        .each((_, el) => {
          const user = $(el)
            .find('.ln-username')
            .first()
            .text()
            .replace(/\s+/g, ' ')
            .trim();
          const content = $(el)
            .find('.ln-comment-content [data-comment-content]')
            .first()
            .text()
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 180);
          if (content) {
            comments.push(`• ${user || 'Độc giả'}: ${content}`);
          }
        });
      if (comments.length > 0) {
        infoLines.push('💬 Bình luận nổi bật:', ...comments);
      }

      if (infoLines.length > 0) {
        summary = [baseSummary, `───────\n${infoLines.join('\n')}`]
          .filter(Boolean)
          .join('\n\n');
      }
    }

    const seriesType = $('.series-type').first().text().trim();
    const genreList = $('.series-gernes .series-gerne-item')
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(Boolean);
    const genres = [seriesType, ...genreList].filter(Boolean).join(',');

    let author = '';
    let artist = '';
    let rawStatus = '';

    $('.series-information .info-item').each((_, element) => {
      const label = $(element)
        .find('.info-name')
        .first()
        .text()
        .toLowerCase()
        .trim();
      const value = $(element)
        .find('.info-value')
        .first()
        .text()
        .replace(/\s+/g, ' ')
        .trim();
      if (!value) return;

      if (!author && label.includes('tác giả')) {
        author = value;
      } else if (
        !artist &&
        (label.includes('họa sĩ') ||
          label.includes('hoạ sĩ') ||
          label.includes('artist'))
      ) {
        artist = value;
      } else if (!rawStatus && label.includes('tình trạng')) {
        rawStatus = value;
      }
    });

    const chapters: Plugin.ChapterItem[] = [];
    let num = 0;
    let part = 1;

    $('.volume-list').each((_, volumeEl) => {
      const volume = $(volumeEl)
        .find('.sect-title')
        .first()
        .text()
        .replace(/\*/g, '')
        .replace(/\s+/g, ' ')
        .trim();

      $(volumeEl)
        .find('.list-chapters > li')
        .each((__, chapterEl) => {
          const anchor = $(chapterEl).find('.chapter-name a').first();
          const path = urlToPath(anchor.attr('href') || '');
          const chapterName =
            anchor.attr('title')?.trim() ||
            anchor.text().replace(/\s+/g, ' ').trim();
          if (!path || !chapterName) return;

          const matchedNum = chapterName.match(
            /(?:chương|chapter)\s*(\d+(?:\.\d+)?)/i,
          );
          let chapterNumber = num + part / 10;
          if (matchedNum) {
            const parsedNum = Number(matchedNum[1]);
            if (!Number.isNaN(parsedNum) && parsedNum > 0) {
              if (num === parsedNum) {
                chapterNumber = num + part / 10;
                part += 1;
              } else {
                num = parsedNum;
                part = 1;
                chapterNumber = parsedNum;
              }
            }
          } else {
            part += 1;
          }

          const chapter: Plugin.ChapterItem = {
            path,
            name:
              this.showAllChapters && volume
                ? `[${volume}]: ${chapterName}`
                : chapterName,
            chapterNumber,
          };

          if (!this.showAllChapters && volume) {
            chapter.page = volume;
          }

          const releaseTime = parseDmyToIso(
            $(chapterEl).find('.chapter-time').first().text(),
          );
          if (releaseTime) {
            chapter.releaseTime = releaseTime;
          }

          chapters.push(chapter);
        });
    });

    return {
      path: normalizedPath,
      name,
      cover: resolveAssetUrl(rawCover, this.site),
      author,
      artist,
      summary,
      genres,
      status: this.mapNovelStatus(rawStatus),
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const $ = await this.loadDocument(chapterPath);
    const chapterContainer = $('div#chapter-content').first();

    if (!chapterContainer.length) {
      throw new Error('Không tìm thấy nội dung chương trên DocLN.');
    }

    const protectedContent = chapterContainer
      .find('#chapter-c-protected')
      .first();
    if (protectedContent.length) {
      const mode = protectedContent.attr('data-s') || '';
      const key = protectedContent.attr('data-k') || '';
      const chunks = parseProtectedChunks(
        protectedContent.attr('data-c') || '',
      );
      const decoded = decodeProtectedContent(mode, key, chunks);
      if (decoded.trim()) {
        protectedContent.replaceWith(decoded);
      } else {
        protectedContent.remove();
      }
    }

    chapterContainer
      .find(
        'p.none,script,style,iframe,[style*="display: none"],[style*="display:none"]',
      )
      .remove();

    chapterContainer.find('a').each((_, el) => {
      const href = $(el).attr('href');
      if (href && href.startsWith('/')) {
        if ($(el).attr('target')) {
          $(el).remove();
        } else {
          $(el).attr('href', '#skip-link');
        }
      }
    });

    chapterContainer.find('img').each((_, el) => {
      const src = $(el).attr('src') || $(el).attr('data-src');
      const resolved = resolveAssetUrl(src, this.site);
      if (resolved) {
        $(el).attr('src', resolved);
      } else {
        $(el).remove();
      }
    });

    const notesHtml = $('[id^="note"].note-reg')
      .map((_, el) => {
        const id = $(el).attr('id');
        const noteText = $(el).find('.note-content').html()?.trim();
        if (!id || !noteText) return '';
        return `<p id="${escapeHtml(id)}"><strong>[${escapeHtml(id)}]</strong> ${noteText}</p>`;
      })
      .get()
      .filter(Boolean)
      .join('\n');

    const chapterText = (chapterContainer.html() || '')
      .replace(/<p id="\d+">/g, '<p>')
      .replace(/&nbsp;/g, ' ')
      .trim();

    if (!chapterText) {
      throw new Error('Nội dung chương trống hoặc không thể phân tích.');
    }

    let output = `<div>\n${chapterText}\n</div>`;
    if (notesHtml) {
      output += `\n<hr />\n<div class="docln-notes">\n${notesHtml}\n</div>`;
    }

    if (this.showTitleInfo) {
      const volumeName = $('h2.title-item').first().text().trim();
      const chapterName = $('h4.title-item').first().text().trim();
      const headerParts = [
        volumeName ? `<h2>${escapeHtml(volumeName)}</h2>` : '',
        chapterName ? `<h4>${escapeHtml(chapterName)}</h4>` : '',
      ].filter(Boolean);
      if (headerParts.length) {
        output = `<div>${headerParts.join('')}</div>\n${output}`;
      }
    }

    return output;
  }

  resolveUrl(path: string): string {
    return `${this.site}${urlToPath(path)}`;
  }
}

export default new DocLNPlugin();
