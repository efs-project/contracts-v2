// SPDX-License-Identifier: MIT
// The textbook NFC of UAX #15, for the generator's own use: where the expected answers of nfc-vectors.json come from
// when Unicode's conformance file does not give them. It is NOT the chain's check and shares no code or table with
// it (tools/unicode/nfc-chain.mjs reads the three packed tables of NfcTables.sol; this reads the plain data of
// fold.json): full canonical decomposition, canonical ordering, canonical composition, and the Hangul arithmetic of
// Unicode chapter 3.12. Never String.prototype.normalize: the JS engine's Unicode version is not the pin.
//
// Its DATA is not independent of the generator: the fields of fold.json are parsed from the Unicode files by the same
// derive.mjs helpers that parse them for the chain's tables, so a parsing mistake would be in both. The conformance
// run below is what would show it.
//
// The generator trusts it only after `conformance` has passed: every row of NormalizationTest.txt, all ten NFC and
// NFD invariants the file's header states.

const SBASE = 0xac00, LBASE = 0x1100, VBASE = 0x1161, TBASE = 0x11a7;
const LCOUNT = 19, VCOUNT = 21, TCOUNT = 28, NCOUNT = VCOUNT * TCOUNT, SCOUNT = LCOUNT * NCOUNT;
const isSyllable = (c) => c >= SBASE && c < SBASE + SCOUNT;

/** `decomposition`: [[scalar, [fully expanded canonical mapping]]...]; `ccc`: [[lo, hi, class]...] sorted, non-zero
 *  classes only; `composition`: [[first, second, primary composite]...] (the fields of fold.json). */
export function makeReferenceNfc({ decomposition, ccc, composition }) {
  const dec = new Map(decomposition);
  const comp = new Map(composition.map(([a, b, x]) => [a * 0x200000 + b, x]));
  const cccOf = (c) => {
    let lo = 0, hi = ccc.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ccc[mid][0] > c) hi = mid;
      else lo = mid + 1;
    }
    return lo > 0 && c <= ccc[lo - 1][1] ? ccc[lo - 1][2] : 0;
  };
  const decomposeOne = (c) => {
    if (!isSyllable(c)) return dec.get(c) ?? [c];
    const s = c - SBASE;
    const out = [LBASE + Math.floor(s / NCOUNT), VBASE + Math.floor((s % NCOUNT) / TCOUNT)];
    if (s % TCOUNT) out.push(TBASE + (s % TCOUNT));
    return out;
  };
  const compose2 = (a, b) => {
    if (a >= LBASE && a < LBASE + LCOUNT && b >= VBASE && b < VBASE + VCOUNT) return SBASE + ((a - LBASE) * VCOUNT + (b - VBASE)) * TCOUNT;
    if (isSyllable(a) && (a - SBASE) % TCOUNT === 0 && b > TBASE && b < TBASE + TCOUNT) return a + (b - TBASE);
    return comp.get(a * 0x200000 + b);
  };
  /** NFD: decompose, then move each non-starter left past non-starters of a greater class (a stable sort). */
  function nfd(cps) {
    const out = cps.flatMap(decomposeOne);
    for (let i = 1; i < out.length; i++) {
      const cc = cccOf(out[i]);
      if (cc === 0) continue;
      let j = i;
      while (j > 0 && cccOf(out[j - 1]) > cc) {
        [out[j - 1], out[j]] = [out[j], out[j - 1]];
        j--;
      }
    }
    return out;
  }
  /** NFC: NFD, then compose each scalar with the last starter when nothing between them blocks it. */
  function nfc(cps) {
    const out = [];
    let starter = -1;
    let lastClass = 0;
    for (const c of nfd(cps)) {
      const cc = cccOf(c);
      if (starter >= 0 && (out.length - 1 === starter || (lastClass !== 0 && lastClass < cc))) {
        const x = compose2(out[starter], c);
        if (x !== undefined) {
          out[starter] = x;
          continue;
        }
      }
      if (cc === 0) starter = out.length;
      lastClass = cc;
      out.push(c);
    }
    return out;
  }
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  /** Is `cps` its own NFC? */
  const isNfc = (cps) => same(nfc(cps), cps);
  /** The rows of NormalizationTest.txt ({ cols: [c1..c5] }) on which an invariant of the file's header fails:
   *  c2 == NFC(c1) == NFC(c2) == NFC(c3), c4 == NFC(c4) == NFC(c5), c3 == NFD(c1) == NFD(c2) == NFD(c3),
   *  c5 == NFD(c4) == NFD(c5). Empty when the reference conforms. */
  function conformance(rows) {
    const bad = [];
    for (const r of rows) {
      const [c1, c2, c3, c4, c5] = r.cols;
      const okNfc = [[c1, c2], [c2, c2], [c3, c2], [c4, c4], [c5, c4]].every(([x, want]) => same(nfc(x), want));
      const okNfd = [[c1, c3], [c2, c3], [c3, c3], [c4, c5], [c5, c5]].every(([x, want]) => same(nfd(x), want));
      if (!okNfc || !okNfd) bad.push(r);
    }
    return bad;
  }
  return { nfd, nfc, isNfc, conformance };
}
