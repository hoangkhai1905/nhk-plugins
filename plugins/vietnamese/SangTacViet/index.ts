import { fetchApi } from '@libs/fetch';
import { NovelStatus } from '@libs/novelStatus';
import { storage } from '@libs/storage';
/* eslint-disable no-useless-escape */
import { load as parseHTML } from 'cheerio';

import { Plugin } from '@/types/plugin';

const HTML_ENTITY_DECODE: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(amp|lt|gt|quot|apos|nbsp|#(\d+)|#x([0-9a-f]+));/gi,
    (match, name: string, dec?: string, hex?: string) => {
      if (dec) return String.fromCodePoint(Number(dec));
      if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
      return HTML_ENTITY_DECODE[name.toLowerCase()] ?? match;
    },
  );
}

function encodeHtmlEntities(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

import { formatAiNames, parseAiStream, STVAiError } from './aiTranslate';
import { ABT_HOSTS, HOST_PATTERNS, looksLikeExternalUrl } from './ExternalURL';
import filters from './filters';
import { applyNameEngine } from './nameEngine';
import {
  resolvePresetOrFilters,
  resolveSavedSearchCommand,
  SAVED_SEARCH_SETTINGS,
} from './presets';
import { STVChapterError } from './STVError';

const SITE = 'https://sangtacviet.app';

const CAPTCHA_PATH = '/captcha/';

const GH_UPDATE =
  'https://raw.githubusercontent.com/sangtacviet/sangtacviet.github.io/main/update.json';

const DOMAIN_URLS = [
  'https://sangtacviet.app',
  'https://sangtacviet.xyz',
  'https://sangtacviet.pro',
  'https://dns1.stv-appdomain-00000001.org',
  'http://14.225.254.182', // ??? wtf
];
const DOMAINS = Object.fromEntries(DOMAIN_URLS.map(u => [new URL(u).host, u]));

function detectHostFromUrl(
  input: string,
): { host: string; bookid: string; chapterid?: string } | null {
  for (const host in HOST_PATTERNS) {
    for (const pat of HOST_PATTERNS[host]) {
      const m = new RegExp(pat, 'i').exec(input);
      if (!m) continue;
      if (m[2] !== undefined && m[2] !== m[1] && /^[\d_\-]+$/.test(m[2])) {
        if (m[1]) return { host, bookid: m[1], chapterid: m[2] };
      }
      if (m[1]) return { host, bookid: m[1] };
    }
  }
  return null;
}

// ── Webfont glyph decode ─────────────────────────────
const GLYPH_MAP: Record<string, string> = {};
// prettier-ignore
([
  [0xE01B, 'A'], [0xE01E, 'y'], [0xE05F, '3'], [0xE063, 'z'], [0xE06B, 'K'], [0xE06C, 't'],
  [0xE089, 'l'], [0xE0D5, 'S'], [0xE0D6, 'T'], [0xE100, 'o'], [0xE101, 'P'], [0xE116, '4'],
  [0xE122, 'W'], [0xE124, 'Z'], [0xE14B, 'J'], [0xE160, 'e'], [0xE184, 'O'], [0xE186, 'D'],
  [0xE1A4, 'f'], [0xE1AD, 'e'], [0xE1B4, 'k'], [0xE1B8, 'f'], [0xE1BF, 'n'], [0xE1C0, 'Y'],
  [0xE1C1, '1'], [0xE1D8, 'K'], [0xE1E4, 'M'], [0xE1EA, 'Y'], [0xE215, 'C'], [0xE218, 'A'],
  [0xE22B, 'h'], [0xE240, 'x'], [0xE248, 'v'], [0xE257, 'G'], [0xE27E, 'b'], [0xE2A9, 'B'],
  [0xE2C5, 's'], [0xE2C7, 't'], [0xE2CA, 'G'], [0xE2E3, 'k'], [0xE2F8, 'q'], [0xE30F, 'F'],
  [0xE311, 'u'], [0xE32F, 'E'], [0xE334, '2'], [0xE34A, 'I'], [0xE37C, 'R'], [0xE38F, 'v'],
  [0xE39B, 'X'], [0xE3B0, 'l'], [0xE3B7, '7'], [0xE3F1, 'l'], [0xE41B, 'o'], [0xE41C, 'H'],
  [0xE426, 'S'], [0xE427, 'J'], [0xE43E, '6'], [0xE44E, 'X'], [0xE46A, 'b'], [0xE477, 'y'],
  [0xE49A, 'c'], [0xE4A3, '8'], [0xE4AE, '2'], [0xE4CC, 's'], [0xE4D3, '5'], [0xE4DB, 'L'],
  [0xE4DF, 'N'], [0xE4EC, '5'], [0xE4F3, 'r'], [0xE519, '0'], [0xE51F, 'g'], [0xE550, 'E'],
  [0xE557, 'h'], [0xE566, 'N'], [0xE571, 'F'], [0xE57B, 'O'], [0xE5BD, 'C'], [0xE5C1, 'd'],
  [0xE5C9, '8'], [0xE5D1, 'x'], [0xE5DC, 'm'], [0xE5E1, '9'], [0xE5F0, 'u'], [0xE5FA, 'm'],
  [0xE5FF, 'a'], [0xE603, 'U'], [0xE62A, 'w'], [0xE636, 'P'], [0xE63E, 'D'], [0xE648, '6'],
  [0xE65B, 'H'], [0xE65D, 'z'], [0xE660, '9'], [0xE68D, '1'], [0xE691, 'M'], [0xE6A4, 'q'],
  [0xE6A5, 'c'], [0xE6D7, 'W'], [0xE6E0, 'R'], [0xE6F1, 'T'], [0xE6F3, 'a'], [0xE6F5, 'g'],
  [0xE705, 'w'], [0xE71A, '3'], [0xE735, 'Z'], [0xE74F, 'Q'], [0xE762, 'r'], [0xE765, 'n'],
  [0xE775, 'V'], [0xE77A, 'd'], [0xE77D, 'L'], [0xE77E, '4'], [0xE7C7, 'U'], [0xE7E5, '0'],
  [0xE7F6, '7'], [0xE902, 'A'], [0xE915, 'O'], [0xE91F, 'e'], [0xE946, 'a'], [0xE95D, '2'],
  [0xE97B, 'f'], [0xE9A8, 'y'], [0xE9CC, 'P'], [0xE9D5, 'o'], [0xE9D7, 'r'], [0xE9F8, 'O'],
  [0xE9F9, 'K'], [0xEA15, 'e'], [0xEA20, 'Y'], [0xEA24, 'N'], [0xEA2D, 'v'], [0xEA2E, 'R'],
  [0xEA2F, 'C'], [0xEA43, '4'], [0xEA47, 'l'], [0xEA65, 'S'], [0xEA75, 'M'], [0xEA76, 'H'],
  [0xEA77, 'u'], [0xEA82, 'o'], [0xEAA1, 'k'], [0xEAA4, 'a'], [0xEAA5, 'x'], [0xEAA6, 'z'],
  [0xEAB2, '6'], [0xEAB4, 't'], [0xEABB, 'y'], [0xEAC5, 'w'], [0xEACF, 'b'], [0xEAD5, 'L'],
  [0xEAE3, 'A'], [0xEAED, 'F'], [0xEB02, 's'], [0xEB06, 's'], [0xEB0E, 'C'], [0xEB0F, 'R'],
  [0xEB18, 'w'], [0xEB27, 'D'], [0xEB62, 'l'], [0xEB63, '9'], [0xEB75, 'h'], [0xEB85, 'X'],
  [0xEBEC, 'k'], [0xEBF6, 'N'], [0xEC0F, 'q'], [0xEC19, 'J'], [0xEC50, '7'], [0xEC6D, 'g'],
  [0xEC75, 'd'], [0xEC85, 'n'], [0xECAD, 'V'], [0xECB4, 'S'], [0xECD4, 'L'], [0xECDB, 'Z'],
  [0xECE6, 'E'], [0xECF8, 'U'], [0xED07, 'V'], [0xED2C, 'Q'], [0xED35, 'l'], [0xED37, 'J'],
  [0xED48, 'W'], [0xED64, '5'], [0xED71, '2'], [0xED72, 'v'], [0xED8C, 'E'], [0xEDEB, 'Y'],
  [0xEDEC, '5'], [0xEDED, 'm'], [0xEE01, 'c'], [0xEE09, 'Q'], [0xEE0C, 'n'], [0xEE0F, 'u'],
  [0xEE47, 'W'], [0xEE5C, 'P'], [0xEE69, 'b'], [0xEE8D, '0'], [0xEEA1, 'X'], [0xEEBB, 'F'],
  [0xEEC1, 'I'], [0xEECC, 'B'], [0xEECF, 'c'], [0xEEDA, '1'], [0xEEDB, 'D'], [0xEEE3, 'G'],
  [0xEF1F, '8'], [0xEF26, 'K'], [0xEF35, 'x'], [0xEF37, '6'], [0xEF3A, 'd'], [0xEF57, 'H'],
  [0xEF5A, 'U'], [0xEF61, 'G'], [0xEF91, '8'], [0xEF94, 'T'], [0xEFC8, 'm'], [0xEFD4, '1'],
  [0xEFD7, 'Z'], [0xEFDA, 'h'], [0xEFEE, '3'], [0xEFEF, '4'], [0xEFF6, '3'], [0xF00A, 'q'],
  [0xF019, 'T'], [0xF050, 'B'], [0xF065, '0'], [0xF073, '7'], [0xF096, 'z'], [0xF0A6, 't'],
  [0xF0BA, 'r'], [0xF0BD, 'M'], [0xF0C0, 'g'], [0xF7A0, '0'], [0xF7A1, '1'], [0xF7A2, '2'],
  [0xF7A3, '3'], [0xF7A4, '4'], [0xF7A5, '5'], [0xF7A6, '6'], [0xF7A7, '7'], [0xF7A8, '8'],
  [0xF7A9, '9'], [0xF8FF, '*'],
] as [number, string][]).forEach(([code, ch]) => {
  GLYPH_MAP[String.fromCharCode(code)] = ch;
});

function decodeGlyphs(text: string): string {
  let out = '';
  for (const ch of text) {
    out += GLYPH_MAP[ch] ?? ch;
  }
  return out;
}

// ── Content normalization  ─────────────────
function preprocess(path: string, str: string, bookhost: string): string {
  if (str.indexOf('chat-') >= 0) {
    return str;
  }
  if (bookhost === 'sangtac' || bookhost === 'dich') {
    str = str.replace(/<[^i\/]/g, '&gt;').replace(/[\n]+/g, '<br><br>');
    str = str.replace(/ ([,\.!\?:”]+)/g, '$1');
    if (bookhost == 'sangtac') {
      str = str.replace(/\[\[([^[\]]*)\]\]/g, function (match, encoded) {
        return `<img src="${encoded
          .split('-')
          .map(Number)
          .map((n: number) => String.fromCharCode(n))
          .join('')}">`;
      });
      return str;
    }
  }
  if (bookhost == 'fanqie') {
    str = str.replace(/.volumePicture.*?\}[^\w]+\}/s, '');
  }
  str = str.replace(/<\/p>\r\n<p>/g, '<br><br>');
  if (path.indexOf('ciweimao') > 0) {
    str = str.replace(/<span>.*?<\/span>/g, '');
    str = str.replace(
      /<img src="(.*?)".*?>/g,
      '<img referrerpolicy="no-referrer" src="$1">',
    );
  }
  if (bookhost == 'fanqie') {
    str = str.replace(/<\/?article>/g, '');
    str = str.replace(/_i_/g, '~');
  }

  str = str.replace(/đạo ?<\/i>:/g, 'nói</i>:');
  str = str.replace(/&nbsp;&nbsp;&nbsp;&nbsp;/g, '<br>');
  str = str.replace(/\n/g, '<br>');
  str = str.replace(/(\w) \./g, '$1.');
  str = str.replace(/((\w\.{1}[ \t])|(\w[!?]+(”|】)?))/g, '$1<br><br>');
  str = str.replace(/<br( ?\/)?>/gi, '<br><br>');
  str = str.replace(/(<br>(|\n|\t|\r| )*)+/g, '<br><br>');
  str = str.replace(/([\w>])“/g, '$1 “');
  str = str.replace(/(\w)<\/i><br>“/g, '$1</i>.<br>');
  str = str.replace(/ ”/g, '”');
  if (path.indexOf('uukanshu') > 0) {
    str = str.replace(/<div class="ad_content">.*?<\/div>/g, '');
  }
  if (path.indexOf('aikanshu') > 0) {
    str = str.replace(/<img.*?src="\/novel\/images.*?>/g, '');
  }

  str = str.replace(/<a href=.*?<\/a>/g, '');
  str = str.replace(/<br><br>([\)” 】!?]+)(<br>|$)/g, '$1$2');
  str = str.replace(/ ([,’]) /g, '$1 ');
  str = str.replace(/ ‘ /g, ' ‘');
  str = str.replace('<a&nbsp;href="http:', '');
  if (bookhost == 'faloo') {
    str = str.replace(/<br>/g, '<br>\n');
    str = str.replace(/<br>\n([^“][^\n“]*?)”<br>/g, '<br>“$1”<br>');
    str = str.replace(/<br>\n/g, '<br>');
  }
  str = str.replace(/<\/p><br><br><p>/g, '<br><br>');
  str = str.replace(/ ([,\.!\?”]+)/g, '$1');
  if (bookhost == 'fanqie') {
    str = str.replace(/src=".*?"/g, function (m) {
      return m.replace(/<br>/g, '');
    });
  }
  return str.replace('\ufffe', '');
}

