import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['plugins/vietnamese/SangTacViet/index.ts'],
  bundle: true,
  format: 'cjs',
  packages: 'external',
  external: ['@libs/*'],
  write: false,
});
const nodeRequire = createRequire(import.meta.url);

const PATH = '/truyen/fanqie/1/2/3/';
const DELETED = '_ac=deleted; expires=Thu, 01 Jan 1970 00:00:01 GMT; Max-Age=0';
const busy = { code: 7, time: 1 };
const chapter = { code: '0', data: 'Nội dung', chaptername: 'Chương 1' };

/** `replies` are the readchapter answers in order: [json, set-cookie]. */
function load(replies, settings = {}) {
  const posts = [];
  const pages = [];
  const fetchApi = async (url, init = {}) => {
    const { origin, pathname } = new URL(url);
    if (pathname !== '/index.php') {
      pages.push(origin);
      return new Response('<script>document.cookie="_ac=page"</script>');
    }
    posts.push({ origin, cookie: init.headers.Cookie });
    const [json, cookie] = replies.shift();
    const response = new Response(JSON.stringify(json));
    const get = name => (name === 'set-cookie' ? cookie ?? null : null);
    return Object.defineProperty(response, 'headers', { value: { get } });
  };
  const stubs = {
    '@libs/fetch': { fetchApi },
    '@libs/storage': { storage: { get: key => settings[key] } },
    '@libs/novelStatus': { NovelStatus: {} },
    '@libs/filterInputs': { FilterTypes: {} },
  };
  const mod = { exports: {} };
  Function(
    'require',
    'module',
    'exports',
    outputFiles[0].text,
  )(name => stubs[name] ?? nodeRequire(name), mod, mod.exports);
  return { plugin: mod.exports.default, posts, pages, replies, settings };
}

const warn = console.warn;
console.warn = () => undefined;

// Token mới từ lượt đầu được dùng cho lượt hai.
let run = load([[busy, '_ac=fresh; path=/'], [chapter]]);
assert.match(await run.plugin.parseChapter(PATH), /Nội dung/);
assert.match(run.posts[1].cookie, /_ac=fresh/);

// Token bị xóa: không gửi "_ac=deleted", tải lại trang để lấy token mới.
run = load([[busy, DELETED], [busy, '_ac=fresh; path=/'], [chapter]]);
assert.match(await run.plugin.parseChapter(PATH), /Nội dung/);
assert.equal(run.pages.length, 2);
assert.ok(run.posts.every(post => !post.cookie.includes('deleted')));

// Lượt đầu đã có nội dung thì không gọi lại.
run = load([[chapter]]);
assert.match(await run.plugin.parseChapter(PATH), /Nội dung/);

// Captcha: dừng ngay, chỉ rõ trang chương cần mở.
run = load([[{ code: 21 }]]);
await assert.rejects(run.plugin.parseChapter(PATH), error =>
  error.message.includes(`https://sangtacviet.app${PATH}`),
);
assert.equal(run.posts.length, 1);

// Đổi tên miền có hiệu lực ngay, không dùng tiếp tên miền cũ.
run = load([[chapter], [chapter]]);
await run.plugin.parseChapter(PATH);
run.settings.selectedDomain = 'sangtacviet.pro';
await run.plugin.parseChapter(PATH);
assert.equal(run.posts[1].origin, 'https://sangtacviet.pro');
assert.equal(run.plugin.resolveUrl(PATH), `https://sangtacviet.pro${PATH}`);

console.warn = warn;
console.log('SangTacViet chapter request checks passed.');
