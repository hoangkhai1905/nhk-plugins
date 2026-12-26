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
  const captcha = [];
  const fetchApi = async (url, init = {}) => {
    const { origin, pathname, searchParams } = new URL(url);
    if (pathname === '/generate_captcha.php') {
      captcha.push({ origin });
      return new Response(new Uint8Array([137, 80, 78, 71]));
    }
    if (pathname === '/io/aitranslate2/passContext') {
      captcha.push(new URLSearchParams(init.body).get('names'));
      return new Response(
        'data: {"choices":[{"delta":{"content":"Chương 1: Mở đầu\\nBản dịch AI"}}]}\n\ndata: [DONE]\n\n',
      );
    }
    if (searchParams.get('ngmar') === 'verifyca') {
      const token = new URLSearchParams(init.body).get('token');
      captcha.push({ origin, token });
      return new Response(token === 'aB1&2' ? 'success' : 'Sai mã.');
    }
    if (pathname === '/mobile/bookinfo.php') {
      const book = { tname: `Truyện ${searchParams.get('hid')}` };
      return new Response(JSON.stringify({ code: 100, book }));
    }
    if (pathname === '/io/searchtp/searchBooks') {
      return new Response(
        '<a class="booksearch" href="/b/"><p class="searchbooktitle">B</p></a>',
      );
    }
    if (pathname !== '/index.php') {
      pages.push(origin);
      return new Response('<script>document.cookie="_ac=page"</script>');
    }
    posts.push({ origin, cookie: init.headers.Cookie });
    const [json, cookie, reqId] = replies.shift();
    const response = new Response(JSON.stringify(json));
    const get = name =>
      ({ 'set-cookie': cookie, 'x-reqid': reqId })[name] ?? null;
    return Object.defineProperty(response, 'headers', { value: { get } });
  };
  const stubs = {
    '@libs/fetch': { fetchApi },
    '@libs/storage': {
      storage: {
        get: key => settings[key],
        set: (key, value) => (settings[key] = value),
        delete: key => delete settings[key],
      },
    },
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
  return { plugin: mod.exports.default, posts, pages, captcha, settings };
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

const browse = async () =>
  (await run.plugin.popularNovels(1, {})).map(novel => novel.name);

// Captcha: dừng ngay, ghim mục xác thực lên đầu danh sách của nguồn.
run = load([[{ code: 21 }]], { selectedDomain: 'sangtacviet.pro' });
await assert.rejects(run.plugin.parseChapter(PATH), /Cần xác thực/);
assert.equal(run.posts.length, 1);
assert.deepEqual(await browse(), ['⚠️ Cần xác thực captcha', 'B']);

// Xem ảnh và gửi mã trên đúng tên miền đã đòi captcha, kể cả khi app nạp lại
// plugin và người dùng đã đổi tên miền.
run = load([], { ...run.settings, selectedDomain: 'sangtacviet.app' });
const [page] = await run.plugin.popularNovels(1, {});
assert.equal((await run.plugin.popularNovels(2, {})).length, 1);
assert.equal((await run.plugin.searchNovels('Capcha', 1)).length, 1);
const { chapters } = await run.plugin.parseNovel(page.path);
assert.match(
  await run.plugin.parseChapter(chapters[0].path),
  /<img src="data:image\/png;base64,iVBORw==">/,
);
const [retry] = await run.plugin.searchNovels('captcha sai', 1);
assert.match(retry.name, /chưa đúng/);
assert.match(retry.path, /^\/captcha\//);
// Đúng mã: trả về truyện đang đọc và bỏ mục ghim.
const [novel] = await run.plugin.searchNovels('captcha aB1&2', 1);
assert.equal(novel.name, 'Truyện 2');
assert.equal(novel.path, '/truyen/fanqie/1/2/');
assert.deepEqual(await browse(), ['B']);
assert.equal((await run.plugin.searchNovels('captcha aB1&2', 2)).length, 0);
assert.deepEqual(run.captcha, [
  { origin: 'https://sangtacviet.pro' },
  { origin: 'https://sangtacviet.pro', token: 'sai' },
  { origin: 'https://sangtacviet.pro', token: 'aB1&2' },
]);

// Đọc được chương thì bỏ mục ghim dù chưa nhập mã.
run = load([[{ code: 21 }], [chapter]]);
await assert.rejects(run.plugin.parseChapter(PATH));
await run.plugin.parseChapter(PATH);
assert.deepEqual(await browse(), ['B']);

// Đổi tên miền có hiệu lực ngay, không dùng tiếp tên miền cũ.
run = load([[chapter], [chapter]]);
await run.plugin.parseChapter(PATH);
run.settings.selectedDomain = 'sangtacviet.pro';
await run.plugin.parseChapter(PATH);
assert.equal(run.posts[1].origin, 'https://sangtacviet.pro');
assert.equal(run.plugin.resolveUrl(PATH), `https://sangtacviet.pro${PATH}`);

// Dịch AI: truyện không có tên riêng (defaultname null) vẫn đọc được.
// Model tự dịch tiêu đề thì không lặp lại tiêu đề convert.
run = load([
  [
    { code: '0', data: '', defaultname: null, chaptername: 'Thứ 1 chương' },
    null,
    'r1',
  ],
]);
assert.equal(
  await run.plugin.parseChapter(PATH),
  '<h2>Chương 1: Mở đầu</h2><p>Bản dịch AI</p>',
);
assert.deepEqual(run.captcha, ['']);

console.warn = warn;
console.log('SangTacViet chapter request checks passed.');