function normalizeChapterHtml(
  host: string,
  raw: string,
  applyName?: boolean,
): string {
  let text = raw || '';
  if (!text) return '';
  const h = host.toLowerCase();

  if (h === 'sangtac' || h === 'dich') {
    text = decodeGlyphs(text);
  }

  // Convert any [img=w,h]{url}[/img] => <img>
  const regexImage = /\[img(=\d+,\d+)?\](.+)\[\/img\]/g;
  text = text.replace(regexImage, (match, dimensions, url) => {
    if (dimensions) {
      const [width, height] = dimensions.replace('=', '').split(',');
      return `<img src="${url}" width="${width}" height="${height}" />`;
    }
    return `<img src="${url}" />`;
  });

  const $ = parseHTML(text, null, false);

  if (h === 'fanqie') {
    $('header, footer').remove();
    $('*').removeAttr('idx');
  }

  // Detect & replace person names on the raw Hán tokens before they are
  // flattened into plain <p> text.
  if (applyName) applyNameEngine($);

  $('br').replaceWith('\n');

  const blockTags = [
    'p',
    'div',
    'article',
    'section',
    'li',
    'tr',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'blockquote',
    'ul',
    'ol',
  ];
  blockTags.forEach(tag => {
    $(tag).each((_, el) => {
      $(el).prepend('\n').append('\n');
    });
  });

  $('i').each((_, el) => {
    $(el).append(' ');
  });

  let output = '';
  function walk(node: any) {
    if (node.type === 'text') {
      output += node.data;
    } else if (node.type === 'tag') {
      if (node.name === 'img') {
        const src = node.attribs.src;
        if (src) {
          output += `\n__IMG__${src}__IMG__\n`;
        }
      } else {
        if (node.children) node.children.forEach(walk);
      }
    }
  }

  $.root().contents().toArray().forEach(walk);

  let t = decodeHtmlEntities(output);
  t = t.replace(/[\t\f\v ]+/g, ' ');
  t = t.replace(
    / +([,.;:!?%\)\]\}\u3002\uff0c\u3001\uff01\uff1f\uff1b\uff1a\u201d\u2019\u300d\u300f\u3011\u300b])/g,
    '$1',
  );
  t = t.replace(
    /\n+([,.;:!?%\)\]\}\u3002\uff0c\u3001\uff01\uff1f\uff1b\uff1a\u201d\u2019\u300d\u300f\u3011\u300b])/g,
    '$1',
  );
  t = t
    .replace(/[ ]*\n[ ]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return t;
}

