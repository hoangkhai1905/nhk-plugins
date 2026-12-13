import { load as parseHTML } from 'cheerio';

import { normalizeZipPath, parseZipEntries, readZipEntryBytes } from './epub';

const utf8Decoder = new TextDecoder('utf-8');

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getParagraphHeadingLevel(pStyle: string): string | null {
  const lower = pStyle.toLowerCase();
  if (!lower) return null;
  if (lower === 'title' || /heading\s*1\b|^1$/.test(lower)) return 'h1';
  if (lower === 'subtitle' || /heading\s*2\b|^2$/.test(lower)) return 'h2';
  if (/heading\s*3\b|^3$/.test(lower)) return 'h3';
  if (/heading\s*4\b|^4$/.test(lower)) return 'h4';
  return null;
}

export function extractDocxAsHtml(zipBytes: Uint8Array): string {
  const entries = parseZipEntries(zipBytes);
  let docEntry = entries.get('word/document.xml');
  if (!docEntry) {
    for (const [k, v] of entries.entries()) {
      if (normalizeZipPath(k).toLowerCase() === 'word/document.xml') {
        docEntry = v;
        break;
      }
    }
  }
  if (!docEntry) {
    throw new Error('Không tìm thấy word/document.xml trong tệp DOCX.');
  }

  const xml = utf8Decoder.decode(readZipEntryBytes(zipBytes, docEntry));
  const $ = parseHTML(xml, { xmlMode: true });
  const parts: string[] = [];

  $('w\\:p, p').each((_, pEl) => {
    const $p = $(pEl);
    const pStyle =
      $p.find('w\\:pPr w\\:pStyle, pPr pStyle').first().attr('w:val') ||
      $p.find('w\\:pPr w\\:pStyle, pPr pStyle').first().attr('val') ||
      '';
    const tag = getParagraphHeadingLevel(pStyle) || 'p';

    const runs: string[] = [];
    $p.find('w\\:r, r').each((__, rEl) => {
      const $r = $(rEl);
      let text = '';
      $r.contents().each((___, child) => {
        const name = (child as { name?: string }).name || '';
        if (name === 'w:t' || name === 't') {
          text += escapeHtml($(child).text());
        } else if (name === 'w:br' || name === 'br') {
          text += '<br/>';
        } else if (name === 'w:tab' || name === 'tab') {
          text += '  ';
        }
      });
      if (!text) return;

      const isBold = $r.find('w\\:rPr w\\:b, rPr b').length > 0;
      const isItalic = $r.find('w\\:rPr w\\:i, rPr i').length > 0;
      if (isBold && tag === 'p') text = `<b>${text}</b>`;
      if (isItalic && tag === 'p') text = `<i>${text}</i>`;
      runs.push(text);
    });

    const joined = runs.join('').trim();
    if (!joined) return;
    parts.push(`<${tag}>${joined}</${tag}>`);
  });

  if (parts.length === 0) {
    const fallbackText = $.root().text().replace(/\s+/g, ' ').trim();
    return fallbackText ? `<p>${escapeHtml(fallbackText)}</p>` : '<p>(DOCX trống)</p>';
  }
  return parts.join('\n');
}
