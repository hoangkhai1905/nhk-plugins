import { fetchApi } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';
import { bytesToUtf8, utf8ToBytes } from '@libs/utils';

import { Plugin } from '@/types/plugin';

import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  base64ToBytes,
  bytesToBase64,
  sha1Hex,
} from './crypto';

const API_BASE = 'https://backend.metruyencv.com/api';
const APP_ID = 'MeTruyenChu';
const AES_KEY = 'aa4uCch7CR8KiBdQ';

function encodeHtmlEntities(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// API decrypt by Captain

function generateSignature(urlPath: string): string {
  const fullUrl = `${API_BASE}/${urlPath}`;
  const pathname = new URL(fullUrl).pathname;
  const payload = JSON.stringify({
    app_id: APP_ID,
    time: Math.floor(Date.now() / 1000),
    path: pathname,
  });

  const key = utf8ToBytes(AES_KEY);
  const iv = utf8ToBytes(AES_KEY);
  const encrypted = aesCbcEncrypt(utf8ToBytes(payload), key, iv);
  return bytesToBase64(encrypted);
}

function generateHash(): string {
  const chars =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let hash = '';
  for (let i = 0; i < 16; i++) {
    hash += chars[Math.floor(Math.random() * chars.length)];
  }
  return hash;
}

function decryptContent(content: string, hash: string): string {
  const doubled = hash + hash;
  const bytes = new Uint8Array(doubled.length);
  for (let i = 0; i < doubled.length; i++) {
    bytes[i] = doubled.charCodeAt(i) & 0xff;
  }
  const seed = bytesToBase64(bytes).slice(0, 16);
  const aesKey = sha1Hex(seed).slice(0, 16);

  const key = utf8ToBytes(aesKey);
  const iv = utf8ToBytes(aesKey);
  const decrypted = aesCbcDecrypt(base64ToBytes(content), key, iv);
  return bytesToUtf8(decrypted);
}

async function apiGet(urlPath: string) {
  const res = await fetchApi(`${API_BASE}/${urlPath}`, {
    headers: {
      Accept: 'application/json',
      'X-App': APP_ID,
      'X-Signature': generateSignature(urlPath),
    },
  });
  return res.json();
}

type BookItem = {
  id: number;
  name: string;
  slug: string;
  poster: { default: string; '300': string; '600': string };
  synopsis: string;
  vote_count: number;
  review_score?: number;
  review_count?: number;
  comment_count?: number;
  bookmark_count?: number;
  view_count?: number;
  status: number;
  status_name: string;
  chapter_count: number;
  kind: number;
  creator?: { name: string };
  author?: { name: string; local_name?: string };
  genres?: { id: number; name: string }[];
};

type ChapterItem = {
  id: number;
  name: string;
  index: number;
  published_at: string;
};

type ApiListResponse<T> = {
  data: T[];
  pagination: { current: number; last: number; total: number };
  success: boolean;
};

class MeTruyenCVPlugin implements Plugin.PluginBase {
  id = 'metruyencv';
  name = 'MeTruyenCV';
  icon = 'icon.png';
  site = 'https://metruyencv.com';
  version = '1.0.10';

  pluginSettings: Plugin.PluginSettings = {
    showRatingInSummary: {
      value: true,
      label: 'Hiển thị số sao, đánh giá & bình luận trong mô tả',
      type: 'Switch',
    },
  };

  private get showRatingInSummary(): boolean {
    const val = storage.get('showRatingInSummary');
    return val === undefined || val === null ? true : Boolean(val);
  }

  async popularNovels(
    pageNo: number,
    { filters }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const sort = filters?.sort?.value || '-updated_at';
    const kind = filters?.kind?.value || '';
    const genre = filters?.genre?.value || '';
    let urlPath = `books?filter[state]=published&include=creator&limit=20&page=${pageNo}&sort=${sort}`;
    if (kind) urlPath += `&filter[kind]=${kind}`;
    if (genre) urlPath += `&filter[genres.id]=${genre}`;
    const json: ApiListResponse<BookItem> = await apiGet(urlPath);

    if (!json.success || !json.data) return [];

    return json.data.map(book => ({
      name: book.name,
      path: String(book.id),
      cover: book.poster?.['300'] || book.poster?.default || undefined,
    }));
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const bookId = novelPath;

    const [bookJson, chapJson] = await Promise.all([
      apiGet(`books/${bookId}`),
      apiGet(`chapters?filter[book_id]=${bookId}&filter[type]=published`),
    ]);

    const book = bookJson?.data || chapJson?.extra?.book;
    if (!book) {
      throw new Error('Không tìm thấy truyện');
    }

    const chaptersData: ChapterItem[] = chapJson?.data || [];

    let status: string = NovelStatus.Unknown;
    if (book?.status_name === 'Hoàn thành' || book?.status === 2) {
      status = NovelStatus.Completed;
    } else if (book?.status_name === 'Còn tiếp' || book?.status === 1) {
      status = NovelStatus.Ongoing;
    }

    let authorName = '';
    if (book?.author) {
      authorName = book.author.name || '';
      if (book.author.local_name) authorName += ` (${book.author.local_name})`;
    } else if (book?.creator?.name) {
      authorName = book.creator.name;
    }

    const genres = book?.genres
      ? book.genres.map((g: { name: string }) => g.name).join(', ')
      : '';

    const showMeta = this.showRatingInSummary;
    const [reviewsRes, commentsRes] = showMeta
      ? await Promise.all([
          apiGet(`reviews?filter[book_id]=${bookId}&limit=4`).catch(() => null),
          apiGet(
            `comments?filter[object_id]=${bookId}&filter[object_type]=Book&limit=5`,
          ).catch(() => null),
        ])
      : [null, null];

    let summary = book?.synopsis || '';
    if (showMeta) {
      const infoLines: string[] = [];
      if (book?.review_score != null && Number(book.review_score) > 0) {
        const count = book.review_count
          ? ` (${book.review_count} đánh giá)`
          : '';
        infoLines.push(
          `⭐ Đánh giá: ${Number(book.review_score).toFixed(2)}/5${count}`,
        );
      }
      const statParts: string[] = [];
      if (book?.bookmark_count) {
        statParts.push(
          `🔖 ${Number(book.bookmark_count).toLocaleString('vi-VN')} lưu`,
        );
      }
      if (book?.vote_count) {
        statParts.push(
          `💐 ${Number(book.vote_count).toLocaleString('vi-VN')} đề cử`,
        );
      }
      if (book?.view_count) {
        statParts.push(
          `👁️ ${Number(book.view_count).toLocaleString('vi-VN')} đọc`,
        );
      }
      if (statParts.length > 0) infoLines.push(statParts.join(' · '));

      const reviews = Array.isArray(reviewsRes?.data)
        ? reviewsRes.data.slice(0, 3)
        : [];
      if (reviews.length > 0) {
        infoLines.push('📝 Đánh giá:');
        for (const r of reviews) {
          const score =
            r?.average_score != null
              ? `[${Number(r.average_score).toFixed(1)}⭐] `
              : '';
          const user = r?.creator?.name ? `${r.creator.name}: ` : '';
          const text = String(r?.content || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 180);
          if (text) infoLines.push(`• ${score}${user}${text}`);
        }
      }

      const comments = Array.isArray(commentsRes?.data)
        ? commentsRes.data.slice(0, 3)
        : [];
      if (comments.length > 0) {
        infoLines.push('💬 Bình luận:');
        for (const c of comments) {
          const text = String(c?.content || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 180);
          if (text) infoLines.push(`• ${text}`);
        }
      }

      if (infoLines.length > 0) {
        summary = [summary, `───────\n${infoLines.join('\n')}`]
          .filter(Boolean)
          .join('\n\n');
      }
    }

    const novel: Plugin.SourceNovel = {
      path: novelPath,
      name: book?.name || 'Không có tiêu đề',
      cover:
        book?.poster?.['600'] ||
        book?.poster?.['300'] ||
        book?.poster?.default ||
        undefined,
      author: authorName,
      genres,
      summary,
      status,
      chapters: chaptersData.map(ch => ({
        name: ch.name,
        path: String(ch.id),
        chapterNumber: ch.index,
        releaseTime: ch.published_at
          ? new Date(ch.published_at).toISOString()
          : undefined,
      })),
    };

    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const hash = generateHash();
    const urlPath = `chapters/${chapterPath}?hash=${hash}`;
    const json = await apiGet(urlPath);

    if (!json.success || !json.data) {
      throw new Error('Không tìm thấy chương');
    }

    const encrypted = json.data.content;
    if (!encrypted) throw new Error('Nội dung chương trống hoặc lỗi');

    const content = decryptContent(encrypted, hash);
    return content
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => `<p>${encodeHtmlEntities(line.trim())}</p>`)
      .join('<br>');
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const keyword = encodeURIComponent(searchTerm.trim());
    if (!keyword) return [];
    const urlPath = `books?limit=20&page=${pageNo}&filter[keyword]=${keyword}&include=creator`;
    const json: ApiListResponse<BookItem> = await apiGet(urlPath);

    if (!json.success || !json.data) return [];

    return json.data.map(book => ({
      name: book.name,
      path: String(book.id),
      cover: book.poster?.['300'] || book.poster?.default || undefined,
    }));
  }

  resolveUrl(path: string, isNovel?: boolean): string {
    if (isNovel) {
      return `${this.site}/truyen/${path}`;
    }
    return `${this.site}/truyen/chuong/${path}`;
  }

  filters = {
    sort: {
      label: 'Sắp xếp',
      value: '-updated_at',
      options: [
        { label: 'Mới cập nhật', value: '-updated_at' },
        { label: 'Nhiều vote', value: '-vote_count' },
        { label: 'Nhiều lượt xem', value: '-view_count' },
        { label: 'Nhiều bookmark', value: '-bookmark_count' },
        { label: 'Đánh giá cao', value: '-review_score' },
        { label: 'Nhiều đánh giá', value: '-review_count' },
        { label: 'Nhiều bình luận', value: '-comment_count' },
        { label: 'Nhiều chương', value: '-chapter_count' },
        { label: 'Nhiều chữ', value: '-word_count' },
        { label: 'Mới đăng', value: '-published_at' },
      ],
      type: FilterTypes.Picker,
    },
    kind: {
      label: 'Loại truyện',
      value: '',
      options: [
        { label: 'Tất cả', value: '' },
        { label: 'Chuyển ngữ', value: '1' },
        { label: 'Sáng tác', value: '2' },
      ],
      type: FilterTypes.Picker,
    },
    genre: {
      label: 'Thể loại',
      value: '',
      options: [
        { label: 'Tất cả', value: '' },
        { label: 'Tiên Hiệp', value: '2' },
        { label: 'Huyền Huyễn', value: '3' },
        { label: 'Khoa Huyễn', value: '4' },
        { label: 'Võng Du', value: '5' },
        { label: 'Đô Thị', value: '6' },
        { label: 'Đồng Nhân', value: '7' },
        { label: 'Dã Sử', value: '8' },
        { label: 'Cạnh Kỹ', value: '9' },
        { label: 'Hiện Đại Ngôn Tình', value: '10' },
        { label: 'Huyền Nghi', value: '11' },
        { label: 'Kiếm Hiệp', value: '12' },
        { label: 'Huyền Huyễn Ngôn Tình', value: '13' },
        { label: 'Huyền Nghi Thần Quái', value: '16' },
        { label: 'Khoa Huyễn Không Gian', value: '17' },
        { label: 'Lãng Mạn Thanh Xuân', value: '18' },
        { label: 'Kỳ Ảo', value: '20' },
        { label: 'Light Novel', value: '22' },
      ],
      type: FilterTypes.Picker,
    },
  } satisfies Filters;
}

export default new MeTruyenCVPlugin();
