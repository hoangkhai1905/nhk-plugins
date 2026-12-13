// Pure TypeScript PDF text extractor (zero Node/DOM dependencies).
// Supports FlateDecode streams, PDF 1.5+ /ObjStm object streams,
// ToUnicode CMaps (beginbfchar / beginbfrange), UTF-16BE strings, WinAnsiEncoding,
// BT/ET Tj/TJ/Td/TD/Tm/T* text operators, and multi-page chapter grouping.

import { inflateZlib } from './inflate';
import { withTitle } from './titles';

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
  0x80: '\u20AC',
  0x82: '\u201A',
  0x83: '\u0192',
  0x84: '\u201E',
  0x85: '\u2026',
  0x86: '\u2020',
  0x87: '\u2021',
  0x88: '\u02C6',
  0x89: '\u2030',
  0x8a: '\u0160',
  0x8b: '\u2039',
  0x8c: '\u0152',
  0x8e: '\u017D',
  0x91: '\u2018',
  0x92: '\u2019',
  0x93: '\u201C',
  0x94: '\u201D',
  0x95: '\u2022',
  0x96: '\u2013',
  0x97: '\u2014',
  0x98: '\u02DC',
  0x99: '\u2122',
  0x9a: '\u0161',
  0x9b: '\u203A',
  0x9c: '\u0153',
  0x9e: '\u017E',
  0x9f: '\u0178',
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
    const headerSlice = latin1.slice(
      bodyStart,
      Math.min(endObjPos, bodyStart + 4096),
    );
    const streamRel = headerSlice.search(/\bstream(?:\r\n|\n|\r)/);

    if (streamRel >= 0) {
      const dict = headerSlice.slice(0, streamRel);
      let dataStart = bodyStart + streamRel + 'stream'.length;
      if (pdfBytes[dataStart] === 0x0d && pdfBytes[dataStart + 1] === 0x0a) {
        dataStart += 2;
      } else if (pdfBytes[dataStart] === 0x0a || pdfBytes[dataStart] === 0x0d) {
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
          indexOfAscii(
            pdfBytes,
            'endstream',
            dataStart + declared,
            dataStart + declared + 16,
          ) >= 0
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
          if (trimmedEnd > dataStart && pdfBytes[trimmedEnd - 1] === 0x0a)
            trimmedEnd--;
          if (trimmedEnd > dataStart && pdfBytes[trimmedEnd - 1] === 0x0d)
            trimmedEnd--;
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
      const end = i + 1 < pairs.length ? pairs[i + 1].offset : bodyText.length;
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
  // Identity-H/V Type0 font: every string (hex or literal) is 2-byte codes.
  isCid?: boolean;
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
    // Drop array-form entries first: their <..> items would otherwise match as Form 1.
    const block = m[1].replace(
      /<[0-9a-fA-F]+>\s*<[0-9a-fA-F]+>\s*\[[^\]]*\]/g,
      '',
    );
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
    while ((r = arrayRe.exec(m[1])) !== null) {
      const start = Number.parseInt(r[1], 16);
      const dsts = [...r[3].matchAll(/<([0-9a-fA-F]+)>/g)];
      for (let c = 0; c < dsts.length; c++) {
        unicodeMap.set(start + c, decodeUtf16BE(decodeHexBytes(dsts[c][1])));
      }
    }
  }

  return { unicodeMap, codeLenBytes };
}

function refId(dict: string, key: string): number | null {
  const m = dict.match(new RegExp(`/${key}\\s*\\[?\\s*(\\d+)\\s+\\d+\\s+R`));
  return m ? Number(m[1]) : null;
}

