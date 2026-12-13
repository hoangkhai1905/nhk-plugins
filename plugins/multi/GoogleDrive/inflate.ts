// Pure TypeScript RFC 1951 Deflate (inflateRaw) + Zlib (inflateZlib)
// Zero Node/DOM dependencies so plugins run identically on Hermes (Reikai/Nekori) & Electron.

const LENGTH_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
]);
const LENGTH_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
]);
const CODE_LEN_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

type HuffTree = {
  counts: Int32Array;
  symbols: Int32Array;
};

function buildTree(lengths: Uint8Array, numSyms: number): HuffTree {
  const counts = new Int32Array(16);
  for (let i = 0; i < numSyms; i++) {
    if (lengths[i] > 0 && lengths[i] < 16) counts[lengths[i]]++;
  }
  const offsets = new Int32Array(16);
  let sum = 0;
  for (let len = 1; len < 16; len++) {
    offsets[len] = sum;
    sum += counts[len];
  }
  const symbols = new Int32Array(numSyms);
  for (let sym = 0; sym < numSyms; sym++) {
    const len = lengths[sym];
    if (len > 0 && len < 16) {
      symbols[offsets[len]++] = sym;
    }
  }
  return { counts, symbols };
}

const FIXED_LIT_TREE = (() => {
  const lens = new Uint8Array(288);
  let i = 0;
  for (; i < 144; i++) lens[i] = 8;
  for (; i < 256; i++) lens[i] = 9;
  for (; i < 280; i++) lens[i] = 7;
  for (; i < 288; i++) lens[i] = 8;
  return buildTree(lens, 288);
})();

const FIXED_DIST_TREE = (() => {
  const lens = new Uint8Array(32);
  lens.fill(5);
  return buildTree(lens, 32);
})();

class BitReader {
  bytePos = 0;
  bitBuf = 0;
  bitCount = 0;
  private eofPadBytes = 0;
  constructor(private readonly data: Uint8Array) {}

  readBits(n: number): number {
    while (this.bitCount < n) {
      let next = 0;
      if (this.bytePos < this.data.length) {
        next = this.data[this.bytePos++];
      } else {
        this.eofPadBytes++;
        if (this.eofPadBytes > 2) {
          throw new Error('Unexpected end of deflate stream');
        }
      }
      this.bitBuf |= next << this.bitCount;
      this.bitCount += 8;
    }
    const val = this.bitBuf & ((1 << n) - 1);
    this.bitBuf >>>= n;
    this.bitCount -= n;
    return val;
  }

  alignToByte(): void {
    this.bitBuf = 0;
    this.bitCount = 0;
  }

  readUint16LE(): number {
    this.alignToByte();
    if (this.bytePos + 2 > this.data.length) {
      throw new Error('Unexpected end of deflate stream');
    }
    const val = this.data[this.bytePos] | (this.data[this.bytePos + 1] << 8);
    this.bytePos += 2;
    return val;
  }

  decodeSymbol(tree: HuffTree): number {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= 15; len++) {
      code |= this.readBits(1);
      const count = tree.counts[len];
      if (code - count < first) {
        return tree.symbols[index + (code - first)];
      }
      index += count;
      first += count;
      first <<= 1;
      code <<= 1;
    }
    throw new Error('Invalid Huffman symbol in deflate stream');
  }
}

