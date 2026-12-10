import { fetchApi, fetchText } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import { load as loadCheerio } from 'cheerio';

import { Plugin } from '@/types/plugin';

// https://t.me/s/newtoki_url
const SITE = 'https://toki34.com';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Bytes(data: Uint8Array): Uint8Array {
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const bitLen = data.length * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let i = 0; i < paddedLen; i += 64) {
    for (let t = 0; t < 16; t++) {
      w[t] = view.getUint32(i + t * 4, false);
    }
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[t] + w[t]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, h[i], false);
  return out;
}

function hmacSha256Bytes(
  keyBytes: Uint8Array,
  msgBytes: Uint8Array,
): Uint8Array {
  const blockSize = 64;
  const normalizedKey =
    keyBytes.length > blockSize ? sha256Bytes(keyBytes) : keyBytes;
  const kPad = new Uint8Array(blockSize);
  kPad.set(normalizedKey);
  const oPad = new Uint8Array(blockSize);
  const iPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i++) {
    oPad[i] = kPad[i] ^ 0x5c;
    iPad[i] = kPad[i] ^ 0x36;
  }
  const innerInput = new Uint8Array(blockSize + msgBytes.length);
  innerInput.set(iPad);
  innerInput.set(msgBytes, blockSize);
  const innerHash = sha256Bytes(innerInput);
  const outerInput = new Uint8Array(blockSize + innerHash.length);
  outerInput.set(oPad);
  outerInput.set(innerHash, blockSize);
  return sha256Bytes(outerInput);
}