// Reverse an embedded TrueType/OpenType `cmap` table into glyphId -> code point.
// Needed when a PDF's ToUnicode CMap is missing or sparse (typical of Word exports).
export function parseTrueTypeCmap(font: Uint8Array): Map<number, number> {
  const gidToUni = new Map<number, number>();
  const len = font.length;
  const u16 = (p: number) => (p + 1 < len ? (font[p] << 8) | font[p + 1] : 0);
  const u32 = (p: number) => u16(p) * 65536 + u16(p + 2);
  const add = (cp: number, gid: number) => {
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0xa0) cp = 0x20;
    // Skip control ranges: Word subsets often carry dummy cmaps that map glyphs to C0/C1 codes.
    if (
      gid > 0 &&
      cp >= 0x20 &&
      !(cp >= 0x7f && cp <= 0x9f) &&
      !gidToUni.has(gid)
    ) {
      gidToUni.set(gid, cp);
    }
  };
  if (len < 12) return gidToUni;

  let cmapOff = -1;
  const numTables = u16(4);
  for (let i = 0; i < numTables && 12 + 16 * i + 16 <= len; i++) {
    const rec = 12 + 16 * i;
    const tag = String.fromCharCode(
      font[rec],
      font[rec + 1],
      font[rec + 2],
      font[rec + 3],
    );
    if (tag === 'cmap') cmapOff = u32(rec + 8);
  }
  if (cmapOff < 0 || cmapOff + 4 > len) return gidToUni;

  // Only Unicode subtables are trustworthy; Mac/Symbol ones in subset fonts are dummies.
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < u16(cmapOff + 2); i++) {
    const rec = cmapOff + 4 + 8 * i;
    const platform = u16(rec);
    const encoding = u16(rec + 2);
    const score =
      platform === 3 && encoding === 10
        ? 3
        : platform === 3 && encoding === 1
          ? 2
          : platform === 0
            ? 1
            : 0;
    if (score > bestScore) {
      bestScore = score;
      best = cmapOff + u32(rec + 4);
    }
  }
  if (best < 0 || best + 6 > len) return gidToUni;

  const format = u16(best);
  if (format === 4) {
    const segX2 = u16(best + 6);
    const ends = best + 14;
    const starts = ends + segX2 + 2;
    const deltas = starts + segX2;
    const ranges = deltas + segX2;
    for (let s = 0; s < segX2; s += 2) {
      const start = u16(starts + s);
      const end = u16(ends + s);
      const delta = u16(deltas + s);
      const ro = u16(ranges + s);
      for (let c = start; c <= end && c !== 0xffff; c++) {
        let gid: number;
        if (ro === 0) {
          gid = (c + delta) & 0xffff;
        } else {
          gid = u16(ranges + s + ro + 2 * (c - start));
          if (gid !== 0) gid = (gid + delta) & 0xffff;
        }
        add(c, gid);
      }
    }
  } else if (format === 12) {
    const groups = Math.min(u32(best + 12), 65536);
    for (let g = 0; g < groups; g++) {
      const p = best + 16 + 12 * g;
      const start = u32(p);
      const end = Math.min(u32(p + 4), start + 65536);
      const gid0 = u32(p + 8);
      for (let c = start; c <= end; c++) add(c, gid0 + (c - start));
    }
  } else if (format === 6) {
    const first = u16(best + 6);
    const count = u16(best + 8);
    for (let i = 0; i < count; i++) add(first + i, u16(best + 10 + 2 * i));
  } else if (format === 0) {
    for (let c = 0; c < 256 && best + 6 + c < len; c++)
      add(c, font[best + 6 + c]);
  }
  return gidToUni;
}

