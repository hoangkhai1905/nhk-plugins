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
  throw new Error(`SotTruyen returned HTTP ${response.status}`);
}

function assertNoChallenge(html: string): void {
  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim().toLowerCase() : '';
  if (title && (CHALLENGE_TITLES.has(title) || /\bcloudflare\b/i.test(title))) {
    throw new Error('Cloudflare verification required in WebView');
  }
}

function decodeBase64Utf8(encoded: string): string {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

type Story = {
  title: string;
  slug: string;
  author?: string | null;
  description?: string | null;
  cover_image?: string | null;
  cover_image_thumb?: string | null;
  status?: string;
  genres?: { name: string }[];
  rating_avg?: string | number | null;
};

type Chapter = {
  title: string;
  slug: string;
  chapter_number: number;
  created_at?: string | null;
  is_premium?: boolean;
  content?: string | null;
};

type ChapterPage = { data: Chapter[]; last_page: number };

class SotTruyenPlugin implements Plugin.PagePlugin {
  id = 'sottruyen.com';
  name = 'Sọt Truyện';
  icon = 'icon.png';
  site = 'https://sottruyen.com';
  version = '1.1.2';
  filters = {
    genre: {
      label: 'Thể loại',
      type: FilterTypes.Picker,
      value: '',
      options: [
        { label: 'Tất cả', value: '' },
        { label: 'Tiên Hiệp', value: 'tien-hiep' },
        { label: 'Kiếm Hiệp', value: 'kiem-hiep' },
        { label: 'Huyền Huyễn', value: 'huyen-huyen' },
        { label: 'Ngôn Tình', value: 'ngon-tinh' },
        { label: 'Đô Thị', value: 'do-thi' },
        { label: 'Đam Mỹ', value: 'dam-my' },
        { label: 'Xuyên Không', value: 'xuyen-khong' },
        { label: 'Linh Dị', value: 'linh-di' },
        { label: 'Hài Hước', value: 'hai-huoc' },
        { label: 'Cổ Đại', value: 'co-dai' },
      ],
    },
    status: {
      label: 'Trạng thái',
      type: FilterTypes.Picker,
      value: '',
      options: [
        { label: 'Tất cả', value: '' },
        { label: 'Đang ra', value: 'ongoing' },
        { label: 'Hoàn thành', value: 'completed' },
      ],
    },
  } satisfies Filters;

  private async api<T>(path: string): Promise<T> {
    const url = `${this.site}/api/v1${path}`;
    const response = checkResponse(
      await fetchApi(url, { headers: { Accept: 'application/json' } }),
    );
    const text = await response.text();
    assertNoChallenge(text);
    return JSON.parse(text) as T;
  }

  private async list(page: number, extras: Record<string, string>) {
    const params = new URLSearchParams({
      page: String(page),
      per_page: '20',
      ...extras,
    });
    const { data } = await this.api<{ data: Story[] }>(`/stories?${params}`);
    return data
      .filter(story => story.title && /^[\w-]+$/.test(story.slug))
      .map(story => ({
        name: story.title,
        path: `/truyen/${story.slug}`,
        cover: story.cover_image_thumb || undefined,
      }));
  }

  popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ) {
    const extras: Record<string, string> = {
      sort: options.showLatestNovels ? 'latest' : 'popular',
    };
    const genre = options.filters?.genre?.value;
    const status = options.filters?.status?.value;
    if (genre) extras.genre = genre;
    if (status) extras.status = status;
    return this.list(pageNo, extras);
  }

  searchNovels(searchTerm: string, pageNo: number) {
    const q = searchTerm.trim();
    return q ? this.list(pageNo, { q }) : Promise.resolve([]);
  }

  private storySlug(path: string) {
    const slug = path.match(/^\/truyen\/([\w-]+)$/)?.[1];
    if (!slug) throw new Error('Novel not found');
    return slug;
  }

  private getPage(slug: string, page: string) {
    return this.api<ChapterPage>(
      `/stories/${slug}/chapters?page=${page}&per_page=50`,
    );
  }

  private readChapters(path: string, data: Chapter[]): Plugin.ChapterItem[] {
    return data
      .filter(
        chapter =>
          chapter.title &&
          /^[\w-]+$/.test(chapter.slug) &&
          Number.isFinite(chapter.chapter_number),
      )
      .map(chapter => ({
        name: chapter.title,
        path: `${path}/chuong-${chapter.chapter_number}#${chapter.slug}`,
        releaseTime: chapter.created_at,
      }));
  }

  async parseNovel(
    path: string,
  ): Promise<Plugin.SourceNovel & { totalPages: number }> {
    const slug = this.storySlug(path);
    const [{ data }, page] = await Promise.all([
      this.api<{ data: Story }>(`/stories/${slug}`),
      this.getPage(slug, '1'),
    ]);
    if (
      !data?.title ||
      !Number.isSafeInteger(page.last_page) ||
      page.last_page < 1
    )
      throw new Error('Invalid novel response');
    const rating = Number(data.rating_avg);
    return {
      path,
      name: data.title,
      author: data.author || undefined,
      cover: data.cover_image || data.cover_image_thumb || undefined,
      summary: data.description
        ? load(data.description).text().trim()
        : undefined,
      genres: data.genres?.map(genre => genre.name).join(','),
      rating: rating > 0 && rating <= 5 ? rating : undefined,
      status:
        data.status === 'ongoing'
          ? NovelStatus.Ongoing
          : data.status === 'completed'
            ? NovelStatus.Completed
            : NovelStatus.Unknown,
      chapters: this.readChapters(path, page.data),
      totalPages: page.last_page,
    };
  }

  async parsePage(path: string, page: string): Promise<Plugin.SourcePage> {
    if (!/^[1-9]\d*$/.test(page)) return { chapters: [] };
    const { data } = await this.getPage(this.storySlug(path), page);
    return { chapters: this.readChapters(path, data) };
  }

  resolveUrl(path: string) {
    return this.site + path.split('#', 1)[0];
  }

  async parseChapter(path: string): Promise<string> {
    const slug = path.match(/#([\w-]+)$/)?.[1];
    if (!slug) throw new Error('Chapter not found');
    const { data } = await this.api<{ data: Chapter }>(`/chapters/${slug}`);
    if (!data?.content)
      throw new Error(
        data?.is_premium
          ? 'Chapter requires login or unlock'
          : 'Chapter content is empty',
      );
    const text = decodeBase64Utf8(data.content).trim();
    if (!text) throw new Error('Chapter content is empty');
    return `<div style="white-space:pre-wrap">${escapeHtml(text)}</div>`;
  }
}

export default new SotTruyenPlugin();