function encodeHtmlEntities(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getBrowserUserAgent(): string {
  return typeof navigator !== 'undefined' && navigator.userAgent
    ? navigator.userAgent
    : 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Mobile Safari/537.36';
}

class NewtokiPlugin implements Plugin.PluginBase {
  id = 'newtoki.novel';
  name = 'Newtoki';
  icon = 'icon.png';
  site = SITE;
  version = '1.1.3';

  imageRequestInit: Plugin.ImageRequestInit = {
    headers: {
      Referer: SITE + '/',
    },
  };

  private defaultHeaders(): Record<string, string> {
    return {
      'Referer': this.site,
      'Accept':
        'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    };
  }

  // --- Base64url helpers ---
  private base64urlEncode(buf: Uint8Array): string {
    let binary = '';
    for (const byte of buf) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary)
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
  }

  private base64urlDecode(str: string): Uint8Array {
    let s = str.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4 !== 0) s += '=';
    const binary = atob(s);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  private textToParagraphs(text: string): string {
    return text
      .split(/\n{2,}/)
      .map((p: string) => p.trim())
      .filter((p: string) => p.length > 0)
      .map((p: string) => `<p>${encodeHtmlEntities(p)}</p>`)
      .join('');
  }

  private hmacSha256(key: string, message: string): string {
    const enc = new TextEncoder();
    return this.base64urlEncode(
      hmacSha256Bytes(enc.encode(key), enc.encode(message)),
    );
  }

  // --- XOR decrypt payload ---
  private xorDecrypt(payload: string, key: string): string {
    const payloadBytes = this.base64urlDecode(payload);
    const keyBytes = this.base64urlDecode(key);
    const result = new Uint8Array(payloadBytes.length);
    for (let i = 0; i < payloadBytes.length; i++) {
      result[i] = payloadBytes[i] ^ keyBytes[i % keyBytes.length];
    }
    return new TextDecoder('utf-8').decode(result);
  }

  // --- Novel list parsing ---
  private parseNovelList($: any): Plugin.NovelItem[] {
    const novels: Plugin.NovelItem[] = [];

    $('a.novel-card').each((_i: number, el: any) => {
      const $el = $(el);
      const path = $el.attr('href') || '';
      const name = $el.find('.nv-title').text().trim();
      const cover = $el.find('.nv-thumb img').attr('src') || undefined;

      if (name && path) {
        novels.push({ name, path, cover });
      }
    });

    return novels;
  }

  get filters(): Filters {
    const getLabel = (kr: string, en: string) => `${kr} (${en})`;
    return {
      sort: {
        type: FilterTypes.Picker,
        label: getLabel('정렬', 'Sort'),
        value: '',
        options: [
          { label: getLabel('최신순', 'Latest'), value: '' },
          { label: getLabel('북마크순', 'Bookmarks'), value: 'bookmarks' },
          { label: getLabel('조회순', 'Views'), value: 'views' },
        ],
      },
      genre: {
        type: FilterTypes.Picker,
        label: getLabel('장르', 'Genre'),
        value: '',
        options: [
          { label: getLabel('전체', 'All'), value: '' },
          { label: getLabel('판타지', 'Fantasy'), value: '판타지' },
          { label: getLabel('무협', 'Martial Arts'), value: '무협' },
          { label: getLabel('19금', 'Adult (19+)'), value: '19금' },
          { label: getLabel('현대', 'Modern'), value: '현대' },
          { label: getLabel('로맨스', 'Romance'), value: '로맨스' },
          {
            label: getLabel('로맨스 판타지', 'Romance Fantasy'),
            value: '로맨스 판타지',
          },
          { label: 'BL', value: 'BL' },
          { label: getLabel('라노벨', 'Light Novel'), value: '라노벨' },
          { label: getLabel('기타', 'Other'), value: '기타' },
        ],
      },
      platform: {
        type: FilterTypes.Picker,
        label: getLabel('플랫폼', 'Platform'),
        value: '',
        options: [
          { label: getLabel('전체', 'All'), value: '' },
          {
            label: getLabel('직접 업로드', 'Direct Upload'),
            value: '직접 업로드',
          },
          { label: getLabel('노벨피아', 'Novelpia'), value: '노벨피아' },
          { label: getLabel('북토끼', 'Booktoki'), value: '북토끼' },
          { label: getLabel('문피아', 'Munpia'), value: '문피아' },
          { label: getLabel('조아라', 'Joara'), value: '조아라' },
          {
            label: getLabel('카카오페이지', 'KakaoPage'),
            value: '카카오페이지',
          },
          {
            label: getLabel('네이버 시리즈', 'Naver Series'),
            value: '네이버 시리즈',
          },
          { label: getLabel('리디북스', 'Ridibooks'), value: '리디북스' },
          { label: getLabel('기타', 'Other'), value: '기타' },
        ],
      },
    } satisfies Filters;
  }

  async popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<Filters>,
  ): Promise<Plugin.NovelItem[]> {
    const { filters } = options;

    const url = new URL(`${this.site}/novel`);

    if (pageNo > 1) {
      url.searchParams.set('page', pageNo.toString());
    }

    if (options.showLatestNovels) {
      // Latest mode - no sort param needed, default is latest
    } else if (filters) {
      if (filters.sort?.value) {
        url.searchParams.set('sort', filters.sort.value as string);
      }
      if (filters.genre?.value) {
        url.searchParams.set('g', filters.genre.value as string);
      }
      if (filters.platform?.value) {
        url.searchParams.set('p', filters.platform.value as string);
      }
    }

    const body = await fetchText(url.toString(), {
      headers: this.defaultHeaders(),
    });
    if (!body) {
      throw new Error(
        'This website is using Cloudflare to protect against malicious bots. Use WebView to bypass it.',
      );
    }
    const $ = loadCheerio(body);

    const novels = this.parseNovelList($);

    return novels;
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const url = `${this.site}${novelPath}`;
    const body = await fetchText(url, { headers: this.defaultHeaders() });
    if (!body) {
      throw new Error(
        'This website is using Cloudflare to protect against malicious bots. Use WebView to bypass it.',
      );
    }
    const $ = loadCheerio(body);

    // Parse novel info
    const name = $('section.novel-detail .nd-info h1').text().trim();
    const cover =
      $('section.novel-detail .nd-thumb img').attr('src') || undefined;
    const authorText = $('section.novel-detail .nd-meta span')
      .first()
      .text()
      .trim();
    const summary = $('section.novel-detail .nd-desc').text().trim();
    const genres = $('section.novel-detail .hero-v2-tags a')
      .map((_i: number, el: any) => $(el).text().replace('#', '').trim())
      .get()
      .join(',');

    // Parse chapters
    const chapters: Plugin.ChapterItem[] = [];
    $('ul.novel-eps > li').each((_i: number, el: any) => {
      const $el = $(el);
      const chapterLink = $el.find('a');
      const chapterPath = chapterLink.attr('href') || '';
      const chapterName = $el.find('.ne-title').text().trim();
      const releaseTime = $el.find('.ne-date').text().trim();
      const epNum = $el.attr('data-ep');

      if (chapterPath) {
        chapters.push({
          name: chapterName || `${epNum}화`,
          path: chapterPath,
          releaseTime: this.convertDate(releaseTime),
          chapterNumber: epNum ? parseInt(epNum) : undefined,
        });
      }
    });

    // Chapters are listed newest-first on the page, reverse for correct order
    chapters.reverse();

    const novel: Plugin.SourceNovel = {
      path: novelPath,
      name,
      author: authorText,
      summary,
      genres,
      cover,
      status: NovelStatus.Unknown,
      chapters,
    };

    return novel;
  }

  // Format: "yy. mm. dd."
  convertDate(date: string) {
    const [yy, mm, dd] = date.split('.').map(s => s.trim());
    if (!dd || !mm || !yy) return null;
    return `20${yy}-${mm}-${dd}`;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const url = `${this.site}${chapterPath}`;
    const userAgent = getBrowserUserAgent();

    const pageHtml = await fetchText(url, {
      headers: { ...this.defaultHeaders(), 'User-Agent': userAgent },
    });

    const tokenMatch =
      pageHtml.match(
        /\\"token\\":\\"(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)\\"/,
      ) ||
      pageHtml.match(
        /"token":"(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)"/,
      );
    if (!tokenMatch) {
      throw new Error('Unable to load content (token not found).');
    }
    const token = tokenMatch[1];

    const pathMatch = chapterPath.match(/\/novel\/(\d+)\/(\d+)/);
    if (!pathMatch) {
      throw new Error('Invalid chapter path.');
    }
    const novelId = pathMatch[1];
    const episodeId = pathMatch[2];

    let nvCookie = '';

    const nvRes = await fetchApi(`${this.site}/api/nv-issue`, {
      method: 'POST',
      headers: {
        ...this.defaultHeaders(),
        'User-Agent': userAgent,
        'Content-Type': 'application/json',
      },
    });

    const setCookieHeader = nvRes.headers?.get?.('set-cookie') || '';

    if (setCookieHeader) {
      const nvFromHeader = setCookieHeader.match(/nv=([A-Za-z0-9_.-]+)/);
      if (nvFromHeader) {
        nvCookie = nvFromHeader[1];
      }
    }

    if (!nvCookie) {
      throw new Error('Unable to load content (nv cookie not found).');
    }

    // Generate nonce
    const nonceBytes = new Uint8Array(24);
    for (let i = 0; i < nonceBytes.length; i++) {
      nonceBytes[i] = Math.floor(Math.random() * 256);
    }
    const nonce = this.base64urlEncode(nonceBytes);

    const proofMessage = `${token}.${nonce}.${userAgent}`;
    const proof = this.hmacSha256(nvCookie, proofMessage);
    const contentRes = await fetchApi(`${this.site}/api/novel-content`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': userAgent,
        Cookie: `nv=${nvCookie}`,
        'x-novel-client': 'shadow-v2',
        'Origin': this.site,
        'Referer': url,
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
      },
      body: JSON.stringify({ novelId, episodeId, token, nonce, proof }),
    });

    const contentJson = await contentRes.json();

    if (!contentJson.ok || contentJson.empty || !contentJson.payload) {
      throw new Error('Unable to load content (json error).');
    }
    const xorKey = nvCookie.split('.')[0] || '';
    if (!xorKey) {
      throw new Error('Decryption key not available.');
    }

    const decrypted = this.xorDecrypt(contentJson.payload, xorKey);

    // Parse the decrypted content
    let chapterHtml = '';
    try {
      const parsed = JSON.parse(decrypted);
      if (parsed.kind === 'html' && typeof parsed.html === 'string') {
        chapterHtml = parsed.html;
      } else if (parsed.kind === 'text' && typeof parsed.text === 'string') {
        chapterHtml = this.textToParagraphs(parsed.text);
      } else {
        chapterHtml = this.textToParagraphs(decrypted);
      }
    } catch {
      chapterHtml = this.textToParagraphs(decrypted);
    }

    if (!chapterHtml) throw new Error('No content available.');
    return chapterHtml;
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const url = `${this.site}/novel?page=${pageNo}&q=${encodeURIComponent(
      searchTerm,
    )}`;

    const body = await fetchText(url, { headers: this.defaultHeaders() });
    if (!body) {
      throw new Error(
        'This website is using Cloudflare to protect against malicious bots. Use WebView to bypass it.',
      );
    }
    const $ = loadCheerio(body);

    const novels = this.parseNovelList($);

    return novels;
  }

  resolveUrl(path: string, isNovel?: boolean): string {
    return `${this.site}${path}`;
  }
}

export default new NewtokiPlugin();