function wrapWithParagraphs(rawText: string): string {
  if (!rawText) return '';
  const paragraphs = rawText.split('\n');
  const htmlResult = paragraphs
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .map(line => {
      if (line.startsWith('__IMG__') && line.endsWith('__IMG__')) {
        const src = line.substring(7, line.length - 7);
        return `<img src="${src}">`;
      }
      const parts = line.split(/(__IMG__.*?__IMG__)/);
      const inner = parts
        .map(part => {
          if (part.startsWith('__IMG__') && part.endsWith('__IMG__')) {
            const src = part.substring(7, part.length - 7);
            return `<img src="${src}">`;
          }
          return encodeHtmlEntities(part);
        })
        .join('');
      return `<p>${inner}</p>`;
    })
    .join('\n');
  return htmlResult;
}

class SangTacVietPlugin implements Plugin.PluginBase {
  id = 'sangtacviet';
  name = 'Sáng Tác Việt';
  icon = 'icon.png';
  customJS = 'custom.js';
  filters = filters;
  private cookieJar = new Map<string, Record<string, string>>();
  private active: { site: string; origin: string } | null = null;

  /** Mirror đang dùng được; hết hiệu lực khi người dùng đổi tên miền. */
  private get activeOrigin(): string | null {
    return this.active?.site === this.site ? this.active.origin : null;
  }

  private set activeOrigin(origin: string) {
    this.active = { site: this.site, origin };
  }

  get site() {
    return DOMAINS[this.selectedDomain] || SITE;
  }

  private get currentSite(): string {
    return this.activeOrigin || this.site;
  }

  version = '1.2.6';
  webStorageUtilized = true;

  pluginSettings: Plugin.PluginSettings = {
    selectedDomain: {
      type: 'Select',
      label: 'Tên miền',
      value: 'sangtacviet.app',
      options: Object.keys(DOMAINS).map(h => ({ label: h, value: h })),
    },
    translateEnabled: {
      type: 'Switch',
      label: 'Dịch truyện (Mở/Tắt)',
      value: true,
    },
    translateEngine: {
      type: 'Select',
      label: 'Công cụ dịch (Tiếng Việt)',
      value: 'convert',
      options: [
        { label: 'Convert', value: 'convert' },
        { label: 'Bing', value: 'bing' },
        { label: 'Google', value: 'google' },
        {
          label: 'AI (đăng nhập & cài API key trong WebView)',
          value: 'llm',
        },
      ],
    },
    removeSystemMessage: {
      type: 'Switch',
      label: 'Tự động xóa một số tin nhắn hệ thống của STV',
      value: false,
    },
    autoRetry: {
      type: 'Switch',
      label:
        'Tự động thử lại khi tải chương thất bại (Tối đa 10 lần, cách nhau 1 giây)',
      value: false,
    },
    forceFetch: {
      type: 'Switch',
      label: 'Bắt buộc yêu cầu máy chủ tải lại chương (rescan)',
      value: false,
    },
    autoName: {
      type: 'Switch',
      label: 'Tự động nhận diện & thay tên riêng (theo bảng họ + tần suất)',
      value: false,
    },
    showRatingInSummary: {
      type: 'Switch',
      label: 'Hiện thống kê & bình luận trong tóm tắt',
      value: true,
    },
    ...SAVED_SEARCH_SETTINGS,
  };

  get selectedDomain(): string {
    return (storage.get('selectedDomain') as string) || 'sangtacviet.app';
  }

  get translateEnabled(): boolean {
    return storage.get('translateEnabled') !== false;
  }

  get translateEngine(): string {
    return (storage.get('translateEngine') as string) || 'convert';
  }

  get autoRetry() {
    return storage.get('autoRetry') as boolean;
  }

  get removeSystemMessage() {
    return storage.get('removeSystemMessage') as boolean;
  }

  get autoName() {
    return storage.get('autoName') as boolean;
  }

  get forceFetch() {
    return storage.get('forceFetch') as boolean;
  }

  get showRatingInSummary(): boolean {
    return storage.get('showRatingInSummary') !== false;
  }

