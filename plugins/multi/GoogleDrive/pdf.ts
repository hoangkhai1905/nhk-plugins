// Pure TypeScript PDF text extractor (zero Node/DOM dependencies).
// Supports FlateDecode streams, PDF 1.5+ /ObjStm object streams,
// ToUnicode CMaps (beginbfchar / beginbfrange), UTF-16BE strings, WinAnsiEncoding,
// BT/ET Tj/TJ/Td/TD/Tm/T* text operators, and multi-page chapter grouping.

import { inflateZlib } from './inflate';

export type PdfChapter = {
  title: string;
  startPage: number;
  endPage: number;
  text: string;
};

export type ParsedPdf = {
  totalPages: number;
  chapters: PdfChapter[];
};

type PdfObject = {
  dict: string;
  streamRaw?: Uint8Array;
};

const WIN_ANSI_HIGH: Record<number, string> = {
  0x80: '\u20AC', 0x82: '\u201A', 0x83: '\u0192', 0x84: '\u201E',
  0x85: '\u2026', 0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02C6',
  0x89: '\u2030', 0x8A: '\u0160', 0x8B: '\u2039', 0x8C: '\u0152',
  0x8E: '\u017D', 0x91: '\u2018', 0x92: '\u2019', 0x93: '\u201C',
  0x94: '\u201D', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
  0x98: '\u02DC', 0x99: '\u2122', 0x9A: '\u0161', 0x9B: '\u203A',
  0x9C: '\u0153', 0x9E: '\u017E', 0x9F: '\u0178',
};

const BYTE_TO_LATIN1: string[] = (() => {
  const table: string[] = [];
  for (let i = 0; i < 256; i++) {
    table.push(String.fromCharCode(i));
  }
  return table;
})();

function bytesToLatin1(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 16384;
  for (let i = 0; i < bytes.length; i += step) {
    const end = Math.min(i + step, bytes.length);
    const chars = new Array<string>(end - i);
    for (let j = i; j < end; j++) {
      chars[j - i] = BYTE_TO_LATIN1[bytes[j]];
    }
    chunks.push(chars.join(''));
  }
  return chunks.join('');
}

function decodeHexBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '');
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const out = new Uint8Array(padded.length / 2);
  for (let i = 0; i < padded.length; i += 2) {
    out[i / 2] = Number.parseInt(padded.slice(i, i + 2), 16) || 0;
  }
  return out;
}

function decodeUtf16BE(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const code = (bytes[i] << 8) | bytes[i + 1];
    out += String.fromCharCode(code);
  }
  return out;
}

function decodeWinAnsi(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeUtf16BE(bytes.subarray(2));
  }
  let out = '';
  for (const b of bytes) {
    if (b >= 0x80 && b <= 0x9f && WIN_ANSI_HIGH[b]) {
      out += WIN_ANSI_HIGH[b];
    } else {
      out += String.fromCharCode(b);
    }
  }
  return out;
}

function unescapePdfLiteral(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b !== 0x5c /* \ */) {
      out.push(b);
      continue;
    }
    if (i + 1 >= bytes.length) break;
    const next = bytes[++i];
    if (next === 0x6e /* n */) out.push(0x0a);
    else if (next === 0x72 /* r */) out.push(0x0d);
    else if (next === 0x74 /* t */) out.push(0x09);
    else if (next === 0x62 /* b */) out.push(0x08);
    else if (next === 0x66 /* f */) out.push(0x0c);
    else if (next === 0x0a) continue;
    else if (next === 0x0d) {
      if (i + 1 < bytes.length && bytes[i + 1] === 0x0a) i++;
    } else if (next >= 0x30 && next <= 0x37) {
      let oct = String.fromCharCode(next);
      for (let k = 0; k < 2 && i + 1 < bytes.length; k++) {
        const c = bytes[i + 1];
        if (c >= 0x30 && c <= 0x37) {
          oct += String.fromCharCode(c);
          i++;
        } else break;
      }
      out.push(Number.parseInt(oct, 8) & 0xff);
    } else {
      out.push(next);
    }
  }
  return Uint8Array.from(out);
}