function buildFontDecoder(
  fontDict: string,
  objects: Map<number, PdfObject>,
): FontDecoder {
  const unicodeMap = new Map<number, string>();
  let toUni: FontDecoder | null = null;
  const tuId = refId(fontDict, 'ToUnicode');
  if (tuId !== null) {
    const obj = objects.get(tuId);
    const raw = obj ? decompressStream(obj) : null;
    if (raw) toUni = parseToUnicodeCmap(bytesToLatin1(raw));
  }

  const isCid =
    /\/Subtype\s*\/Type0\b/.test(fontDict) &&
    /\/Encoding\s*\/Identity-[HV]\b/.test(fontDict);

  if (isCid) {
    // DescendantFonts is either an inline [n 0 R] or a ref to an array object.
    let cidFont: string | undefined;
    const descId = refId(fontDict, 'DescendantFonts');
    const desc = descId !== null ? objects.get(descId)?.dict : undefined;
    if (desc) {
      const inner = desc.trim().startsWith('[')
        ? desc.match(/(\d+)\s+\d+\s+R/)
        : null;
      cidFont = inner ? objects.get(Number(inner[1]))?.dict : desc;
    }
    const fdId = cidFont ? refId(cidFont, 'FontDescriptor') : null;
    const fd = fdId !== null ? objects.get(fdId)?.dict : undefined;
    const ffId = fd ? refId(fd, 'FontFile2') ?? refId(fd, 'FontFile3') : null;
    const ffObj = ffId !== null ? objects.get(ffId) : undefined;
    const fontBytes = ffObj ? decompressStream(ffObj) : null;
    if (cidFont && fontBytes) {
      const gidToUni = parseTrueTypeCmap(fontBytes);
      const c2gId = refId(cidFont, 'CIDToGIDMap');
      const c2gObj = c2gId !== null ? objects.get(c2gId) : undefined;
      const cidToGid = c2gObj ? decompressStream(c2gObj) : null;
      if (cidToGid) {
        for (let cid = 0; cid * 2 + 1 < cidToGid.length; cid++) {
          const cp = gidToUni.get(
            (cidToGid[cid * 2] << 8) | cidToGid[cid * 2 + 1],
          );
          if (cp !== undefined) unicodeMap.set(cid, String.fromCodePoint(cp));
        }
      } else {
        for (const [gid, cp] of gidToUni)
          unicodeMap.set(gid, String.fromCodePoint(cp));
      }
    }
  }

  // ToUnicode entries are authoritative where present.
  if (toUni) for (const [k, v] of toUni.unicodeMap) unicodeMap.set(k, v);
  return {
    unicodeMap,
    codeLenBytes: isCid ? 2 : toUni?.codeLenBytes ?? 1,
    isCid,
  };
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

      // Cache key is the font object id (object ids are unique per PDF).
      let decoder = cmapCache.get(fontObjId);
      if (!decoder) {
        decoder = buildFontDecoder(fontObj.dict, objects);
        cmapCache.set(fontObjId, decoder);
      }
      if (decoder.unicodeMap.size > 0) {
        table.set(fontName, decoder);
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

  const step = isHex || decoder.isCid ? decoder.codeLenBytes : 1;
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
    } else if (
      step === 1 &&
      decoder.codeLenBytes === 2 &&
      i + 1 < rawBytes.length
    ) {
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
    b === 0x20 ||
    b === 0x0a ||
    b === 0x0d ||
    b === 0x09 ||
    b === 0x0c ||
    b === 0x00;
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
          const numVal = Number(bytesToLatin1(bytes.subarray(numStart, i)));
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
      // Keep lastY: Word writes each run in its own BT/ET on the same baseline.
      inTextBlock = true;
      lastChunkChars = 0;
    } else if (tok === 'ET') {
      inTextBlock = false;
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
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function collectOrderedPages(
  objects: Map<number, PdfObject>,
): { id: number; pageObj: PdfObject; inheritedResources?: string }[] {
  const ordered: {
    id: number;
    pageObj: PdfObject;
    inheritedResources?: string;
  }[] = [];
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

    const resMatch = obj.dict.match(
      /\/Resources\s+(\d+\s+\d+\s+R|<<[\s\S]*?>>)/,
    );
    let myRes = parentResources;
    if (resMatch) {
      if (resMatch[1].endsWith('R')) {
        const rId = Number(resMatch[1].split(/\s+/)[0]);
        myRes = objects.get(rId)?.dict || parentResources;
      } else {
        myRes = `/Resources ${resMatch[1]}`;
      }
    }

    if (
      /\/Kids\s*\[/.test(obj.dict) &&
      !/\/Type\s*\/Page\b(?!s)/.test(obj.dict)
    ) {
      const kidsMatch = obj.dict.match(/\/Kids\s*\[([^\]]*)\]/);
      if (kidsMatch) {
        for (const ref of kidsMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
          walk(Number(ref[1]), myRes);
        }
      }
    } else if (/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) {
      ordered.push({ id, pageObj: obj, inheritedResources: parentResources });
    }
  };

  if (pagesRootId !== null) {
    walk(pagesRootId);
  }

  if (ordered.length === 0) {
    for (const [id, obj] of objects) {
      if (/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) {
        ordered.push({ id, pageObj: obj });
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

  if (!isReadableText(pageTexts.join('\n'))) {
    throw new Error(
      'PDF này không có lớp chữ đọc được (bản scan dạng ảnh, hoặc font nhúng thiếu bảng mã Unicode — hay gặp ở PDF xuất từ Word). Hãy mở nút WebView để xem trên Google Drive, hoặc dùng bản EPUB.',
    );
  }

  const pageIndexById = new Map<number, number>();
  pages.forEach((p, i) => pageIndexById.set(p.id, i));

  // Bookmarks first, then heading lines ("Chương 1", "Chapter 2"...), then page groups.
  const chapters =
    chaptersFromOutline(objects, pageIndexById, pageTexts) ||
    chaptersFromHeadings(pageTexts) ||
    chaptersByPageGroups(pageTexts, fallbackTitle);

  return {
    totalPages: pageTexts.length,
    chapters:
      chapters.length > 0
        ? chapters.map(c => ({ ...c, text: reflowParagraphs(c.text) }))
        : [{ title: fallbackTitle, startPage: 1, endPage: 1, text: '' }],
  };
}

// PDF text comes as visual lines. Rejoin wrapped lines into paragraphs: a line clearly
// shorter than the typical full line ends a paragraph. Ceiling: heuristic, poetry/dialogue
// laid out as short lines still stays one paragraph per line (which is fine).
export function reflowParagraphs(text: string): string {
  const lines = text.split('\n').map(l => l.trim());
  const lens = lines
    .filter(Boolean)
    .map(l => l.length)
    .sort((a, b) => a - b);
  if (lens.length < 5) return text;
  const typical = lens[Math.floor(lens.length * 0.9)];
  const dropCap = /^[“"‘']?[A-ZÀ-Ỹ]$/;
  const out: string[] = [];
  let cur = '';
  for (const l of lines) {
    if (!l) {
      if (cur) out.push(cur);
      cur = '';
      continue;
    }
    if (!cur) cur = l;
    else if (dropCap.test(cur)) cur += l;
    else if (/[A-Za-zÀ-ỹ]-$/.test(cur) && /^[a-zà-ỹ]/.test(l))
      cur = cur.slice(0, -1) + l;
    else if (l === '-' || cur.endsWith('-')) cur += l;
    else cur += ' ' + l;
    if (l.length < typical * 0.75 && !dropCap.test(l) && l !== '-') {
      out.push(cur);
      cur = '';
    }
  }
  if (cur) out.push(cur);
  return out.join('\n\n');
}

const LETTER_RE = /[A-Za-zÀ-ɏͰ-ӿ฀-๿Ḁ-ỿ぀-ヿ㐀-鿿가-힯]/g;

// Text whose glyphs could not be mapped comes out as spaces and stray capitals.
// Normal prose is ~70-85% letters; broken layers sit well under 30%.
function isReadableText(text: string): boolean {
  if (text.replace(/\s+/g, '').length < 20) return false;
  const letters = (text.match(LETTER_RE) || []).length;
  return letters / text.length >= 0.3;
}

function sliceChapter(
  pageTexts: string[],
  title: string,
  start: number,
  end: number,
): PdfChapter | null {
  const text = pageTexts.slice(start, end).filter(Boolean).join('\n').trim();
  return text ? { title, startPage: start + 1, endPage: end, text } : null;
}

// PDFDocEncoding 0x80-0x9E (the rest of the byte range matches Latin-1).
const PDF_DOC_HIGH = '•†‡…—–ƒ⁄‹›−‰„“”‘’‚™ﬁﬂŁŒŠŸŽıłœšž';

function decodePdfTextString(bytes: Uint8Array): string {
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return decodeUtf16BE(bytes.subarray(2));
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  let out = '';
  for (const b of bytes) {
    out +=
      b >= 0x80 && b <= 0x9e
        ? PDF_DOC_HIGH[b - 0x80]
        : b === 0xa0
          ? '€'
          : String.fromCharCode(b);
  }
  return out;
}

// Raw bytes of the string value of `/Key (...)` or `/Key <...>` in a dict.
function pdfStringAfterKey(dict: string, key: string): Uint8Array | null {
  const m = new RegExp(`/${key}\\s*([(<])`).exec(dict);
  if (!m) return null;
  let p = m.index + m[0].length;
  if (m[1] === '<') {
    const end = dict.indexOf('>', p);
    return end < 0 ? null : decodeHexBytes(dict.slice(p, end));
  }
  const start = p;
  let depth = 1;
  for (; p < dict.length; p++) {
    const c = dict[p];
    if (c === '\\') p++;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) break;
  }
  const raw = dict.slice(start, p);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i) & 0xff;
  return unescapePdfLiteral(bytes);
}

function chaptersFromOutline(
  objects: Map<number, PdfObject>,
  pageIndexById: Map<number, number>,
  pageTexts: string[],
): PdfChapter[] | null {
  let catalog: string | undefined;
  for (const obj of objects.values()) {
    if (/\/Type\s*\/Catalog\b/.test(obj.dict)) {
      catalog = obj.dict;
      break;
    }
  }
  const outlinesId = catalog ? refId(catalog, 'Outlines') : null;
  if (outlinesId === null) return null;

  // Named destinations from the /Names tree: (name) [page ...] or (name) n 0 R.
  let named: Map<string, string> | null = null;
  const lookupNamed = (name: string): string | undefined => {
    if (!named) {
      named = new Map();
      const re = /\(((?:\\.|[^\\)])*)\)\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/g;
      for (const obj of objects.values()) {
        if (!/\/Names\s*\[/.test(obj.dict)) continue;
        let m: RegExpExecArray | null;
        while ((m = re.exec(obj.dict)) !== null) named.set(m[1], m[2]);
      }
    }
    return named.get(name);
  };

  // Resolve a destination value (array, indirect ref, or name) to a page index.
  const resolveDest = (value: string, depth = 0): number | null => {
    if (depth > 4) return null;
    const v = value.trim();
    const arr = v.match(/^\[\s*(\d+)\s+\d+\s+R/);
    if (arr) return pageIndexById.get(Number(arr[1])) ?? null;
    const ref = v.match(/^(\d+)\s+\d+\s+R/);
    if (ref) {
      const target = objects.get(Number(ref[1]))?.dict || '';
      const inner = target.match(/\/D\s*(\[[^\]]*\])/);
      return resolveDest(inner ? inner[1] : target, depth + 1);
    }
    const str = v.match(/^\(((?:\\.|[^\\)])*)\)/);
    if (str) {
      const hit = lookupNamed(str[1]);
      return hit ? resolveDest(hit, depth + 1) : null;
    }
    return null;
  };

  const targetPage = (item: string): number | null => {
    const dest = item.match(
      /\/Dest\s*(\[[^\]]*\]|\d+\s+\d+\s+R|\((?:\\.|[^\\)])*\))/,
    );
    if (dest) return resolveDest(dest[1]);
    const inlineAction = item.match(/\/A\s*<<([\s\S]*?)>>/);
    const actionRef = refId(item, 'A');
    const action =
      inlineAction?.[1] ??
      (actionRef !== null ? objects.get(actionRef)?.dict : undefined);
    const d = action?.match(
      /\/D\s*(\[[^\]]*\]|\d+\s+\d+\s+R|\((?:\\.|[^\\)])*\))/,
    );
    return d ? resolveDest(d[1]) : null;
  };

  const readLevel = (parent: string): string[] => {
    const items: string[] = [];
    const seen = new Set<number>();
    let id = refId(parent, 'First');
    while (id !== null && !seen.has(id) && items.length < 5000) {
      seen.add(id);
      const dict = objects.get(id)?.dict;
      if (!dict) break;
      items.push(dict);
      id = refId(dict, 'Next');
    }
    return items;
  };

  // A single top-level entry (e.g. the book title) means chapters live one level down.
  let level = readLevel(objects.get(outlinesId)?.dict || '');
  for (let guard = 0; level.length === 1 && guard < 4; guard++) {
    const kids = readLevel(level[0]);
    if (kids.length === 0) break;
    level = kids;
  }

  const starts: { title: string; page: number }[] = [];
  for (const item of level) {
    const page = targetPage(item);
    if (page === null) continue;
    if (starts.length > 0 && page <= starts[starts.length - 1].page) continue;
    const raw = pdfStringAfterKey(item, 'Title');
    const title = raw
      ? decodePdfTextString(raw).replace(/\s+/g, ' ').trim()
      : '';
    starts.push({ title: title || `Phần ${starts.length + 1}`, page });
  }
  if (starts.length < 2) return null;
  if (starts[0].page > 0) starts.unshift({ title: 'Mở đầu', page: 0 });

  const chapters: PdfChapter[] = [];
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1].page : pageTexts.length;
    const ch = sliceChapter(pageTexts, starts[i].title, starts[i].page, end);
    if (ch) chapters.push(ch);
  }
  return chapters.length >= 2 ? chapters : null;
}

