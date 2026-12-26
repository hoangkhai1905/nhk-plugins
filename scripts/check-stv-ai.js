import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['plugins/vietnamese/SangTacViet/aiTranslate.ts'],
  bundle: true,
  format: 'esm',
  write: false,
});
const { formatAiNames, parseAiStream, STVAiError } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
);

const sse = (...events) =>
  events
    .map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`)
    .join('');
const delta = (content, finish_reason = null) => ({
  choices: [{ delta: { content }, finish_reason }],
});
const fails = (stream, pattern) =>
  assert.throws(
    () => parseAiStream(stream),
    err => err instanceof STVAiError && pattern.test(err.message),
  );

assert.equal(
  parseAiStream(
    sse(
      { sentences: ['第1章'], structured: true },
      { choices: [] },
      delta('<think>để xem'),
      delta('...</think>**Chương 1**\n'),
      delta('Lăng Tiêu '),
      delta('phái!'),
      delta('', 'stop'),
      '[DONE]',
    ),
  ),
  'Chương 1\nLăng Tiêu phái!',
);
assert.equal(parseAiStream(sse(delta('Xong'), '[DONE]')), 'Xong');
assert.equal(
  parseAiStream(sse(delta('Xong', 'stop')).replace(/\n/g, '\r\n')),
  'Xong',
);

fails(sse(delta('Nửa chương'), { error: { message: 'quota' } }), /quota/);
fails(sse(delta('Nửa'), { choices: [{ finish_reason: 'SAFETY' }] }), /SAFETY/);
fails(sse(delta('Nửa', 'length')), /length/);
fails(sse(delta('Nửa chương')), /ngắt giữa chừng/);
fails(sse(delta('<think>mãi'), '[DONE]'), /không trả về/);
fails(sse('hỏng'), /không hợp lệ/);
fails('{"err":"hết hạn"}', /hết hạn/);
fails('', /phản hồi rỗng/);

assert.equal(
  formatAiNames('\n$计言=Kế Ngôn\nbỏ qua\n$吕|少卿=Lữ Thiếu Khanh'),
  '计言=Kế Ngôn\n吕少卿=Lữ Thiếu Khanh',
);

console.log('SangTacViet AI stream checks passed.');