function indexOfAscii(
  haystack: Uint8Array,
  needle: string,
  fromIndex: number,
  maxIndex = haystack.length,
): number {
  const nLen = needle.length;
  const limit = Math.min(maxIndex, haystack.length) - nLen;
  const first = needle.charCodeAt(0);
  for (let i = fromIndex; i <= limit; i++) {
    if (haystack[i] !== first) continue;
    let match = true;
    for (let j = 1; j < nLen; j++) {
      if (haystack[i + j] !== needle.charCodeAt(j)) {
        match = false;
        break;
      }
    }
    if (match) return i;
  }
  return -1;
}

function parsePdfObjects(pdfBytes: Uint8Array): Map<number, PdfObject> {
  const objects = new Map<number, PdfObject>();
  const latin1 = bytesToLatin1(pdfBytes);

  const objRe = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj(?:\s|(?=<|\[|\/|\(|%))/g;
  let m: RegExpExecArray | null;

  while ((m = objRe.exec(latin1)) !== null) {
    const objId = Number(m[1]);
    const bodyStart = m.index + m[0].length;
    const endObjPos = latin1.indexOf('endobj', bodyStart);
    if (endObjPos < 0) continue;

    // Look for "stream" before "endobj" while respecting nested << >>
    const headerSlice = latin1.slice(bodyStart, Math.min(endObjPos, bodyStart + 4096));
    const streamRel = headerSlice.search(/\bstream(?:\r\n|\n|\r)/);

    if (streamRel >= 0) {
      const dict = headerSlice.slice(0, streamRel);
      let dataStart = bodyStart + streamRel + 'stream'.length;
      if (pdfBytes[dataStart] === 0x0d && pdfBytes[dataStart + 1] === 0x0a) {
        dataStart += 2;
      } else if (
        pdfBytes[dataStart] === 0x0a ||
        pdfBytes[dataStart] === 0x0d
      ) {
        dataStart += 1;
      }

      // Check explicit /Length if numeric, else scan bytes for endstream
      let endStreamPos = -1;
      let usedDeclaredLength = false;
      const lenMatch = dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/);
      if (lenMatch) {
        const declared = Number(lenMatch[1]);
        if (
          declared >= 0 &&
          dataStart + declared <= pdfBytes.length &&
          indexOfAscii(pdfBytes, 'endstream', dataStart + declared, dataStart + declared + 16) >= 0
        ) {
          endStreamPos = dataStart + declared;
          usedDeclaredLength = true;
        }
      }
      if (endStreamPos < 0) {
        endStreamPos = indexOfAscii(pdfBytes, 'endstream', dataStart);
      }
      if (endStreamPos >= dataStart) {
        let trimmedEnd = endStreamPos;
        if (!usedDeclaredLength) {
          if (trimmedEnd > dataStart && pdfBytes[trimmedEnd - 1] === 0x0a) trimmedEnd--;
          if (trimmedEnd > dataStart && pdfBytes[trimmedEnd - 1] === 0x0d) trimmedEnd--;
        }
        objects.set(objId, {
          dict,
          streamRaw: pdfBytes.subarray(dataStart, trimmedEnd),
        });
        const realEndObj = latin1.indexOf('endobj', endStreamPos);
        if (realEndObj > 0) {
          objRe.lastIndex = realEndObj + 6;
        }
        continue;
      }
    }

    objects.set(objId, { dict: latin1.slice(bodyStart, endObjPos) });
    objRe.lastIndex = endObjPos + 6;
  }

  // Expand PDF 1.5+ compressed Object Streams (/Type /ObjStm)
  for (const [, obj] of [...objects.entries()]) {
    if (!/\/Type\s*\/ObjStm\b/.test(obj.dict) || !obj.streamRaw) continue;
    const raw = decompressStream(obj);
    if (!raw) continue;
    const nMatch = obj.dict.match(/\/N\s+(\d+)/);
    const firstMatch = obj.dict.match(/\/First\s+(\d+)/);
    if (!nMatch || !firstMatch) continue;
    const n = Number(nMatch[1]);
    const first = Number(firstMatch[1]);
    const header = bytesToLatin1(raw.subarray(0, first)).trim().split(/\s+/);
    const bodyText = bytesToLatin1(raw.subarray(first));

    const pairs: { id: number; offset: number }[] = [];
    for (let i = 0; i + 1 < header.length && pairs.length < n; i += 2) {
      pairs.push({ id: Number(header[i]), offset: Number(header[i + 1]) });
    }
    for (let i = 0; i < pairs.length; i++) {
      const start = pairs[i].offset;
      const end =
        i + 1 < pairs.length ? pairs[i + 1].offset : bodyText.length;
      if (!objects.has(pairs[i].id)) {
        objects.set(pairs[i].id, { dict: bodyText.slice(start, end) });
      }
    }
  }

  return objects;
}

function decompressStream(obj: PdfObject): Uint8Array | null {
  if (!obj.streamRaw) return null;
  if (/\/FlateDecode\b/.test(obj.dict)) {
    try {
      return inflateZlib(obj.streamRaw);
    } catch {
      return null;
    }
  }
  if (!/\/Filter\b/.test(obj.dict)) {
    return obj.streamRaw;
  }
  return null;
}

type FontDecoder = {
  unicodeMap: Map<number, string>;
  codeLenBytes: number;
};

function parseToUnicodeCmap(cmapText: string): FontDecoder {
  const unicodeMap = new Map<number, string>();
  let codeLenBytes = 2;

  const csMatch = cmapText.match(
    /begincodespacerange\s+<([0-9a-fA-F]+)>\s+<([0-9a-fA-F]+)>/,
  );
  if (csMatch) {
    codeLenBytes = Math.max(1, Math.round(csMatch[1].length / 2));
  }

  const bfCharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m: RegExpExecArray | null;
  while ((m = bfCharRe.exec(cmapText)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let p: RegExpExecArray | null;
    while ((p = pairRe.exec(m[1])) !== null) {
      const src = Number.parseInt(p[1], 16);
      const dst = decodeUtf16BE(decodeHexBytes(p[2]));
      if (p[1].length <= 2) codeLenBytes = 1;
      unicodeMap.set(src, dst);
    }
  }

  const bfRangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfRangeRe.exec(cmapText)) !== null) {
    const block = m[1];
    // Form 1: <start> <end> <dstStart>
    const directRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let r: RegExpExecArray | null;
    while ((r = directRe.exec(block)) !== null) {
      const start = Number.parseInt(r[1], 16);
      const end = Number.parseInt(r[2], 16);
      if (r[1].length <= 2) codeLenBytes = 1;
      const dstBytes = decodeHexBytes(r[3]);
      const lastCode =
        dstBytes.length >= 2
          ? (dstBytes[dstBytes.length - 2] << 8) | dstBytes[dstBytes.length - 1]
          : dstBytes[0] || 0;
      const prefix =
        dstBytes.length > 2 ? decodeUtf16BE(dstBytes.subarray(0, -2)) : '';
      const count = Math.min(end - start, 4096);
      for (let c = 0; c <= count; c++) {
        unicodeMap.set(start + c, prefix + String.fromCharCode(lastCode + c));
      }
    }

    // Form 2: <start> <end> [<d1> <d2> ...]
    const arrayRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([^\]]+)\]/g;
    while ((r = arrayRe.exec(block)) !== null) {
      const start = Number.parseInt(r[1], 16);
      const dsts = [...r[3].matchAll(/<([0-9a-fA-F]+)>/g)];
      for (let c = 0; c < dsts.length; c++) {
        unicodeMap.set(start + c, decodeUtf16BE(decodeHexBytes(dsts[c][1])));
      }
    }
  }

  return { unicodeMap, codeLenBytes };
}

