// SPDX-License-Identifier: MIT
// The JS twin of the chain's exact "this word is already NFC" check. It reads ONLY the three packed tables of
// NfcTables.sol (tables.json `nfc`: props, pairs, byComposite, each `0x` + hex) and the Hangul arithmetic of Unicode
// chapter 3.12, decodes them as the contract does (big-endian fixed-width entries) and looks them up by binary
// search. No other Unicode data, never String.prototype.normalize. The algorithm is the coordinator's specification
// (tools/unicode/README.md, "The NFC check"), step for step, so a Solidity port can be read against it line by line.
//
//   PROPS        9 bytes an entry: lo (3) | hi (3) | ccc (1) | trail (1) | flags (1), sorted, disjoint; a scalar in no
//                entry has (0, 0, 0). flags bit 0: NFC_Quick_Check=Maybe; bit 1: its decomposition starts with a
//                starter that can compose with the starter before it.
//   PAIRS        9 bytes an entry: first (3) | second (3) | composite (3), sorted by (first, second).
//   BY_COMPOSITE 2 bytes an entry: a big-endian index into PAIRS, sorted by the composite it names.

const SBASE = 0xac00, LBASE = 0x1100, VBASE = 0x1161, TBASE = 0x11a7;
const LCOUNT = 19, VCOUNT = 21, TCOUNT = 28, SCOUNT = LCOUNT * VCOUNT * TCOUNT;

function unhex(name, h, width) {
  if (typeof h !== "string" || !/^0x([0-9a-f]{2})*$/.test(h)) throw new Error(`${name}: not 0x-prefixed lowercase hex`);
  const b = Buffer.from(h.slice(2), "hex");
  if (b.length % width !== 0) throw new Error(`${name}: ${b.length} bytes, not a multiple of ${width}`);
  return b;
}
const u24 = (b, o) => (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];