  private getCandidateOrigins(): string[] {
    const preferred = this.site;
    const ordered = [this.activeOrigin, preferred, ...DOMAIN_URLS].filter(
      (v): v is string => Boolean(v),
    );
    return [...new Set(ordered)];
  }

  private async fetchWithFailover(
    pathWithQuery: string,
    initOrFactory?:
      | Parameters<typeof fetchApi>[1]
      | ((origin: string) => Parameters<typeof fetchApi>[1]),
  ): Promise<{ res: Response; origin: string }> {
    const path = pathWithQuery.startsWith('/')
      ? pathWithQuery
      : `/${pathWithQuery}`;
    const origins = this.getCandidateOrigins();
    let lastError: unknown;
    let lastResponse: { res: Response; origin: string } | null = null;

    for (const origin of origins) {
      const init =
        typeof initOrFactory === 'function'
          ? initOrFactory(origin)
          : initOrFactory;
      try {
        const res = await fetchApi(`${origin}${path}`, init);
        if (res.status === 0 || res.status >= 520) {
          lastResponse = { res, origin };
          continue;
        }
        this.activeOrigin = origin;
        return { res, origin };
      } catch (err) {
        lastError = err;
      }
    }

    if (lastResponse) {
      return lastResponse;
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('Không thể kết nối tới bất kỳ máy chủ Sáng Tác Việt nào.');
  }

  private async fetchTextWithFailover(
    pathWithQuery: string,
    initOrFactory?:
      | Parameters<typeof fetchApi>[1]
      | ((origin: string) => Parameters<typeof fetchApi>[1]),
  ): Promise<string> {
    const { res } = await this.fetchWithFailover(pathWithQuery, initOrFactory);
    return res.text();
  }

  private getOriginJar(origin: string): Record<string, string> {
    let jar = this.cookieJar.get(origin);
    if (!jar) {
      jar = {};
      this.cookieJar.set(origin, jar);
    }
    return jar;
  }

  private absorbSetCookieHeader(origin: string, header: string): void {
    const jar = this.getOriginJar(origin);
    const parts = header.split(/,(?=\s*[A-Za-z0-9_-]+=)/);
    for (const raw of parts) {
      const seg = raw.split(';')[0].trim();
      if (!seg) continue;
      const eq = seg.indexOf('=');
      if (eq <= 0) continue;
      const name = seg.substring(0, eq).trim();
      const value = seg.substring(eq + 1).trim();
      if (!name || value === '' || /max-age=0/i.test(raw)) {
        delete jar[name];
      } else {
        jar[name] = value;
      }
    }
  }

  applyTranslationCookies(origin: string): void {
    let transmode: string;
    let foreignlang: string;

    if (!this.translateEnabled) {
      transmode = 'chinese';
      foreignlang = 'vi';
    } else {
      switch (this.translateEngine) {
        case 'bing':
          transmode = 'tfms';
          foreignlang = 'vi';
          break;
        case 'google':
          transmode = 'name';
          foreignlang = 'gg_vi';
          break;
        case 'llm':
          transmode = 'llm';
          foreignlang = 'vi';
          break;
        case 'convert':
        default:
          transmode = 'name';
          foreignlang = 'vi';
          break;
      }
    }

    const jar = this.getOriginJar(origin);
    jar.transmode = transmode;
    jar.foreignlang = foreignlang;
  }

  private _cookieHeader(origin: string): Record<string, string> {
    const jar = this.getOriginJar(origin);
    const parts: string[] = [];
    for (const k in jar) {
      if (jar[k]) parts.push(`${k}=${jar[k]}`);
    }
    return parts.length ? { Cookie: parts.join('; ') } : {};
  }

  parseNovelsFromHTML(html: string): Plugin.NovelItem[] {
    const novels: Plugin.NovelItem[] = [];
    const $ = parseHTML(html);
    $('a.booksearch').each((_, el) => {
      const href = $(el).attr('href') || '';
      const name = $(el).find('.searchbooktitle').text().trim();
      const cover = this.fixCoverUrl($(el).find('img').attr('src'));
      if (href && name) {
        novels.push({ name, cover, path: href });
      }
    });
    return novels;
  }

  private async fetchUserBookshelf(
    method: 'bookmarked' | 'mybook',
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const params = new URLSearchParams({
      method,
      p: String(Math.max(0, pageNo - 1)),
    });

    const { res, origin } = await this.fetchWithFailover(
      `/mobile/booklist.php?${params.toString()}`,
      candidateOrigin => ({
        headers: {
          'x-stv-transport': 'app',
          'x-requested-with': 'com.sangtacviet.mobilereader',
          Accept: 'application/json',
          Referer: `${candidateOrigin}/`,
        },
      }),
    );
    if (!res.ok) {
      throw new Error(
        `Không thể tải tủ sách Sáng Tác Việt (HTTP ${res.status}).`,
      );
    }

    const data = (await res.json()) as {
      code?: number;
      text?: string;
      message?: string;
      list?: {
        id?: string | number;
        bookid?: string | number;
        host?: string;
        name?: string;
        tname?: string;
        hname?: string;
        title?: string;
        thumb?: string;
        cover?: string;
      }[];
    };

    const rawMsg = String(data?.text || data?.message || '');
    if (
      data?.code === 102 ||
      /permission denied|chưa đăng nhập|not login/i.test(rawMsg)
    ) {
      throw new Error(
        'Bạn chưa đăng nhập Sáng Tác Việt. Hãy mở WebView của nguồn để đăng nhập trước.',
      );
    }

    const items = Array.isArray(data?.list) ? data.list : [];
    const novels: Plugin.NovelItem[] = [];
    for (const item of items) {
      const host = String(item?.host || '').trim();
      const id = String(item?.id ?? item?.bookid ?? '').trim();
      if (!host || !id) continue;

      const name =
        String(
          item?.tname || item?.name || item?.title || item?.hname || '',
        ).trim() || `${host} | ${id}`;
      const rawThumb =
        typeof item?.thumb === 'string'
          ? item.thumb
          : typeof item?.cover === 'string'
            ? item.cover
            : '';
      const cover = rawThumb
        ? this.fixCoverUrl(
            rawThumb.startsWith('http') ? rawThumb : `${origin}${rawThumb}`,
          )
        : undefined;

      novels.push({
        name,
        path: `/truyen/${host}/1/${id}/`,
        cover,
      });
    }

    return novels;
  }

  async popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const novels = await this.browseNovels(pageNo, options);
    return pageNo === 1 && storage.get('captchaOrigin')
      ? [this.captchaItem('⚠️ Cần xác thực captcha'), ...novels]
      : novels;
  }

  private async browseNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const resolved = resolvePresetOrFilters(
      pageNo,
      options.filters,
      options.showLatestNovels,
    );
    if (resolved.kind === 'search') {
      return this.searchNovels(resolved.query, pageNo);
    }