export function inflateRaw(
  input: Uint8Array,
  initialCapacity = Math.max(input.length * 3, 1024),
): Uint8Array {
  const reader = new BitReader(input);
  let out = new Uint8Array(initialCapacity);
  let outLen = 0;

  const ensure = (needed: number) => {
    if (outLen + needed <= out.length) return;
    let nextSize = out.length * 2;
    while (nextSize < outLen + needed) nextSize *= 2;
    const grown = new Uint8Array(nextSize);
    grown.set(out.subarray(0, outLen));
    out = grown;
  };

  let bfinal = 0;
  do {
    bfinal = reader.readBits(1);
    const btype = reader.readBits(2);

    if (btype === 0) {
      const len = reader.readUint16LE();
      const nlen = reader.readUint16LE();
      if ((len ^ 0xffff) !== nlen) {
        throw new Error('Corrupt stored deflate block');
      }
      ensure(len);
      if (reader.bytePos + len > input.length) {
        throw new Error('Truncated stored deflate block');
      }
      out.set(input.subarray(reader.bytePos, reader.bytePos + len), outLen);
      reader.bytePos += len;
      outLen += len;
      continue;
    }

    if (btype === 3) {
      throw new Error('Unsupported deflate block type 3');
    }

    let litTree: HuffTree;
    let distTree: HuffTree;

    if (btype === 1) {
      litTree = FIXED_LIT_TREE;
      distTree = FIXED_DIST_TREE;
    } else {
      const hlit = reader.readBits(5) + 257;
      const hdist = reader.readBits(5) + 1;
      const hclen = reader.readBits(4) + 4;

      const clLens = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        clLens[CODE_LEN_ORDER[i]] = reader.readBits(3);
      }
      const clTree = buildTree(clLens, 19);

      const lengths = new Uint8Array(hlit + hdist);
      let idx = 0;
      while (idx < hlit + hdist) {
        const sym = reader.decodeSymbol(clTree);
        if (sym < 16) {
          lengths[idx++] = sym;
        } else if (sym === 16) {
          const prev = idx > 0 ? lengths[idx - 1] : 0;
          const rep = 3 + reader.readBits(2);
          for (let r = 0; r < rep && idx < lengths.length; r++) {
            lengths[idx++] = prev;
          }
        } else if (sym === 17) {
          const rep = 3 + reader.readBits(3);
          idx += rep;
        } else {
          const rep = 11 + reader.readBits(7);
          idx += rep;
        }
      }
      litTree = buildTree(lengths.subarray(0, hlit), hlit);
      distTree = buildTree(lengths.subarray(hlit, hlit + hdist), hdist);
    }

    for (
      let sym = reader.decodeSymbol(litTree);
      sym !== 256;
      sym = reader.decodeSymbol(litTree)
    ) {
      if (sym < 256) {
        ensure(1);
        out[outLen++] = sym;
      } else {
        const lenIdx = sym - 257;
        if (lenIdx < 0 || lenIdx >= LENGTH_BASE.length) {
          throw new Error('Invalid deflate match length');
        }
        const matchLen =
          LENGTH_BASE[lenIdx] +
          (LENGTH_EXTRA[lenIdx] > 0 ? reader.readBits(LENGTH_EXTRA[lenIdx]) : 0);
        const distSym = reader.decodeSymbol(distTree);
        if (distSym < 0 || distSym >= DIST_BASE.length) {
          throw new Error('Invalid deflate distance');
        }
        const dist =
          DIST_BASE[distSym] +
          (DIST_EXTRA[distSym] > 0 ? reader.readBits(DIST_EXTRA[distSym]) : 0);
        ensure(matchLen);
        let src = outLen - dist;
        if (src < 0) throw new Error('Invalid deflate back-reference');
        for (let k = 0; k < matchLen; k++) {
          out[outLen++] = out[src++];
        }
      }
    }
  } while (!bfinal);

  return out.subarray(0, outLen);
}

export function inflateZlib(input: Uint8Array): Uint8Array {
  if (input.length < 2) {
    throw new Error('Truncated zlib stream');
  }
  const cmf = input[0];
  const flg = input[1];
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) + flg) % 31 !== 0) {
    // Fallback: try raw deflate if zlib header check fails
    return inflateRaw(input);
  }
  const hasDict = (flg & 0x20) !== 0;
  const start = hasDict ? 6 : 2;
  const end = input.length > 6 ? input.length - 4 : input.length;
  try {
    return inflateRaw(input.subarray(start, end));
  } catch {
    // Retry without trimming 4-byte Adler32 trailer in case stream was truncated
    return inflateRaw(input.subarray(start));
  }
}