export function makeChainNfc({ props, pairs, byComposite }) {
  const P = unhex("props", props, 9);
  const Q = unhex("pairs", pairs, 9);
  const B = unhex("byComposite", byComposite, 2);
  const nP = P.length / 9;
  const nQ = Q.length / 9;
  const nB = B.length / 2;
  if (nB !== nQ) throw new Error(`byComposite has ${nB} entries, pairs ${nQ}`);

  /** (ccc, trail, flags) of the PROPS entry covering c, else (0, 0, 0): the last entry with lo <= c, if c <= hi. */
  function propsOf(c) {
    let lo = 0, hi = nP;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (u24(P, mid * 9) > c) hi = mid;
      else lo = mid + 1;
    }
    if (lo === 0) return [0, 0, 0];
    const o = (lo - 1) * 9;
    if (c > u24(P, o + 3)) return [0, 0, 0];
    return [P[o + 6], P[o + 7], P[o + 8]];
  }
  const cccOf = (c) => propsOf(c)[0];

  /** The composite of the PAIRS entry (a, c), or -1. */
  function pairComposite(a, c) {
    let lo = 0, hi = nQ;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const o = mid * 9;
      const f = u24(Q, o), s = u24(Q, o + 3);
      if (f === a && s === c) return u24(Q, o + 6);
      if (f < a || (f === a && s < c)) lo = mid + 1;
      else hi = mid;
    }
    return -1;
  }

  /** The PAIRS index whose composite is x (through BY_COMPOSITE), or -1. */
  function pairOf(x) {
    let lo = 0, hi = nB;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const idx = (B[mid * 2] << 8) | B[mid * 2 + 1];
      const comp = u24(Q, idx * 9 + 6);
      if (comp === x) return idx;
      if (comp < x) lo = mid + 1;
      else hi = mid;
    }
    return -1;
  }

  /** The Hangul composite of (a, c), or -1: L + V, or LV + T. */
  function hangul(a, c) {
    if (a >= LBASE && a < LBASE + LCOUNT && c >= VBASE && c < VBASE + VCOUNT) {
      return SBASE + ((a - LBASE) * VCOUNT + (c - VBASE)) * TCOUNT;
    }
    if (a >= SBASE && a < SBASE + SCOUNT && (a - SBASE) % TCOUNT === 0 && c > TBASE && c < TBASE + TCOUNT) {
      return a + (c - TBASE);
    }
    return -1;
  }
  const compose2 = (a, c) => {
    const h = hangul(a, c);
    return h >= 0 ? h : pairComposite(a, c);
  };

  /** Canonical decomposition through PAIRS only (Hangul syllables are left whole). */
  function decompose(x, out) {
    const idx = pairOf(x);
    if (idx < 0) {
      out.push(x);
      return;
    }
    decompose(u24(Q, idx * 9), out);
    out.push(u24(Q, idx * 9 + 3));
  }

  /** NFC of a segment: decompose, stable insertion sort by ccc (a non-starter moves left past greater classes, never
   *  past a starter), then UAX #15 canonical composition. */
  function nfcOf(seg) {
    const d = [];
    for (const x of seg) decompose(x, d);
    const cls = d.map(cccOf);
    for (let i = 1; i < d.length; i++) {
      const cc = cls[i];
      if (cc === 0) continue;
      let j = i;
      while (j > 0 && cls[j - 1] > cc) {
        [d[j - 1], d[j]] = [d[j], d[j - 1]];
        [cls[j - 1], cls[j]] = [cls[j], cls[j - 1]];
        j--;
      }
    }
    const out = [];
    let starterPos = -1;
    let lastClass = 0;
    for (let i = 0; i < d.length; i++) {
      const c = d[i];
      const cc = cls[i];
      if (starterPos >= 0) {
        const adjacent = out.length - 1 === starterPos;
        const unblocked = adjacent || (lastClass !== 0 && lastClass < cc);
        if (unblocked) {
          const x = compose2(out[starterPos], c);
          if (x >= 0) {
            out[starterPos] = x;
            continue; // drop c; lastClass unchanged
          }
        }
      }
      if (cc === 0) starterPos = out.length;
      lastClass = cc;
      out.push(c);
    }
    return out;
  }

  /** Whether the scalars s are already NFC. */
  function isNfc(s) {
    const n = s.length;
    let starter = -1; // -1: none
    let starterAt = 0;
    let prevCc = 0;
    let prevTrail = 0;
    for (let i = 0; i < n; i++) {
      const c = s[i];
      const [cc, tr, fl] = propsOf(c);
      if (cc !== 0 && prevCc > cc) return false;
      if ((cc !== 0 && i > 0 && prevCc === 0 && prevTrail > cc) || ((fl & 2) !== 0 && starter !== -1)) {
        // always starterAt: each condition above implies a starter was seen (the first needs the scalar before i
        // to have class 0, and that scalar became the starter). `: i` is kept, as in TopicNfc.sol, so the segment
        // starts at this scalar and not at index 0 if the conditions are ever changed
        const a = starter !== -1 ? starterAt : i;
        let b = i + 1;
        while (b < n && cccOf(s[b]) !== 0) {
          if (cccOf(s[b]) < cccOf(s[b - 1]) && cccOf(s[b - 1]) !== 0) return false;
          b++;
        }
        const seg = s.slice(a, b);
        const got = nfcOf(seg);
        if (got.length !== seg.length || got.some((x, k) => x !== seg[k])) return false;
      }
      if (starter !== -1 && (prevCc === 0 || prevCc < cc)) {
        if (hangul(starter, c) >= 0) return false;
        if ((fl & 1) !== 0 && pairComposite(starter, c) >= 0) return false;
      }
      if (cc === 0) {
        starter = c;
        starterAt = i;
      }
      prevCc = cc;
      prevTrail = tr;
    }
    return true;
  }

  return { isNfc, nfcOf, propsOf, pairComposite, pairOf, counts: { props: nP, pairs: nQ, byComposite: nB } };
}