function buildFontTable(
  pageDict: string,
  objects: Map<number, PdfObject>,
  cmapCache: Map<number, FontDecoder>,
  inheritedResources?: string,
): Map<string, FontDecoder> {
  const table = new Map<string, FontDecoder>();

  const inspectResources = (resText: string) => {
    const fontInline = resText.match(/\/Font\s*<<([\s\S]*?)>>/);
    const fontRef = resText.match(/\/Font\s+(\d+)\s+\d+\s+R/);
    const fontBody = fontInline
      ? fontInline[1]
      : fontRef
        ? objects.get(Number(fontRef[1]))?.dict || ''
        : '';

    const refRe = /\/([A-Za-z0-9_+-]+)\s+(\d+)\s+\d+\s+R/g;
    let m: RegExpExecArray | null;
    while ((m = refRe.exec(fontBody)) !== null) {
      const fontName = m[1];
      const fontObjId = Number(m[2]);
      const fontObj = objects.get(fontObjId);
      if (!fontObj) continue;

      const toUniMatch = fontObj.dict.match(/\/ToUnicode\s+(\d+)\s+\d+\s+R/);
      if (toUniMatch) {
        const cmapObjId = Number(toUniMatch[1]);
        let decoder = cmapCache.get(cmapObjId);
        if (!decoder) {
          const cmapObj = objects.get(cmapObjId);
          const cmapRaw = cmapObj ? decompressStream(cmapObj) : null;
          if (cmapRaw) {
            decoder = parseToUnicodeCmap(bytesToLatin1(cmapRaw));
            cmapCache.set(cmapObjId, decoder);
          }
        }
        if (decoder && decoder.unicodeMap.size > 0) {
          table.set(fontName, decoder);
        }
      }
    }
  };

  if (inheritedResources) inspectResources(inheritedResources);

  const directResRef = pageDict.match(/\/Resources\s+(\d+)\s+\d+\s+R/);
  if (directResRef) {
    const resObj = objects.get(Number(directResRef[1]));
    if (resObj) inspectResources(resObj.dict);
  }
  const resStart = pageDict.indexOf('/Resources');
  if (resStart >= 0) {
    inspectResources(pageDict.slice(resStart));
  }

  return table;
}

