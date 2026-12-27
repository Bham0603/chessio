// =============================================================================
// engine/neural/neural-inference.js — Pure TypedArray CHNN v1 NNUE Inference (M11.2)
// =============================================================================
// Standalone, zero-dependency, offline integer neural evaluator for Chessio 2.0.
// Compatible with Dedicated Web Workers (importScripts), Browsers, and Node.js.
//
// Strictly independent of Stockfish: uses ONLY locally loaded CHNN v1 binary
// weights and pure JavaScript TypedArray / DataView integer arithmetic.
// =============================================================================

(function (global) {
  'use strict';

  const chess = (typeof module !== 'undefined' && module.exports && typeof require === 'function')
    ? require('./chess-rules-compat')
    : (global.__chessio && global.__chessio.chess);

  if (!chess) {
    throw new Error('chess-rules-compat.js must be loaded before neural-inference.js');
  }

  const HEADER_SIZE = 32;
  const DENSE_SCALES_SIZE = 16;
  const TRAILER_CRC_SIZE = 4;
  const NUM_HALFKP_FEATURES = 32 * 64 * 10; // 20,480
  const NUM_CASTLING_FEATURES = 4;
  const EXPECTED_NUM_FEATURES = NUM_HALFKP_FEATURES + NUM_CASTLING_FEATURES; // 20,484
  const MAX_BOARD_FEATURES = 68; // 64 squares max + 4 castling bits

  // Piece type lookup by charCode for fast zero-alloc feature extraction
  // Own map: P=0, N=1, B=2, R=3, Q=4; Opp map: p=5, n=6, b=7, r=8, q=9; Kings=-1
  const WHITE_POV_PTYPE = new Int8Array(128).fill(-1);
  WHITE_POV_PTYPE[80] = 0; // 'P'
  WHITE_POV_PTYPE[78] = 1; // 'N'
  WHITE_POV_PTYPE[66] = 2; // 'B'
  WHITE_POV_PTYPE[82] = 3; // 'R'
  WHITE_POV_PTYPE[81] = 4; // 'Q'
  WHITE_POV_PTYPE[112] = 5; // 'p'
  WHITE_POV_PTYPE[110] = 6; // 'n'
  WHITE_POV_PTYPE[98] = 7;  // 'b'
  WHITE_POV_PTYPE[114] = 8; // 'r'
  WHITE_POV_PTYPE[113] = 9; // 'q'

  const BLACK_POV_PTYPE = new Int8Array(128).fill(-1);
  BLACK_POV_PTYPE[112] = 0; // 'p' -> own P
  BLACK_POV_PTYPE[110] = 1; // 'n' -> own N
  BLACK_POV_PTYPE[98] = 2;  // 'b' -> own B
  BLACK_POV_PTYPE[114] = 3; // 'r' -> own R
  BLACK_POV_PTYPE[113] = 4; // 'q' -> own Q
  BLACK_POV_PTYPE[80] = 5;  // 'P' -> opp p
  BLACK_POV_PTYPE[78] = 6;  // 'N' -> opp n
  BLACK_POV_PTYPE[66] = 7;  // 'B' -> opp b
  BLACK_POV_PTYPE[82] = 8;  // 'R' -> opp r
  BLACK_POV_PTYPE[81] = 9;  // 'Q' -> opp q

  // Precomputed IEEE 802.3 CRC-32 table
  const CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      tbl[i] = c >>> 0;
    }
    return tbl;
  })();

  function crc32(u8, start = 0, end = u8.length) {
    let crc = 0xFFFFFFFF;
    for (let i = start; i < end; i++) {
      crc = CRC32_TABLE[(crc ^ u8[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  // Precomputed FIPS 180-4 SHA-256 constants (for zero-dependency synchronous hashing)
  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  function sha256Hex(u8) {
    const len = u8.length;
    const bitLen = len * 8;
    const paddedLen = Math.ceil((len + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLen);
    padded.set(u8, 0);
    padded[len] = 0x80;
    const dv = new DataView(padded.buffer);
    dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    dv.setUint32(paddedLen - 4, bitLen >>> 0, false);

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);

    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i++) {
        w[i] = dv.getUint32(off + i * 4, false);
      }
      for (let i = 16; i < 64; i++) {
        const s0w = w[i - 15];
        const s0 = ((s0w >>> 7) | (s0w << 25)) ^ ((s0w >>> 18) | (s0w << 14)) ^ (s0w >>> 3);
        const s1w = w[i - 2];
        const s1 = ((s1w >>> 17) | (s1w << 15)) ^ ((s1w >>> 19) | (s1w << 13)) ^ (s1w >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }

      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ ((~e) & g);
        const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) >>> 0;

        h = g; g = f; f = e; e = (d + temp1) >>> 0;
        d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
      }

      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    const words = [h0, h1, h2, h3, h4, h5, h6, h7];
    let out = '';
    for (let i = 0; i < 8; i++) {
      out += words[i].toString(16).padStart(8, '0');
    }
    return out;
  }

  /**
   * IEEE 754 round-half-to-even matching NumPy's `np.rint`.
   */
  function roundHalfToEven(x) {
    const f = Math.floor(x);
    const diff = x - f;
    if (diff < 0.5) return f;
    if (diff > 0.5) return f + 1;
    return (f & 1) === 0 ? f : f + 1;
  }

  function toUint8View(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    throw new Error('CHNN binary must be an ArrayBuffer or TypedArray view');
  }

  /**
   * Inspect, validate, and parse a CHNN v1 binary buffer into TypedArrays.
   */
  function loadModelFromBuffer(input, options = {}) {
    const u8 = toUint8View(input);
    const totalBytes = u8.byteLength;
    if (totalBytes < HEADER_SIZE + DENSE_SCALES_SIZE + TRAILER_CRC_SIZE) {
      throw new Error(`CHNN binary too small: ${totalBytes} bytes`);
    }

    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
    if (magic !== 'CHNN') {
      throw new Error(`Invalid CHNN magic header: ${JSON.stringify(magic)}`);
    }

    // 1. Validate whole-file CRC32 first
    const expectedFileCrc = dv.getUint32(totalBytes - 4, true);
    const actualFileCrc = crc32(u8, 0, totalBytes - 4);
    if (actualFileCrc !== expectedFileCrc) {
      throw new Error(
        `CHNN file CRC32 mismatch: expected 0x${expectedFileCrc.toString(16).padStart(8, '0')}, ` +
        `got 0x${actualFileCrc.toString(16).padStart(8, '0')}`
      );
    }

    // 2. Unpack 32-byte header <4sHHHHHHIffI
    const ver = dv.getUint16(4, true);
    const l1 = dv.getUint16(6, true);
    const h1 = dv.getUint16(8, true);
    const h2 = dv.getUint16(10, true);
    const numFeat = dv.getUint16(12, true);
    const denseBits = dv.getUint16(14, true);
    const payloadLen = dv.getUint32(16, true);
    const ftScale = dv.getFloat32(20, true);
    const psqtScale = dv.getFloat32(24, true);
    const expectedPayloadCrc = dv.getUint32(28, true);

    if (ver !== 1) {
      throw new Error(`Unsupported CHNN version: ${ver} (expected 1)`);
    }
    if (l1 <= 0 || h1 <= 0 || h2 <= 0 || numFeat <= 0) {
      throw new Error(`Invalid CHNN dimensions: L1=${l1}, H1=${h1}, H2=${h2}, numFeat=${numFeat}`);
    }
    if (numFeat !== EXPECTED_NUM_FEATURES) {
      throw new Error(`Unsupported feature count ${numFeat} (expected ${EXPECTED_NUM_FEATURES})`);
    }
    if (denseBits !== 8 && denseBits !== 16) {
      throw new Error(`Unsupported dense quantization bits: ${denseBits}`);
    }
    if (!Number.isFinite(ftScale) || ftScale <= 0 || !Number.isFinite(psqtScale) || psqtScale <= 0) {
      throw new Error(`Invalid quantization header scales: ftScale=${ftScale}, psqtScale=${psqtScale}`);
    }

    const actualPayloadBytes = totalBytes - HEADER_SIZE - TRAILER_CRC_SIZE;
    if (payloadLen !== actualPayloadBytes) {
      throw new Error(`CHNN payload length mismatch: header=${payloadLen}, actual=${actualPayloadBytes}`);
    }

    // 3. Validate payload CRC32
    const actualPayloadCrc = crc32(u8, HEADER_SIZE, HEADER_SIZE + payloadLen);
    if (actualPayloadCrc !== expectedPayloadCrc) {
      throw new Error(
        `CHNN payload CRC32 mismatch: expected 0x${expectedPayloadCrc.toString(16).padStart(8, '0')}, ` +
        `got 0x${actualPayloadCrc.toString(16).padStart(8, '0')}`
      );
    }

    // 4. Parse dense scales <ffff and validate exact expected byte count
    let off = HEADER_SIZE;
    const s1 = dv.getFloat32(off, true);
    const s2 = dv.getFloat32(off + 4, true);
    const se = dv.getFloat32(off + 8, true);
    const sw = dv.getFloat32(off + 12, true);
    off += DENSE_SCALES_SIZE;

    if (![s1, s2, se, sw].every((v) => Number.isFinite(v) && v > 0)) {
      throw new Error(`Invalid CHNN dense scales: s1=${s1}, s2=${s2}, se=${se}, sw=${sw}`);
    }

    const denseElBytes = denseBits === 8 ? 1 : 2;
    const expectedPayloadSize =
      DENSE_SCALES_SIZE +
      numFeat * l1 * 1 +      // ftW (int8)
      l1 * 2 +                // ftB (int16)
      numFeat * 2 +           // psqtW (int16)
      h1 * 2 * l1 * denseElBytes + // w1
      h1 * 4 +                // b1 (int32)
      h2 * h1 * denseElBytes + // w2
      h2 * 4 +                // b2 (int32)
      h2 * denseElBytes +     // we
      1 * 4 +                 // be (int32)
      3 * h2 * denseElBytes + // ww
      3 * 4;                  // bw (int32)

    if (expectedPayloadSize !== payloadLen) {
      throw new Error(
        `CHNN payload structure mismatch: expected ${expectedPayloadSize} bytes for dimensions, got ${payloadLen}`
      );
    }

    const sliceTyped = (TypedArr, count) => {
      const out = new TypedArr(count);
      const bpe = TypedArr.BYTES_PER_ELEMENT;
      if (TypedArr === Int8Array) {
        for (let i = 0; i < count; i++) out[i] = dv.getInt8(off + i);
      } else if (TypedArr === Int16Array) {
        for (let i = 0; i < count; i++) out[i] = dv.getInt16(off + i * 2, true);
      } else {
        for (let i = 0; i < count; i++) out[i] = dv.getInt32(off + i * 4, true);
      }
      off += count * bpe;
      return out;
    };

    const DType = denseBits === 8 ? Int8Array : Int16Array;
    const ftW = sliceTyped(Int8Array, numFeat * l1);
    const ftB = sliceTyped(Int16Array, l1);
    const psqtW = sliceTyped(Int16Array, numFeat);
    const w1 = sliceTyped(DType, h1 * 2 * l1);
    const b1 = sliceTyped(Int32Array, h1);
    const w2 = sliceTyped(DType, h2 * h1);
    const b2 = sliceTyped(Int32Array, h2);
    const we = sliceTyped(DType, h2);
    const be = sliceTyped(Int32Array, 1);
    const ww = sliceTyped(DType, 3 * h2);
    const bw = sliceTyped(Int32Array, 3);

    if (off !== HEADER_SIZE + payloadLen) {
      throw new Error(`CHNN unconsumed trailing payload bytes at offset ${off}`);
    }

    const modelHash = options.skipHash ? (options.expectedHash || null) : sha256Hex(u8);
    if (options.expectedHash && modelHash && modelHash.toLowerCase() !== String(options.expectedHash).toLowerCase()) {
      throw new Error(`CHNN SHA-256 mismatch: expected ${options.expectedHash}, got ${modelHash}`);
    }

    const modelVersion = `CHNN-v${ver}-L${l1}-H${h1}x${h2}-i${denseBits}`;

    const weights = Object.freeze({
      magic,
      version: ver,
      modelVersion,
      modelHash,
      fileSizeBytes: totalBytes,
      payloadLen,
      payloadCrc32: `0x${expectedPayloadCrc.toString(16).padStart(8, '0')}`,
      fileCrc32: `0x${expectedFileCrc.toString(16).padStart(8, '0')}`,
      l1,
      h1,
      h2,
      numFeat,
      denseBits,
      ftScale,
      psqtScale,
      s1,
      s2,
      se,
      sw,
      ftW,
      ftB,
      psqtW,
      w1,
      b1,
      w2,
      b2,
      we,
      be,
      ww,
      bw,
    });

    const evaluator = createEvaluator(weights);
    return {
      ...weights,
      header: evaluator.header,
      encodeStateFeatures: evaluator.encodeStateFeatures,
      inferFeatureArrays: evaluator.inferFeatureArrays,
      evaluateState: evaluator.evaluateState,
      evaluateFEN: evaluator.evaluateFEN,
      evaluateBatch: evaluator.evaluateBatch,
    };
  }

  /**
   * Create a zero-allocation evaluation context around parsed CHNN weights.
   * Safe for repeated calls inside tight search loops (single-threaded per worker).
   */
  function createEvaluator(model) {
    const { l1, h1, h2, numFeat, ftW, ftB, psqtW, w1, b1, w2, b2, we, be, ww, bw, s1, s2, se, sw, ftScale, psqtScale } = model;

    // Preallocated scratch buffers (zero heap allocation inside evaluateState)
    const xQ = new Int32Array(2 * l1);
    const h1Q = new Int32Array(h1);
    const h2Q = new Int32Array(h2);
    const wFeatsBuf = new Int32Array(MAX_BOARD_FEATURES);
    const bFeatsBuf = new Int32Array(MAX_BOARD_FEATURES);

    function encodeIntoScratch(state) {
      const board = state.board;
      const wKing = chess.findKing(board, 'w');
      const bKing = chess.findKing(board, 'b');
      if (!wKing || !bKing) {
        throw new Error('Cannot encode HalfKP features: board missing white or black king');
      }

      const wKr = wKing[0];
      const wKcRaw = wKing[1];
      const wMirror = wKcRaw >= 4;
      const wKc = wMirror ? (7 - wKcRaw) : wKcRaw;
      const wBase = (wKr * 4 + wKc) * 640;

      const bKr = 7 - bKing[0];
      const bKcRaw = bKing[1];
      const bMirror = bKcRaw >= 4;
      const bKc = bMirror ? (7 - bKcRaw) : bKcRaw;
      const bBase = (bKr * 4 + bKc) * 640;

      let wLen = 0;
      let bLen = 0;

      for (let r = 0; r < 8; r++) {
        const row = board[r];
        const vrW = r * 8;
        const vrB = (7 - r) * 8;
        for (let c = 0; c < 8; c++) {
          const ch = row[c];
          if (!ch || ch === 'K' || ch === 'k') continue;
          const code = ch.charCodeAt(0);
          const ptypeW = code < 128 ? WHITE_POV_PTYPE[code] : -1;
          const ptypeB = code < 128 ? BLACK_POV_PTYPE[code] : -1;
          if (ptypeW < 0 || ptypeB < 0) continue;

          const vcW = wMirror ? (7 - c) : c;
          const vcB = bMirror ? (7 - c) : c;
          wFeatsBuf[wLen++] = wBase + (vrW + vcW) * 10 + ptypeW;
          bFeatsBuf[bLen++] = bBase + (vrB + vcB) * 10 + ptypeB;
        }
      }

      const cast = state.castling || '-';
      if (cast !== '-') {
        if (cast.indexOf('K') !== -1) {
          wFeatsBuf[wLen++] = NUM_HALFKP_FEATURES + 0;
          bFeatsBuf[bLen++] = NUM_HALFKP_FEATURES + 2;
        }
        if (cast.indexOf('Q') !== -1) {
          wFeatsBuf[wLen++] = NUM_HALFKP_FEATURES + 1;
          bFeatsBuf[bLen++] = NUM_HALFKP_FEATURES + 3;
        }
        if (cast.indexOf('k') !== -1) {
          wFeatsBuf[wLen++] = NUM_HALFKP_FEATURES + 2;
          bFeatsBuf[bLen++] = NUM_HALFKP_FEATURES + 0;
        }
        if (cast.indexOf('q') !== -1) {
          wFeatsBuf[wLen++] = NUM_HALFKP_FEATURES + 3;
          bFeatsBuf[bLen++] = NUM_HALFKP_FEATURES + 1;
        }
      }

      return state.turn === 'w'
        ? { stm: wFeatsBuf, stmLen: wLen, nstm: bFeatsBuf, nstmLen: bLen }
        : { stm: bFeatsBuf, stmLen: bLen, nstm: wFeatsBuf, nstmLen: wLen };
    }

    function encodeStateFeatures(stateOrFen) {
      const state = typeof stateOrFen === 'string' ? chess.parseFEN(stateOrFen) : stateOrFen;
      if (!state) throw new Error('Invalid FEN or board state');
      const { stm, stmLen, nstm, nstmLen } = encodeIntoScratch(state);
      const stmArr = Array.from(stm.subarray(0, stmLen)).sort((a, b) => a - b);
      const nstmArr = Array.from(nstm.subarray(0, nstmLen)).sort((a, b) => a - b);
      return { stm: stmArr, nstm: nstmArr };
    }

    function computeFromBuffers(stmFeats, stmLen, nstmFeats, nstmLen) {
      let psqtDiff = 0;

      // STM perspective accumulator -> xQ[0 .. l1-1]
      for (let j = 0; j < l1; j++) xQ[j] = ftB[j];
      for (let i = 0; i < stmLen; i++) {
        const f = stmFeats[i];
        if (f < 0 || f >= numFeat) continue;
        psqtDiff += psqtW[f];
        const base = f * l1;
        for (let j = 0; j < l1; j++) xQ[j] += ftW[base + j];
      }
      for (let j = 0; j < l1; j++) {
        const v = xQ[j];
        xQ[j] = v < 0 ? 0 : (v > 127 ? 127 : v);
      }

      // NSTM perspective accumulator -> xQ[l1 .. 2*l1-1]
      for (let j = 0; j < l1; j++) xQ[l1 + j] = ftB[j];
      for (let i = 0; i < nstmLen; i++) {
        const f = nstmFeats[i];
        if (f < 0 || f >= numFeat) continue;
        psqtDiff -= psqtW[f];
        const base = f * l1;
        for (let j = 0; j < l1; j++) xQ[l1 + j] += ftW[base + j];
      }
      for (let j = 0; j < l1; j++) {
        const v = xQ[l1 + j];
        xQ[l1 + j] = v < 0 ? 0 : (v > 127 ? 127 : v);
      }

      // Dense layer 1: [2*l1] -> [h1]
      const in1 = 2 * l1;
      for (let i = 0; i < h1; i++) {
        let acc = b1[i];
        const base = i * in1;
        for (let j = 0; j < in1; j++) acc += xQ[j] * w1[base + j];
        const s = roundHalfToEven(acc / s1);
        h1Q[i] = s < 0 ? 0 : (s > 127 ? 127 : s);
      }

      // Dense layer 2: [h1] -> [h2]
      for (let i = 0; i < h2; i++) {
        let acc = b2[i];
        const base = i * h1;
        for (let j = 0; j < h1; j++) acc += h1Q[j] * w2[base + j];
        const s = roundHalfToEven(acc / s2);
        h2Q[i] = s < 0 ? 0 : (s > 127 ? 127 : s);
      }

      // Eval head
      let accE = be[0];
      for (let j = 0; j < h2; j++) accE += h2Q[j] * we[j];
      const posCp = (accE / (ftScale * se)) * 100.0;
      const psqtCp = 0.5 * (psqtDiff / psqtScale) * 100.0;
      const evalCp = posCp + psqtCp;

      // WDL head
      let accW0 = bw[0];
      let accW1 = bw[1];
      let accW2 = bw[2];
      const baseW1 = h2;
      const baseW2 = 2 * h2;
      for (let j = 0; j < h2; j++) {
        const h = h2Q[j];
        accW0 += h * ww[j];
        accW1 += h * ww[baseW1 + j];
        accW2 += h * ww[baseW2 + j];
      }
      const invW = 1.0 / (ftScale * sw);
      const l0 = accW0 * invW;
      const l1Log = accW1 * invW;
      const l2Log = accW2 * invW;

      // Stable softmax
      const mx = l0 > l1Log ? (l0 > l2Log ? l0 : l2Log) : (l1Log > l2Log ? l1Log : l2Log);
      const e0 = Math.exp(l0 - mx);
      const e1 = Math.exp(l1Log - mx);
      const e2 = Math.exp(l2Log - mx);
      const sum = e0 + e1 + e2;
      const win = e0 / sum;
      const draw = e1 / sum;
      const loss = e2 / sum;
      const winProbability = win + 0.5 * draw;

      return {
        evalCp,
        posCp,
        psqtCp,
        wdlLogits: [l0, l1Log, l2Log],
        wdl: { win, draw, loss },
        winProbability,
      };
    }

    function inferFeatureArrays(stmFeats, nstmFeats) {
      return computeFromBuffers(stmFeats, stmFeats.length, nstmFeats, nstmFeats.length);
    }

    function evaluateState(state) {
      if (!state || !state.board) {
        throw new Error('evaluateState requires a parsed board state');
      }
      const enc = encodeIntoScratch(state);
      return computeFromBuffers(enc.stm, enc.stmLen, enc.nstm, enc.nstmLen);
    }

    function evaluateFEN(fen) {
      const check = chess.validateStrictFEN(fen);
      if (!check.ok) {
        throw new Error(`Invalid FEN for neural evaluation: ${check.error}`);
      }
      return evaluateState(check.state);
    }

    function evaluateBatch(items) {
      if (!Array.isArray(items)) {
        throw new Error('evaluateBatch requires an array of FEN strings or board states');
      }
      const out = new Array(items.length);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        out[i] = typeof item === 'string' ? evaluateFEN(item) : evaluateState(item);
      }
      return out;
    }

    return {
      header: Object.freeze({
        magic: model.magic,
        version: model.version,
        modelVersion: model.modelVersion,
        modelHash: model.modelHash,
        l1: model.l1,
        h1: model.h1,
        h2: model.h2,
        numFeat: model.numFeat,
        denseBits: model.denseBits,
        payloadLen: model.payloadLen,
        ftScale: model.ftScale,
        psqtScale: model.psqtScale,
        payloadCrc32: model.payloadCrc32,
        fileCrc32: model.fileCrc32,
        fileSizeBytes: model.fileSizeBytes,
      }),
      encodeStateFeatures,
      inferFeatureArrays,
      evaluateState,
      evaluateFEN,
      evaluateBatch,
    };
  }

  /**
   * Node.js convenience loader for tests and local benchmarks.
   */
  function loadModelFromFile(filePath, options = {}) {
    if (typeof require !== 'function') {
      throw new Error('loadModelFromFile is only available in Node.js; use loadModelFromBuffer in browsers/Workers');
    }
    const fs = require('fs');
    const buf = fs.readFileSync(filePath);
    return loadModelFromBuffer(buf, options);
  }

  const api = {
    HEADER_SIZE,
    DENSE_SCALES_SIZE,
    TRAILER_CRC_SIZE,
    NUM_HALFKP_FEATURES,
    NUM_CASTLING_FEATURES,
    EXPECTED_NUM_FEATURES,
    crc32,
    sha256Hex,
    roundHalfToEven,
    loadModelFromBuffer,
    loadModelFromFile,
    createEvaluator,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  const ns = (global.__chessio = global.__chessio || { modules: {} });
  ns.neuralInference = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
