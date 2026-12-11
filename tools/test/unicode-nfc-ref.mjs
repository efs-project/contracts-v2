// SPDX-License-Identifier: MIT
// Test-only reference implementations for tools/test/unicode-tables.test.mjs (not SDK code, never shipped):
//   - makeFold(fold.json): NFC and toNFKC_Casefold built ONLY from fold.json (decomposition, ccc, composition) and the
//     Hangul arithmetic of Unicode chapter 3.12. Never String.prototype.normalize or toLowerCase.
//   - makeNfcCheck(nfc-check.json): isNfcSimple, the two-rule check (adjacent non-starters in order; no unblocked
//     composition with the last starter), and isNfcExact, which adds the trailing-class rule and recomputes the
//     few segments it cannot decide from the fallback decompositions. Both use ONLY nfc-check.json and Hangul.

const SBASE = 0xac00, LBASE = 0x1100, VBASE = 0x1161, TBASE = 0x11a7;
const LCOUNT = 19, VCOUNT = 21, TCOUNT = 28, NCOUNT = VCOUNT * TCOUNT, SCOUNT = LCOUNT * NCOUNT;
const isS = (c) => c >= SBASE && c < SBASE + SCOUNT;

function hangulDecompose(c) {
  const s = c - SBASE;
  const out = [LBASE + Math.floor(s / NCOUNT), VBASE + Math.floor((s % NCOUNT) / TCOUNT)];
  if (s % TCOUNT) out.push(TBASE + (s % TCOUNT));
  return out;
}
function hangulCompose(a, b) {
  if (a >= LBASE && a < LBASE + LCOUNT && b >= VBASE && b < VBASE + VCOUNT) {
    return SBASE + ((a - LBASE) * VCOUNT + (b - VBASE)) * TCOUNT;
  }
  if (isS(a) && (a - SBASE) % TCOUNT === 0 && b > TBASE && b < TBASE + TCOUNT) return a + (b - TBASE);
  return undefined;
}

/** A class lookup over [lo, hi, class] rows (binary search). */
function classTable(rows) {
  return (c) => {
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid][0] > c) hi = mid;
      else lo = mid + 1;
    }
    return lo > 0 && c <= rows[lo - 1][1] ? rows[lo - 1][2] : 0;
  };
}

function machinery(cccOf, pairs) {
  const comp = new Map(pairs.map(([a, b, x]) => [a * 0x200000 + b, x]));
  const compose2 = (a, b) => hangulCompose(a, b) ?? comp.get(a * 0x200000 + b);
  const reorder = (cps) => {
    const out = cps.slice();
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
  };
  const compose = (cps) => {
    const out = [];
    let starter = -1;
    let lastClass = 0;
    for (const c of cps) {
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
  };
  return { compose2, reorder, compose };
}

export function makeFold(fold) {
  const cf = new Map();
  for (const r of fold.nfkcCasefold) {
    const [lo, hi, m, step] = r;
    if (r.length === 4) for (let c = lo; c <= hi; c += step) cf.set(c, [m[0] + (c - lo)]);
    else for (let c = lo; c <= hi; c++) cf.set(c, m);
  }
  const dec = new Map(fold.decomposition);
  const cccOf = classTable(fold.ccc);
  const { reorder, compose } = machinery(cccOf, fold.composition);
  const decompose = (cps) => cps.flatMap((c) => (isS(c) ? hangulDecompose(c) : dec.get(c) ?? [c]));
  const nfd = (cps) => reorder(decompose(cps));
  const nfc = (cps) => compose(nfd(cps));
  // UAX #44: map each scalar of X as typed to its NFKC_Casefold value, then normalize the result to NFC (not NFD
  // first: U+1FB3 U+0301 gives U+03B1 U+03AF this way, U+03AC U+03B9 the other way)
  const nfkcCasefold = (cps) => nfc(cps.flatMap((c) => cf.get(c) ?? [c]));
  return { nfd, nfc, nfkcCasefold, foldOf: (c) => cf.get(c) ?? [c], cccOf };
}

export function makeNfcCheck(j) {
  const cccOf = classTable(j.ccc);
  const { compose2, reorder, compose } = machinery(cccOf, j.composition);
  const tccc = new Map(j.tccc);
  const fallback = new Map(j.fallbackDecomposition);
  const maybeStart = new Set(j.admittedDecompositionStartingWithMaybeStarter);
  const trail = (c) => tccc.get(c) ?? cccOf(c);

  /** The two-rule check: wrong order of adjacent non-starters, or a scalar that composes with the last starter and
   *  is not blocked. Not exact (see makeNfcCheck's header). */
  function isNfcSimple(s) {
    let starter = -1;
    let prev = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      const cc = cccOf(c);
      if (cc !== 0 && prev > cc) return false;
      if (starter >= 0 && (i === starter + 1 || (prev !== 0 && prev < cc)) && compose2(s[starter], c) !== undefined) return false;
      if (cc === 0) starter = i;
      prev = cc;
    }
    return true;
  }

  /** NFC of a short segment, decomposing only the fallback code points (every other admitted scalar is its own
   *  decomposition for this purpose: it is NFC and composes only through the pair table). */
  const segmentNfc = (seg) => compose(reorder(seg.flatMap((c) => fallback.get(c) ?? [c])));

  /** Exact: the two rules, plus a recomputed segment wherever a mark follows a scalar whose decomposition ends in a
   *  higher class, or a scalar whose decomposition starts with a composing starter follows a starter. */
  function isNfcExact(s) {
    let starter = -1;
    let prev = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      const cc = cccOf(c);
      const reordered = cc !== 0 && i > 0 && trail(s[i - 1]) > cc;
      const joined = maybeStart.has(c) && starter >= 0;
      if (reordered || joined) {
        const a = starter >= 0 ? starter : i;
        let b = i + 1;
        while (b < s.length && cccOf(s[b]) !== 0) b++;
        const seg = s.slice(a, b);
        const n = segmentNfc(seg);
        if (n.length !== seg.length || n.some((x, k) => x !== seg[k])) return false;
      }
      if (cc !== 0 && prev > cc) return false;
      if (starter >= 0 && (i === starter + 1 || (prev !== 0 && prev < cc)) && compose2(s[starter], c) !== undefined) return false;
      if (cc === 0) starter = i;
      prev = cc;
    }
    return true;
  }
  return { isNfcSimple, isNfcExact };
}
