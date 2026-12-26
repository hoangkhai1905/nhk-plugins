/** Lỗi dịch AI. Không được tự thử lại: mỗi lần dịch đều tốn tiền API của người dùng. */
export class STVAiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'STVAiError';
  }
}

const truncate = (text: string) => text.trim().slice(0, 300);

type AiStreamChunk = {
  error?: unknown;
  choices?: {
    delta?: { content?: string | null };
    finish_reason?: string | null;
  }[];
};

/**
 * Đọc toàn bộ event-stream của /io/aitranslate2/passContext thành văn bản.
 * Ném STVAiError nếu bản dịch lỗi hoặc bị cắt, để không lưu chương thiếu.
 */
export function parseAiStream(stream: string): string {
  let text = '';
  let finished = false;

  for (const event of stream.split(/\r\n\r\n|\n\n|\r\r/)) {
    const payload = event
      .split(/\r\n|\n|\r/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trim())
      .join('\n');
    if (!payload) continue;
    if (payload === '[DONE]') {
      finished = true;
      break;
    }

    let chunk: AiStreamChunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      throw new STVAiError(
        `Sáng Tác Việt trả về dữ liệu dịch AI không hợp lệ: ${truncate(payload)}`,
      );
    }
    if (chunk.error) {
      throw new STVAiError(
        `Dịch AI thất bại, hãy kiểm tra API key và model: ${truncate(JSON.stringify(chunk.error))}`,
      );
    }

    const choice = chunk.choices?.[0];
    if (!choice) continue;
    text += choice.delta?.content ?? '';

    const reason = choice.finish_reason;
    if (!reason) continue;
    if (
      !choice.delta ||
      /length|max_tokens|content_filter|safety/i.test(reason)
    ) {
      throw new STVAiError(
        `Mô hình AI dừng giữa chừng (${reason}). Hãy thử model khác.`,
      );
    }
    finished = true;
  }

  // Bỏ phần suy nghĩ của model, thẻ <names> và dấu * của markdown.
  text = text
    .replace(/<(think|thought)>[\s\S]*?(<\/\1>|$)/g, '')
    .replace(/<\/?names>/g, '')
    .replace(/(\*+)([^*\n]+)\1/g, '$2')
    .trim();

  if (!finished) {
    throw new STVAiError(
      text
        ? 'Bản dịch AI bị ngắt giữa chừng.'
        : `Không nhận được bản dịch AI: ${truncate(stream) || 'phản hồi rỗng'}`,
    );
  }
  if (!text) throw new STVAiError('Mô hình AI không trả về nội dung nào.');
  return text;
}

/** "$计言=Kế Ngôn" → "计言=Kế Ngôn", tối đa 1000 dòng như trang web. */
export function formatAiNames(defaultName?: string | null): string {
  return (defaultName ?? '')
    .split('\n')
    .filter(line => line.startsWith('$'))
    .slice(0, 1000)
    .map(line => line.replace(/[$|]/g, '').trim())
    .join('\n');
}