const HEADING_RE =
  /^(?:(?:chương|chapter|hồi|quyển|tập|phần|volume|book|part)\s*[\dIVXLCDM]+\b|(?:prologue|epilogue|interlude|afterword|mở đầu|lời mở đầu|vĩ thanh|ngoại truyện|phiên ngoại|side story|bonus story)\b)/i;

function chaptersFromHeadings(pageTexts: string[]): PdfChapter[] | null {
  type Section = {
    title: string;
    page: number;
    endPage: number;
    lines: string[];
  };
  const sections: Section[] = [];
  const pre: Section = { title: 'Mở đầu', page: 0, endPage: 0, lines: [] };
  let cur = pre;
  pageTexts.forEach((text, pageIdx) => {
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (t.length > 0 && t.length <= 100 && HEADING_RE.test(t)) {
        cur = { title: t, page: pageIdx, endPage: pageIdx, lines: [] };
        sections.push(cur);
      } else {
        cur.lines.push(line);
        cur.endPage = pageIdx;
      }
    }
  });

  // Headings with almost no body (a table of contents page) fold into the next section.
  const kept: Section[] = [];
  let carry: string[] = [];
  for (const s of sections) {
    if (s.lines.join('').trim().length < 80) {
      carry.push(s.title, ...s.lines);
      continue;
    }
    if (carry.length > 0) {
      s.lines = [...carry, ...s.lines];
      carry = [];
    }
    kept.push(s);
  }
  if (kept.length < 2) return null;
  if (carry.length > 0) kept[kept.length - 1].lines.push(...carry);

  const chapters: PdfChapter[] = [];
  if (pre.lines.join('').trim().length >= 80) {
    chapters.push({
      title: pre.title,
      startPage: 1,
      endPage: pre.endPage + 1,
      text: pre.lines.join('\n').trim(),
    });
  }
  for (const s of kept) {
    chapters.push({
      title: withTitle(s.title, s.lines.find(l => l.trim())),
      startPage: s.page + 1,
      endPage: s.endPage + 1,
      text: s.lines.join('\n').trim(),
    });
  }
  return chapters;
}

function chaptersByPageGroups(
  pageTexts: string[],
  fallbackTitle: string,
): PdfChapter[] {
  const pagesPerChapter = pageTexts.length <= 15 ? pageTexts.length : 10;
  const chapters: PdfChapter[] = [];
  for (let start = 0; start < pageTexts.length; start += pagesPerChapter) {
    const end = Math.min(start + pagesPerChapter, pageTexts.length);
    const title =
      pageTexts.length <= 15 ? fallbackTitle : `Trang ${start + 1} - ${end}`;
    const ch = sliceChapter(pageTexts, title, start, end);
    if (ch) chapters.push(ch);
  }
  return chapters;
}