function decodePdfString(
  rawBytes: Uint8Array,
  isHex: boolean,
  decoder?: FontDecoder,
): string {
  if (!decoder || decoder.unicodeMap.size === 0) {
    return decodeWinAnsi(rawBytes);
  }

  const step = isHex ? decoder.codeLenBytes : 1;
  let out = '';
  for (let i = 0; i < rawBytes.length; i += step) {
    let code = 0;
    if (step === 2 && i + 1 < rawBytes.length) {
      code = (rawBytes[i] << 8) | rawBytes[i + 1];
    } else {
      code = rawBytes[i];
    }
    const mapped = decoder.unicodeMap.get(code);
    if (mapped !== undefined) {
      out += mapped;
    } else if (step === 1 && decoder.codeLenBytes === 2 && i + 1 < rawBytes.length) {
      const code2 = (rawBytes[i] << 8) | rawBytes[i + 1];
      const mapped2 = decoder.unicodeMap.get(code2);
      if (mapped2 !== undefined) {
        out += mapped2;
        i++;
        continue;
      }
      out += decodeWinAnsi(rawBytes.subarray(i, i + 1));
    } else {
      out += code >= 32 && code < 127 ? String.fromCharCode(code) : '';
    }
  }
  return out;
}

function extractTextFromContentStream(
  bytes: Uint8Array,
  fonts: Map<string, FontDecoder>,
): string {
  const lines: string[] = [];
  let currentLine = '';
  let currentFont: FontDecoder | undefined;
  let currentFontSize = 12;
  let lastChunkChars = 0;
  let inTextBlock = false;
  let lastY: number | null = null;
  const numStack: number[] = [];

  const flushLine = (addParagraphGap = false) => {
    const trimmed = currentLine.replace(/[ \t]+/g, ' ').trim();
    if (trimmed) lines.push(trimmed);
    if (addParagraphGap && lines.length > 0 && lines[lines.length - 1] !== '') {
      lines.push('');
    }
    currentLine = '';
    lastChunkChars = 0;
  };

  let i = 0;
  const n = bytes.length;
  const isWhitespace = (b: number) =>
    b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09 || b === 0x0c || b === 0x00;
  const isDelimiter = (b: number) =>
    b === 0x28 ||
    b === 0x29 ||
    b === 0x3c ||
    b === 0x3e ||
    b === 0x5b ||
    b === 0x5d ||
    b === 0x2f ||
    b === 0x25;

  const readLiteralBytes = (): Uint8Array => {
    i++; // skip '('
    const start = i;
    let depth = 1;
    while (i < n && depth > 0) {
      const b = bytes[i];
      if (b === 0x5c) {
        i += 2;
        continue;
      }
      if (b === 0x28) depth++;
      else if (b === 0x29) {
        depth--;
        if (depth === 0) break;
      }
      i++;
    }
    const raw = unescapePdfLiteral(bytes.subarray(start, i));
    if (i < n && bytes[i] === 0x29) i++;
    return raw;
  };

  const readHexBytesToken = (): Uint8Array => {
    i++; // skip '<'
    const start = i;
    while (i < n && bytes[i] !== 0x3e) i++;
    const hexStr = bytesToLatin1(bytes.subarray(start, i));
    if (i < n && bytes[i] === 0x3e) i++;
    return decodeHexBytes(hexStr);
  };

  let pendingStrings: { bytes: Uint8Array; isHex: boolean }[] = [];

  while (i < n) {
    const b = bytes[i];
    if (isWhitespace(b)) {
      i++;
      continue;
    }
    if (b === 0x25 /* % comment */) {
      while (i < n && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++;
      continue;
    }
    if (b === 0x28 /* '(' */) {
      pendingStrings.push({ bytes: readLiteralBytes(), isHex: false });
      continue;
    }
    if (b === 0x3c /* '<' */) {
      if (i + 1 < n && bytes[i + 1] === 0x3c) {
        i += 2;
        continue;
      }
      pendingStrings.push({ bytes: readHexBytesToken(), isHex: true });
      continue;
    }
    if (b === 0x3e || b === 0x29 || b === 0x5d /* '>' | ')' | ']' */) {
      i++;
      continue;
    }
    if (b === 0x5b /* '[' TJ array */) {
      i++;
      const arrayPieces: { text?: string; gap?: number }[] = [];
      while (i < n && bytes[i] !== 0x5d) {
        const cb = bytes[i];
        if (isWhitespace(cb)) {
          i++;
        } else if (cb === 0x28) {
          arrayPieces.push({
            text: decodePdfString(readLiteralBytes(), false, currentFont),
          });
        } else if (cb === 0x3c) {
          arrayPieces.push({
            text: decodePdfString(readHexBytesToken(), true, currentFont),
          });
        } else {
          const numStart = i;
          while (
            i < n &&
            !isWhitespace(bytes[i]) &&
            bytes[i] !== 0x5d &&
            bytes[i] !== 0x28 &&
            bytes[i] !== 0x3c
          ) {
            i++;
          }
          const numVal = Number(
            bytesToLatin1(bytes.subarray(numStart, i)),
          );
          if (!Number.isNaN(numVal)) arrayPieces.push({ gap: numVal });
        }
      }
      if (i < n && bytes[i] === 0x5d) i++;
      // Consume following TJ operator
      while (i < n && isWhitespace(bytes[i])) i++;
      const opStart = i;
      while (i < n && !isWhitespace(bytes[i]) && !isDelimiter(bytes[i])) i++;
      const op = bytesToLatin1(bytes.subarray(opStart, i));
      if (inTextBlock && op === 'TJ') {
        let added = 0;
        for (const piece of arrayPieces) {
          if (piece.text) {
            currentLine += piece.text;
            added += piece.text.length;
          } else if (piece.gap !== undefined && piece.gap < -260) {
            if (currentLine && !currentLine.endsWith(' ')) {
              currentLine += ' ';
              added += 1;
            }
          }
        }
        if (added > 0) lastChunkChars = added;
      }
      pendingStrings = [];
      numStack.length = 0;
      continue;
    }
    if (b === 0x2f /* '/' name */) {
      i++;
      const start = i;
      while (i < n && !isWhitespace(bytes[i]) && !isDelimiter(bytes[i])) i++;
      const name = bytesToLatin1(bytes.subarray(start, i));
      if (inTextBlock && fonts.has(name)) {
        currentFont = fonts.get(name);
      }
      continue;
    }

    // Token (number or operator)
    const start = i;
    while (i < n && !isWhitespace(bytes[i]) && !isDelimiter(bytes[i])) i++;
    if (i === start) {
      i++;
      continue;
    }
    const tok = bytesToLatin1(bytes.subarray(start, i));
    const maybeNum = Number(tok);
    if (tok !== '' && !Number.isNaN(maybeNum)) {
      numStack.push(maybeNum);
      if (numStack.length > 8) numStack.shift();
      continue;
    }

    if (tok === 'BT') {
      inTextBlock = true;
      lastY = null;
      lastChunkChars = 0;
    } else if (tok === 'ET') {
      inTextBlock = false;
      flushLine(false);
    } else if (inTextBlock) {
      if (tok === 'Tf') {
        const sz = numStack.length >= 1 ? numStack[numStack.length - 1] : 12;
        if (sz > 0 && sz < 200) currentFontSize = sz;
      } else if (tok === 'Tj' || tok === "'" || tok === '"') {
        if (tok === "'" || tok === '"') flushLine(false);
        const s = pendingStrings.pop();
        if (s) {
          const decoded = decodePdfString(s.bytes, s.isHex, currentFont);
          currentLine += decoded;
          lastChunkChars = decoded.length;
        }
      } else if (tok === 'Td' || tok === 'TD') {
        const dy = numStack.length >= 1 ? numStack[numStack.length - 1] : 0;
        const dx = numStack.length >= 2 ? numStack[numStack.length - 2] : 0;
        if (Math.abs(dy) > 1) {
          flushLine(Math.abs(dy) > currentFontSize * 1.4);
        } else if (
          currentLine &&
          !currentLine.endsWith(' ') &&
          dx > lastChunkChars * currentFontSize * 0.85 + currentFontSize * 0.3
        ) {
          currentLine += ' ';
          lastChunkChars = 0;
        }
      } else if (tok === 'Tm') {
        const y = numStack.length >= 1 ? numStack[numStack.length - 1] : null;
        if (y !== null && lastY !== null && Math.abs(y - lastY) > 2) {
          flushLine(Math.abs(y - lastY) > currentFontSize * 1.4);
        }
        if (y !== null) lastY = y;
      } else if (tok === 'T*') {
        flushLine(false);
      }
    }
    pendingStrings = [];
    numStack.length = 0;
  }

  flushLine(false);
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function collectOrderedPages(
  objects: Map<number, PdfObject>,
): { pageObj: PdfObject; inheritedResources?: string }[] {
  const ordered: { pageObj: PdfObject; inheritedResources?: string }[] = [];
  const visited = new Set<number>();

  // Locate Root Catalog
  let pagesRootId: number | null = null;
  for (const [, obj] of objects) {
    if (/\/Type\s*\/Catalog\b/.test(obj.dict)) {
      const m = obj.dict.match(/\/Pages\s+(\d+)\s+\d+\s+R/);
      if (m) {
        pagesRootId = Number(m[1]);
        break;
      }
    }
  }

  const walk = (id: number, parentResources?: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    const obj = objects.get(id);
    if (!obj) return;

    const resMatch = obj.dict.match(/\/Resources\s+(\d+\s+\d+\s+R|<<[\s\S]*?>>)/);
    let myRes = parentResources;
    if (resMatch) {
      if (resMatch[1].endsWith('R')) {
        const rId = Number(resMatch[1].split(/\s+/)[0]);
        myRes = objects.get(rId)?.dict || parentResources;
      } else {
        myRes = `/Resources ${resMatch[1]}`;
      }
    }

    if (/\/Kids\s*\[/.test(obj.dict) && !/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) {
      const kidsMatch = obj.dict.match(/\/Kids\s*\[([^\]]*)\]/);
      if (kidsMatch) {
        for (const ref of kidsMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
          walk(Number(ref[1]), myRes);
        }
      }
    } else if (/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) {
      ordered.push({ pageObj: obj, inheritedResources: parentResources });
    }
  };

  if (pagesRootId !== null) {
    walk(pagesRootId);
  }

  if (ordered.length === 0) {
    for (const [, obj] of objects) {
      if (/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) {
        ordered.push({ pageObj: obj });
      }
    }
  }

  return ordered;
}

function collectFormXObjectIds(
  pageDict: string,
  objects: Map<number, PdfObject>,
  inheritedResources?: string,
): number[] {
  const formIds: number[] = [];
  const seen = new Set<number>();

  const inspect = (resText: string) => {
    const xobjInline = resText.match(/\/XObject\s*<<([\s\S]*?)>>/);
    const xobjRef = resText.match(/\/XObject\s+(\d+)\s+\d+\s+R/);
    const xobjBody = xobjInline
      ? xobjInline[1]
      : xobjRef
        ? objects.get(Number(xobjRef[1]))?.dict || ''
        : '';
    const refRe = /\/[A-Za-z0-9_+-]+\s+(\d+)\s+\d+\s+R/g;
    let m: RegExpExecArray | null;
    while ((m = refRe.exec(xobjBody)) !== null) {
      const id = Number(m[1]);
      if (seen.has(id)) continue;
      const obj = objects.get(id);
      if (obj && /\/Subtype\s*\/Form\b/.test(obj.dict)) {
        seen.add(id);
        formIds.push(id);
      }
    }
  };

  if (inheritedResources) inspect(inheritedResources);
  const directResRef = pageDict.match(/\/Resources\s+(\d+)\s+\d+\s+R/);
  if (directResRef) {
    const resObj = objects.get(Number(directResRef[1]));
    if (resObj) inspect(resObj.dict);
  }
  const resStart = pageDict.indexOf('/Resources');
  if (resStart >= 0) inspect(pageDict.slice(resStart));

  return formIds;
}

export function parsePdfDocument(
  pdfBytes: Uint8Array,
  fallbackTitle: string,
): ParsedPdf {
  const headerSlice = bytesToLatin1(pdfBytes.subarray(0, 1024));
  if (!headerSlice.includes('%PDF-')) {
    throw new Error('Tệp PDF không hợp lệ (thiếu chữ ký %PDF-).');
  }

  const objects = parsePdfObjects(pdfBytes);
  const pages = collectOrderedPages(objects);
  if (pages.length === 0) {
    throw new Error('Không đọc được danh sách trang trong tệp PDF này.');
  }

  const cmapCache = new Map<number, FontDecoder>();
  const pageTexts: string[] = [];

  for (const { pageObj, inheritedResources } of pages) {
    const fonts = buildFontTable(
      pageObj.dict,
      objects,
      cmapCache,
      inheritedResources,
    );

    const contentIds: number[] = [];
    const arrMatch = pageObj.dict.match(/\/Contents\s*\[([^\]]*)\]/);
    if (arrMatch) {
      for (const m of arrMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
        contentIds.push(Number(m[1]));
      }
    } else {
      const singleMatch = pageObj.dict.match(/\/Contents\s+(\d+)\s+\d+\s+R/);
      if (singleMatch) contentIds.push(Number(singleMatch[1]));
    }

    const parts: string[] = [];
    for (const cid of contentIds) {
      const cObj = objects.get(cid);
      const raw = cObj ? decompressStream(cObj) : null;
      if (!raw) continue;
      const extracted = extractTextFromContentStream(raw, fonts);
      if (extracted) parts.push(extracted);
    }

    for (const fid of collectFormXObjectIds(
      pageObj.dict,
      objects,
      inheritedResources,
    )) {
      const fObj = objects.get(fid);
      const raw = fObj ? decompressStream(fObj) : null;
      if (!raw) continue;
      const formFonts = buildFontTable(fObj!.dict, objects, cmapCache);
      for (const [k, v] of fonts) {
        if (!formFonts.has(k)) formFonts.set(k, v);
      }
      const extracted = extractTextFromContentStream(raw, formFonts);
      if (extracted) parts.push(extracted);
    }
    pageTexts.push(parts.join('\n\n'));
  }

  const totalChars = pageTexts.reduce((acc, t) => acc + t.length, 0);
  if (totalChars < 20) {
    throw new Error(
      'PDF này dường như là bản scan dạng ảnh (không có lớp chữ text). Hãy mở nút WebView để xem trực tiếp trên Google Drive Viewer.',
    );
  }

  // Group pages into readable chapters (~10 pages per chapter)
  const pagesPerChapter = pageTexts.length <= 15 ? pageTexts.length : 10;
  const chapters: PdfChapter[] = [];
  for (let start = 0; start < pageTexts.length; start += pagesPerChapter) {
    const end = Math.min(start + pagesPerChapter, pageTexts.length);
    const sliceText = pageTexts
      .slice(start, end)
      .filter(Boolean)
      .join('\n\n');
    if (!sliceText) continue;
    const title =
      pageTexts.length <= 15
        ? fallbackTitle
        : `Trang ${start + 1} - ${end}`;
    chapters.push({
      title,
      startPage: start + 1,
      endPage: end,
      text: sliceText,
    });
  }

  return {
    totalPages: pageTexts.length,
    chapters:
      chapters.length > 0
        ? chapters
        : [{ title: fallbackTitle, startPage: 1, endPage: 1, text: '' }],
  };
}
