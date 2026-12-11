// SPDX-License-Identifier: MIT
// Range helpers for the word-table generator: maximal runs of a predicate or of equal values, and the hex formats.

/** Merged maximal sorted runs [lo, hi] of code points in [from, to] where `pred(c)` holds. */
export function rangesOf(pred, from = 0x80, to = 0x10ffff) {
  const out = [];
  let start = -1;
  for (let c = from; c <= to; c++) {
    if (pred(c)) {
      if (start < 0) start = c;
    } else if (start >= 0) {
      out.push([start, c - 1]);
      start = -1;
    }
  }
  if (start >= 0) out.push([start, to]);
  return out;
}

/** Maximal runs [lo, hi, value] of equal non-zero `value(c)` in [from, to]: a run is split wherever the value
 *  changes, and code points whose value is 0 are left out. */
export function valueRuns(value, from = 0x80, to = 0x10ffff) {
  const out = [];
  let start = -1;
  let cur = 0;
  for (let c = from; c <= to + 1; c++) {
    const v = c <= to ? value(c) : 0;
    if (v !== cur) {
      if (cur !== 0) out.push([start, c - 1, cur]);
      start = c;
      cur = v;
    }
  }
  return out;
}

/** A Set-like membership test over sorted disjoint ranges, by binary search. */
export function inRanges(ranges, c) {
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid][0] > c) hi = mid;
    else lo = mid + 1;
  }
  return lo > 0 && c <= ranges[lo - 1][1];
}

/** `{:04X}` in Python: uppercase hex, at least four digits. */
export const hex4 = (c) => c.toString(16).toUpperCase().padStart(4, "0");

/** The SDK's table text format: one `lo hi` pair per line. */
export const tableText = (ranges) => ranges.map(([a, b]) => `${hex4(a)} ${hex4(b)}\n`).join("");

/** The scalars of a string (code points; a lone surrogate is kept as its code unit). */
export const scalars = (s) => Array.from(s, (ch) => ch.codePointAt(0));

/** UTF-8 of a scalar array as lowercase hex. */
export const utf8Hex = (cps) => Buffer.from(String.fromCodePoint(...cps), "utf8").toString("hex");

/** A seeded 32-bit generator (mulberry32): the same seed gives the same sequence on every machine. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