    const filters = resolved.filters;
    const library = filters?.library?.value || '';
    if (library === 'bookmarked' || library === 'mybook') {
      return this.fetchUserBookshelf(library, pageNo);
    }

    let sort = options.showLatestNovels ? 'update' : 'view';
    let minc = '0';
    let category = '';
    let type = '';
    let step = '';
    let host = '';
    let tag = '';

    if (filters) {
      if (filters.sort?.value) sort = filters.sort.value;
      minc = filters.minc?.value || '0';
      category = filters.category?.value || '';
      type = filters.type?.value || '';
      step = filters.step?.value || '';
      host = filters.host?.value || '';
      tag = filters.tag?.value?.join(',') || '';
    }

    const params = new URLSearchParams({
      find: '',
      minc,
      sort,
      tag,
      p: String(pageNo),
    });
    if (category) params.set('category', category);
    if (type) params.set('type', type);
    if (step) params.set('step', step);
    if (host) params.set('host', host);

    const html = await this.fetchTextWithFailover(
      `/io/searchtp/searchBooks?${params.toString()}`,
    );
    return this.parseNovelsFromHTML(html);
  }

  fixCoverUrl(url: any): string | undefined {
    if (!url) return undefined;
    if (
      typeof url === 'string' &&
      url.startsWith('http://') &&
      !/^http:\/\/\d+(?:\.\d+){3}(?:[:/]|$)/i.test(url)
    ) {
      return url.replace(/^http:/, 'https:');
    }
    return url as string;
  }

  // Captcha gắn với phiên của plugin nên WebView không hiện được. App như Reikai
  // chặn script trong chương, vì vậy ảnh nằm trong một "chương" và mã được gửi
  // qua ô tìm kiếm.
  private get captchaOrigin(): string {
    return (storage.get('captchaOrigin') as string) || this.currentSite;
  }

  private async captchaImageHtml(): Promise<string> {
    const res = await fetchApi(
      `${this.captchaOrigin}/generate_captcha.php?random=${Date.now()}`,
      // `binary` giữ nguyên byte ảnh trên Reikai; app khác bỏ qua.
      { binary: true } as unknown as Parameters<typeof fetchApi>[1],
    );
    if (!res.ok) throw new Error(`Không tải được captcha (${res.status}).`);
    let bytes = '';
    for (const byte of new Uint8Array(await res.arrayBuffer())) {
      bytes += String.fromCharCode(byte);
    }
    return `<p><img src="data:image/png;base64,${btoa(bytes)}"></p><p>Cách đọc: bắt đầu từ ký tự khoanh đỏ rồi đi theo mũi tên, lấy đủ cả ký hiệu như + % và phân biệt chữ hoa, chữ thường.</p><p>Sau đó quay lại nguồn Sáng Tác Việt và tìm: captcha &lt;mã&gt;, viết liền không dấu cách trong mã.</p><p>Đúng mã thì truyện bạn đang đọc sẽ hiện ra. Muốn đổi ảnh khác thì tìm: captcha</p>`;
  }

  private async submitCaptcha(token: string): Promise<boolean> {
    const res = await fetchApi(
      `${this.captchaOrigin}/index.php?ngmar=verifyca`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          ajax: 'verifycaptcha',
          token,
          purpose: 'read',
          provider: 'sangtacviet',
        }).toString(),
      },
    );
    if (!res.ok) throw new Error(`Không gửi được mã captcha (${res.status}).`);
    return (await res.text()).trim() === 'success';
  }

  private captchaItem(name: string): Plugin.NovelItem {
    // Đường dẫn mới mỗi lần để app không dùng lại ảnh cũ trong cache.
    return { name, path: `${CAPTCHA_PATH}${Date.now()}/` };
  }

  private clearCaptcha(): void {
    if (!storage.get('captchaOrigin')) return;
    storage.delete('captchaOrigin');
    storage.delete('captchaBook');
  }

  private async lookupNovel(
    host: string,
    bookid: string,
  ): Promise<Plugin.NovelItem> {
    const path = `/truyen/${host}/1/${bookid}/`;
    let name = `${host} | ${bookid}`;
    let cover: string | undefined;
    try {
      const infoParams = new URLSearchParams({
        host,
        hid: bookid,
      });
      const { res: infoRes, origin } = await this.fetchWithFailover(
        `/mobile/bookinfo.php?${infoParams.toString()}`,
        candidateOrigin => ({
          headers: {
            'x-stv-transport': 'app',
            'x-requested-with': 'com.sangtacviet.mobilereader',
            Referer: `${candidateOrigin}${path}`,
          },
        }),
      );
      const infoJson = await infoRes.json();
      if (infoJson?.code === 100 && infoJson.book) {
        const b = infoJson.book;
        name = (b.tname || b.name || name).trim();
        if (b.thumb) {
          cover = this.fixCoverUrl(
            b.thumb.startsWith('http') ? b.thumb : `${origin}${b.thumb}`,
          );
        }
      }
    } catch {
      // best-effort enrichment; fall back to placeholder name/cover
    }
    return { name, cover, path };
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    if (novelPath.startsWith(CAPTCHA_PATH)) {
      return {
        path: novelPath,
        name: 'Xác thực captcha',
        summary:
          'Mở chương bên dưới để xem ảnh, rồi tìm "captcha <mã trong ảnh>" trong nguồn Sáng Tác Việt.',
        status: NovelStatus.Unknown,
        chapters: [{ name: 'Xem ảnh captcha', path: `${novelPath}anh/` }],
      };
    }

    // Extract host and bookid from path: /truyen/{host}/{sty}/{bookid}/
    const pathParts = novelPath.replace(/^\/|\/$/g, '').split('/');
    const bookHost = pathParts[1] || '';
    const bookId = pathParts[3] || '';
    const refererPath = `/truyen/${bookHost}/${pathParts[2] || '1'}/${bookId}/`;

    const buildHeaders = (origin: string) => ({
      'x-stv-transport': 'app',
      'x-requested-with': 'com.sangtacviet.mobilereader',
      Referer: `${origin}${refererPath}`,
    });

    const novel: Plugin.SourceNovel = {
      path: novelPath,
      name: 'Không có tiêu đề',
    };

    const statParts: string[] = [];

    // Step 1: Fetch novel info via JSON API
    if (bookHost && bookId) {
      const infoParams = new URLSearchParams({
        host: bookHost,
        hid: bookId,
      });
      const { res: infoRes, origin } = await this.fetchWithFailover(
        `/mobile/bookinfo.php?${infoParams.toString()}`,
        candidateOrigin => ({ headers: buildHeaders(candidateOrigin) }),
      );
      const infoJson = await infoRes.json();

      if (infoJson.code === 100 && infoJson.book) {
        const book = infoJson.book;
        novel.name = (book.tname || book.name || 'Không có tiêu đề').trim();
        novel.author = (book.hauthor || book.author || '').trim();
        novel.summary = decodeHtmlEntities(book.info || '')
          .replace(/<br\s*\/?>/gi, '\n') // <br>, <br/>, <br />
          .replace(/\t/g, ' ')
          .replace(/\r\n|\r/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        novel.genres = (book.category || '').trim();
        novel.cover = this.fixCoverUrl(
          book.thumb && book.thumb.startsWith('http')
            ? book.thumb
            : `${origin}${book.thumb}`,
        );

        const formatMetric = (val: unknown): string | null => {
          const n = Number(val);
          return Number.isFinite(n) && n > 0 ? n.toLocaleString('en-US') : null;
        };
        const views = formatMetric(book.view);
        const likes = formatMetric(book.liked);
        const subs = formatMetric(book.subscribe);
        const bookmarks = formatMetric(book.bookmark);
        if (views) statParts.push(`👁️ ${views} lượt đọc`);
        if (likes) statParts.push(`👍 ${likes} thích`);
        if (subs) statParts.push(`🔔 ${subs} theo dõi`);
        if (bookmarks) statParts.push(`🔖 ${bookmarks} đề cử`);

        const st = String(book.status || '')
          .trim()
          .toLowerCase();
        if (st === '0' || st === 'hoàn thành')
          novel.status = NovelStatus.Completed;
        else if (st === '1' || st === 'còn tiếp')
          novel.status = NovelStatus.Ongoing;
        else if (st === '2' || st === 'tạm ngưng')
          novel.status = NovelStatus.OnHiatus;
        else novel.status = NovelStatus.Unknown;
      } else {
        // Fallback to HTML scraping if JSON API fails
        const { res } = await this.fetchWithFailover(
          novelPath,
          candidateOrigin => ({ headers: buildHeaders(candidateOrigin) }),
        );
        const html = await res.text();
        const $ = parseHTML(html);
        novel.name =
          $('meta[property="og:novel:book_name"]').attr('content') ||
          $('#book_name2').text().trim() ||
          'Không có tiêu đề';
        novel.cover = this.fixCoverUrl(
          $('meta[property="og:image"]').attr('content'),
        );
        novel.author =
          $('meta[property="og:novel:author"]').attr('content') ||
          $('h2').first().text().trim();
        novel.summary = (
          $('meta[property="og:description"]').attr('content') ||
          $('.textzoom').text().trim()
        ).replace(/\\n/g, '\n');
        novel.genres = (
          $('meta[property="og:novel:category"]').attr('content') || ''
        ).trim();
        const statusText = (
          $('meta[property="og:novel:status"]').attr('content') || ''
        ).trim();
        if (statusText === 'Hoàn thành') novel.status = NovelStatus.Completed;
        else if (statusText === 'Còn tiếp') novel.status = NovelStatus.Ongoing;
        else if (statusText === 'Tạm ngưng')
          novel.status = NovelStatus.OnHiatus;
        else novel.status = NovelStatus.Unknown;
      }
    }

    // Step 2: Fetch chapter list (plus optional comments in parallel)
    const commentLines: string[] = [];
    if (bookHost && bookId) {
      const chapParams = new URLSearchParams({
        ngmar: 'chapterlist',
        h: bookHost,
        bookid: bookId,
        sajax: 'getchapterlist',
        force: 'true',
      });
      const commentParams = new URLSearchParams({
        act: 'readcomment',
        host: bookHost,
        bookid: bookId,
        start: '0',
      });

      const [{ res: chapRes }, commentJson] = await Promise.all([
        this.fetchWithFailover(
          `/index.php?${chapParams.toString()}`,
          origin => ({
            headers: buildHeaders(origin),
          }),
        ),
        this.showRatingInSummary
          ? (this.fetchWithFailover(
              `/mobile/comment.php?${commentParams.toString()}`,
              origin => ({ headers: buildHeaders(origin) }),
            )
              .then(r => (r.res.ok ? r.res.json() : null))
              .catch(() => null) as Promise<{
              code?: number;
              list?: { name?: string; content?: string }[];
            } | null>)
          : Promise.resolve(null),
      ]);

      if (Array.isArray(commentJson?.list)) {
        for (const c of commentJson.list.slice(0, 5)) {
          const $c = parseHTML(String(c.content || ''), null, false);
          $c('br').replaceWith(' ');
          const text = decodeHtmlEntities($c.root().text())
            .replace(/\s+/g, ' ')
            .trim();
          if (!text) continue;
          const author = String(c.name || 'Ẩn danh').trim();
          commentLines.push(`• ${author}: ${text}`);
        }
      }

      const chapJson = (await chapRes.json()) as {
        code: number;
        enckey?: string; // Unknown purpose
        data: string;
        oridata?: string;
        unlocked?: null | Record<string, any>;
        unvip?: number;
        val?: number;
      };
      if (chapJson.code === 1 && chapJson.data) {
        const chapters: Plugin.ChapterItem[] = [];
        const seen: Record<string, boolean> = {};
        const rows = chapJson.data.split('-//-');
        let chapterNum = 0;
        rows.forEach(row => {
          const trimmed = row.trim();
          if (!trimmed) return;
          const cols = trimmed.split('-/-');
          if (cols.length < 3) return;
          const chapId = cols[1].trim();
          const chapName = cols[2].trim();
          if (!chapId || !chapName) return;
          const dedup = chapId + '|' + chapName;
          if (seen[dedup]) return;
          seen[dedup] = true;
          chapterNum++;
          const check_vip = cols[3];
          const isVip =
            check_vip &&
            check_vip !== 'unvip' &&
            check_vip !== 'unvip\n' &&
            !(chapJson.unlocked && chapJson.unlocked[chapId as string]);
          chapters.push({
            name: isVip ? `[VIP] ${chapName}` : chapName,
            path: `/truyen/${bookHost}/${cols[0]}/${bookId}/${chapId}/`,
            chapterNumber: chapterNum,
          });
        });
        // idk
        if (bookHost === 'uukanshu') {
          chapters.reverse();
        }
        novel.chapters = chapters;
      } else if (chapJson.code === 2) {
        throw new Error('Truyện đã bị xóa hoặc không có nội dung');
      } else {
        throw new Error(`Lỗi không xác định: ${JSON.stringify(chapJson)}`);
      }
    }

    novel.genres = `${bookHost},${novel.genres
      ?.split(',')
      .map(g => g.trim())
      .filter(g => g)
      .join(',')}`;

    const baseSummary = decodeHtmlEntities(novel.summary || '');
    if (this.showRatingInSummary) {
      const blocks: string[] = [];
      if (statParts.length) {
        blocks.push(statParts.join(' · '));
      }
      if (baseSummary) {
        blocks.push(baseSummary);
      }
      if (commentLines.length) {
        blocks.push(`--- Bình luận mới ---\n${commentLines.join('\n')}`);
      }
      novel.summary = blocks.join('\n\n');
    } else {
      novel.summary = baseSummary;
    }

    return novel;
  }

  extractCookiesFromHtml(html: string): Record<string, string> {
    const cookies: Record<string, string> = {};
    // Inline JS the page ships looks like: document.cookie = "_ac=...; path=/";
    const re = /document\.cookie\s*=\s*["']([^"';]+)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const idx = m[1].indexOf('=');
      if (idx <= 0) continue;
      const key = m[1].substring(0, idx).trim();
      const value = m[1].substring(idx + 1).trim();
      if (key && value) cookies[key] = value;
    }
    return cookies;
  }

  parseLooseJson(text: string): {
    code?: string | number;
    data?: string;
    chaptername?: string;
    bookhost?: string;
    err?: string;
    defaultname?: string | null;
    via_tl?: string;
  } | null {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      const idx = text.indexOf('{');
      if (idx < 0) return null;
      try {
        return JSON.parse(text.substring(idx));
      } catch {
        return null;
      }
    }
  }

  async parseChapter(chapterPath: string): Promise<string> {
    if (chapterPath.startsWith(CAPTCHA_PATH)) return this.captchaImageHtml();
    const autoRetryEnabled = this.autoRetry;
    const maxRetries = autoRetryEnabled ? 10 : 4;
    let attempt = 0;
    while (attempt < maxRetries) {
      try {
        const html = await this._parseChapter(chapterPath);
        this.clearCaptcha();
        return html;
      } catch (err) {
        if (
          err instanceof STVAiError ||
          (err instanceof STVChapterError && err.shouldStopRetry)
        ) {
          throw err;
        }
        attempt++;
        if (attempt >= maxRetries) {
          throw err;
        }
        console.warn(`Failed to load chapter (attempt ${attempt}):`, err);
        const waitMs =
          err instanceof STVChapterError &&
          typeof err.raw?.time === 'number' &&
          err.raw.time > 0 &&
          err.raw.time < 10000
            ? err.raw.time
            : 1000;
        await new Promise(res => setTimeout(res, waitMs));
      }
    }
    throw new Error('Không thể tải chương.');
  }

  private async _parseChapter(chapterPath: string): Promise<string> {
    // Path: /truyen/{host}/{sty}/{bookid}/{chapterId}/
    const pathParts = chapterPath.replace(/^\/|\/$/g, '').split('/');
    const bookHost = pathParts[1] || '';
    const bookId = pathParts[3] || '';
    const chapterId = pathParts[4] || '';

    // Pin a working mirror via Step 1 before issuing subsequent session requests.
    const cleanChapterPath = chapterPath.startsWith('/')
      ? chapterPath
      : `/${chapterPath}`;
    let origin = this.currentSite;
    const origins = this.getCandidateOrigins();

    for (const candidateOrigin of origins) {
      const oldJar = this.getOriginJar(candidateOrigin);
      for (const k of Object.keys(oldJar)) {
        const lower = k.toLowerCase();
        const keep =
          lower.startsWith('cf_') ||
          lower.startsWith('__cf') ||
          lower === 'cf_clearance' ||
          lower === 'transmode' ||
          lower === 'foreignlang';
        if (!keep) {
          delete oldJar[k];
        }
      }

      this.applyTranslationCookies(candidateOrigin);

      try {
        const pageRes = await fetchApi(
          `${candidateOrigin}${cleanChapterPath}`,
          {
            headers: { ...this._cookieHeader(candidateOrigin) },
          },
        );
        if (pageRes.status === 0 || pageRes.status >= 520) {
          continue;
        }
        origin = candidateOrigin;
        this.activeOrigin = origin;
        const html = await pageRes.text();
        const firstCookies = this.extractCookiesFromHtml(html);
        const jar = this.getOriginJar(origin);
        for (const k in firstCookies) {
          jar[k] = firstCookies[k];
        }
        const setCookieVal = pageRes.headers.get('set-cookie');
        if (setCookieVal) {
          this.absorbSetCookieHeader(origin, setCookieVal);
        }
        break;
      } catch {
        // try next mirror if transport fails
      }
    }

    const referer = `${origin}${cleanChapterPath}`;

    // Re-apply translation cookies in case Step 1's Set-Cookie overwrote them.
    this.applyTranslationCookies(origin);

    const apiParams = new URLSearchParams({
      bookid: bookId,
      h: bookHost,
      c: chapterId,
      ngmar: 'readc',
      sajax: 'readchapter',
      sty: '1',
      exts: '',
    });
    const apiUrl = `${origin}/index.php?${apiParams.toString()}`;

    let rotatedAc: string | null = null;
    let tokenDeleted = false;
    let data: ReturnType<typeof this.parseLooseJson> = null;
    let reqId: string | null = null;
    try {
      const acValue = this.getOriginJar(origin)._ac || '';
      const probeRes = await fetchApi(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Requested-With': 'XmlHttpRequest',
          Referer: referer,
          ...this._cookieHeader(origin),
        },
        body: acValue,
      });
      data = this.parseLooseJson(await probeRes.text());
      reqId = probeRes.headers.get('x-reqid');
      const probeSetCookie = probeRes.headers.get('set-cookie');
      if (probeSetCookie) {
        for (const m of probeSetCookie.matchAll(/(?:^|,|;)\s*_ac=([^;,]+)/gi)) {
          tokenDeleted = m[1] === 'deleted';
          rotatedAc = tokenDeleted ? null : m[1];
        }
        this.absorbSetCookieHeader(origin, probeSetCookie);
      }
    } catch {
      // probe is best-effort; carry on
    }

    if (!rotatedAc) {
      rotatedAc = this.getOriginJar(origin)._ac || null;
    }

    const realCookieHeader = { ...this._cookieHeader(origin) };
    if (rotatedAc) {
      const cookie = (realCookieHeader.Cookie ||
        realCookieHeader.cookie ||
        '') as string;
      const parts = cookie
        .split(';')
        .map(p => p.trim())
        .filter(p => p && !p.startsWith('_ac='));
      parts.push(`_ac=${rotatedAc}`);
      realCookieHeader.Cookie = parts.join('; ');
      delete realCookieHeader.cookie;
    }
    // Gọi lại khi lượt đầu chỉ đổi token. Token bị xóa hoặc gặp captcha thì gọi
    // nữa cũng bị từ chối; đã có nội dung thì dùng luôn.
    const answered =
      tokenDeleted ||
      String(data?.code) === '21' ||
      (String(data?.code) === '0' && !this.forceFetch);
    if (!answered) {
      const chapRes = await fetchApi(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: referer,
          ...realCookieHeader,
        },
        body: this.forceFetch ? 'rescan=true&k=' : '',
      });
      data = this.parseLooseJson(await chapRes.text());
      reqId = chapRes.headers.get('x-reqid');
    }
    if (!data) {
      throw new Error(
        'Bạn đang tải chương quá nhanh. Hãy thử lại sau vài giây.\nReason: null',
      );
    }
    if (String(data.code) === '0' && reqId) {
      const text = await this.fetchAiTranslation(
        origin,
        reqId,
        { Referer: referer, ...realCookieHeader },
        formatAiNames(data.defaultname),
      );
      // Model thường tự dịch tiêu đề ở dòng đầu; dùng dòng đó thay tiêu đề convert.
      const [, aiTitle] = /^(Chương\s+\d.*)\n/i.exec(text) ?? [];
      const title = aiTitle
        ? encodeHtmlEntities(aiTitle)
        : data.chaptername?.trim();
      return (
        (title ? `<h2>${title}</h2>` : '') +
        wrapWithParagraphs(aiTitle ? text.slice(aiTitle.length) : text)
      );
    }
    if (String(data.code) === '0' && data.data) {
      if (data.via_tl === 'llm') this.assertNotAiNotice(data.data, origin);
      const host = data.bookhost || bookHost;
      const rawData = this.removeSystemMessageFromChapterContent(
        preprocess(chapterPath, String(data.data), host),
      );
      const applyName = this.autoName && this.translateEnabled;
      const content = normalizeChapterHtml(host, rawData, applyName);
      const title = data.chaptername?.trim();
      return (
        (title ? `<h2>${title}</h2>` : '') +
        wrapWithParagraphs(content).replace(/http:\/\//g, 'https://')
      );
    } else {
      console.warn('Unexpected chapter API response', data);
      switch (String(data.code)) {
        case '21': {
          storage.set('captchaOrigin', origin);
          storage.set('captchaBook', [bookHost, bookId]);
          const error = new STVChapterError(21, data);
          error.message =
            'Sáng Tác Việt yêu cầu captcha. Hãy mở nguồn Sáng Tác Việt trong app và chọn mục "Cần xác thực captcha" ở đầu danh sách.';
          throw error;
        }
        default: {
          throw new STVChapterError(Number(data.code), data);
        }
      }
    }
  }

  /** STV báo "chưa đăng nhập / chưa cấu hình AI" bằng nội dung chương (code 0). */
  private assertNotAiNotice(html: string, origin: string): void {
    const notice = parseHTML(html, null, false)
      .text()
      .replace('@Bạn đang đọc bản lưu trong hệ thống', '')
      .trim();
    if (
      notice.length < 500 &&
      /dịch (bằng )?AI|\bapi\b|cấu hình|đăng nhập/i.test(notice)
    ) {
      throw new STVAiError(
        `${notice}\nHãy mở WebView (${origin}), đăng nhập, rồi vào "Ngôn ngữ/Dịch thuật" ở cuối trang đọc để chọn AI và nhập API key, model.`,
      );
    }
  }

  private async fetchAiTranslation(
    origin: string,
    reqId: string,
    headers: Record<string, string>,
    names: string,
  ): Promise<string> {
    const params = new URLSearchParams({ reqId });
    try {
      for (let attempt = 1; ; attempt++) {
        const res = await fetchApi(
          `${origin}/io/aitranslate2/passContext?${params.toString()}`,
          {
            method: 'POST',
            headers: {
              ...headers,
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'text/event-stream',
            },
            body: `names=${encodeURIComponent(names)}`,
          },
        );
        // Như trang web: 502 thì nối lại cùng reqId, không tạo lượt dịch mới.
        if (res.status === 502 && attempt < 3) {
          await new Promise(resolve => setTimeout(resolve, 1000));
          continue;
        }
        const body = await res.text();
        if (!res.ok) {
          throw new STVAiError(
            `Dịch AI thất bại (HTTP ${res.status}): ${body.trim().slice(0, 300)}`,
          );
        }
        return parseAiStream(body);
      }
    } catch (err) {
      if (err instanceof STVAiError) throw err;
      throw new STVAiError(
        `Mất kết nối khi đang dịch AI, hãy thử model nhanh hơn: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private removeSystemMessageFromChapterContent(ori: string): string {
    if (!this.removeSystemMessage) return ori;
    return ori
      .replace('@Bạn đang đọc bản lưu trong hệ thống', '')
      .replace(
        'Bạn đang xem văn bản gốc chưa dịch, có thể kéo xuống cuối trang để chọn bản dịch.',
        '',
      )
      .replace(
        'Vì vấn đề nội dung, nguồn này không hỗ trợ xem văn bản gốc.',
        '',
      );
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const captcha = /^capt?cha(?:\s+(\S+))?$/i.exec(searchTerm.trim());
    if (captcha) {
      if (pageNo > 1) return [];
      if (!captcha[1]) return [this.captchaItem('Mở để xem ảnh captcha')];
      if (!(await this.submitCaptcha(captcha[1]))) {
        return [this.captchaItem('Mã chưa đúng, mở để xem ảnh mới')];
      }
      const book = storage.get('captchaBook') as [string, string] | undefined;
      this.clearCaptcha();
      return [
        book
          ? await this.lookupNovel(...book)
          : this.captchaItem('Xác thực xong, hãy mở lại chương'),
      ];
    }

    const resolvedQuery = resolveSavedSearchCommand(searchTerm, pageNo);
    if (!resolvedQuery) return [];
    const trimmed = resolvedQuery;
    if (pageNo === 1 && looksLikeExternalUrl(trimmed)) {
      const detected = detectHostFromUrl(trimmed);
      if (detected) {
        let bookid = detected.bookid;
        if (ABT_HOSTS.has(detected.host)) {
          try {
            const abtParams = new URLSearchParams({
              sajax: 'tryaddabtrecord',
              host: detected.host,
              abtbookid: bookid,
            });
            const txt = (
              await this.fetchTextWithFailover(
                `/index.php?${abtParams.toString()}`,
              )
            ).trim();
            const num = /^[0-9]+/.exec(txt);
            if (!num) return [];
            bookid = num[0];
          } catch {
            return [];
          }
        }
        return [await this.lookupNovel(detected.host, bookid)];
      }
    }
    const params = new URLSearchParams({
      find: resolvedQuery,
      findinname: resolvedQuery,
      minc: '0',
      sort: '',
      tag: '',
      p: String(pageNo),
    });
    const html = await this.fetchTextWithFailover(
      `/io/searchtp/searchBooks?${params.toString()}`,
    );
    return this.parseNovelsFromHTML(html);
  }

  resolveUrl(path: string, isNovel?: boolean): string {
    if (/^https?:\/\//i.test(path)) return path;
    return `${this.currentSite}${path.startsWith('/') ? path : `/${path}`}`;
  }
}

export default new SangTacVietPlugin();
