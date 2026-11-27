// A faster drop-in for makefun-diff 1.0.0: run(input) returns exactly makefun-diff 1.0.0's
// patch of { old, new } as one JSON string, for every input.
//
// The rule, as the house baseline's index.js states it: a text is cut after every "\n" (the
// only separator; a "\r" is part of its line) and a last line with no "\n" is a line too; the
// common prefix of lines is kept, then the common suffix of the lines left; between them
// Myers's greedy search from the first lines, keeping on each diagonal the path reaching
// furthest into the old text and, when a deletion and an insertion reach the same point, the
// deletion's, never moving past either text's end, pruning no edge diagonal, and following
// every run of lines equal in both as far as it goes; the first path to reach both ends is
// the script. The patch is "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", then
// each hunk "@ os ol ns nl" with one line per line it covers ("="/" kept, "-" deleted,
// "+" inserted); each run of changes lists its deletions before its insertions and shows up
// to 3 kept lines before and after it, and two runs at most 6 kept lines apart share a hunk.
// A line that ends its text with no newline is written with one and followed by a "%" line.
// Identical texts are the first line alone.
//
// How this is faster than the reference: the reference compares line strings and allocates
// a path object (with a linked list of components) per (d, k) step of the search. Here the
// lines are interned once to integer ids (one Map, shared by both texts, so equal lines get
// the same id and every comparison is an integer compare), the search runs on Int32Arrays,
// and the furthest point of every (d, k) is kept in one flat typed array (V_d[k] at
// index d*d + k + d, stored as x + 2 with 0 meaning "no path", so the history the
// backtrack needs costs two bytes a step and the search itself stays a tight loop over
// cache-hot arrays). Nothing is cached from one case to the next: every run(input) call
// interns its own texts from scratch.

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * A text's lines, each with its "\n" (the last one without, when the text does not end in
 * one), and their interned ids. `lines` and `ids` are filled in place; `map` is shared by
 * both texts of one case so equal lines share an id.
 */
function tokenizeIntern(text, map, lines, ids) {
  let start = 0;
  const len = text.length;
  while (start < len) {
    const idx = text.indexOf('\n', start);
    let line;
    if (idx === -1) {
      line = text.slice(start);
      start = len;
    } else {
      line = text.slice(start, idx + 1);
      start = idx + 1;
    }
    lines.push(line);
    let id = map.get(line);
    if (id === undefined) {
      id = map.size;
      map.set(line, id);
    }
    ids.push(id);
  }
}

/**
 * Myers's greedy search over the interned id arrays A (old, length n) and B (new,
 * length m), after the common prefix and suffix have been trimmed away. Returns the edit
 * distance D, the final diagonal kf, and the flat history `vs` of every diagonal's
 * furthest point: vs[d*d + k + d] is V_d[k] + 2, or 0 when diagonal k holds no path at d.
 * The search is the reference's, step for step: for d = 0, 1, 2, ... and each diagonal
 * k = -d .. d in steps of 2, the furthest point is one old line past the (d-1)-point on
 * k - 1 (a deletion) or one new line past the (d-1)-point on k + 1 (an insertion),
 * whichever lies further into the old text, and the deletion when both reach one point;
 * a move past the end of either text is no candidate; no edge diagonal is pruned; from
 * that point the path follows every run of lines equal in both as far as it goes. The
 * first (d, k) to reach the ends of both texts ends the search.
 */
function myers(A, B) {
  const n = A.length;
  const m = B.length;
  // x + 2 fits in 16 bits while the longer text has at most 65534 lines; wider texts
  // fall back to 32-bit storage, the same layout.
  const Ctor = Math.max(n, m) <= 65534 ? Uint16Array : Int32Array;
  let cap = 1 << 20;
  let vs = new Ctor(cap);
  const ensure = (need) => {
    if (need <= cap) return;
    let next = cap;
    while (next < need) next *= 2;
    const grown = new Ctor(next);
    grown.set(vs.subarray(0, cap));
    vs = grown;
    cap = next;
  };

  // d = 0: the snake from (-1, -1).
  let x = -1;
  let y = -1;
  while (x + 1 < n && y + 1 < m && A[x + 1] === B[y + 1]) {
    x++;
    y++;
  }
  ensure(1);
  vs[0] = x + 2;
  if (x + 1 >= n && y + 1 >= m) return { D: 0, kf: 0, vs };

  let D = 0;
  let kf = 0;
  outer: for (let d = 1; d <= n + m; d++) {
    ensure((d + 1) * (d + 1));
    const base = d * d;
    const prev = (d - 1) * (d - 1);
    // The (d-1)-point on k - 1, carried from the previous diagonal's read of k + 1:
    // at k, add is V_{d-1}[k+1], and at k + 2 that same slot is V_{d-1}[k+1] again.
    // For k = -d there is no diagonal -d - 1 at d - 1, so rem starts undefined.
    let rem = 0;
    let iAdd = prev; // index of V_{d-1}[k+1] at k = -d
    let iWrite = base; // index of V_d[k] at k = -d
    for (let k = -d; k <= d; k += 2) {
      const add = vs[iAdd];
      const canRemove = rem !== 0 && rem - 1 < n;
      const canAdd = add !== 0 && add - 2 - k < m;
      if (!canRemove && !canAdd) {
        vs[iWrite] = 0;
        rem = add;
        iAdd += 2;
        iWrite += 2;
        continue;
      }
      // The deletion's point is rem - 1 (its oldPos + 1); the insertion's is add - 2.
      const byDeletion = canRemove ? rem - 1 : -2;
      const byInsertion = canAdd ? add - 2 : -2;
      x = byDeletion >= byInsertion ? byDeletion : byInsertion;
      y = x - k;
      while (x + 1 < n && y + 1 < m && A[x + 1] === B[y + 1]) {
        x++;
        y++;
      }
      vs[iWrite] = x + 2;
      if (x + 1 >= n && y + 1 >= m) {
        D = d;
        kf = k;
        break outer;
      }
      rem = add;
      iAdd += 2;
      iWrite += 2;
    }
  }
  return { D, kf, vs };
}

/**
 * The edit script of the trimmed arrays, as runs [kind, count] in order, by walking the
 * search's history back from (D, kf). At (d, k) the step came from the deletion when the
 * (d-1)-point on k - 1 reaches at least as far into the old text as the (d-1)-point on
 * k + 1, else from the insertion; the snake after that step is the kept lines between
 * the edit's point and V_d[k]. (A backward walk on line equality alone would misplace
 * edits where a repeated line sits next to one: the history, not the equality run, says
 * where the snake the search actually followed began.)
 */
function backtrack(A, B, D, kf, vs) {
  const n = A.length;
  const m = B.length;
  const ops = []; // [kind, count], in reverse
  let d = D;
  let k = kf;
  let x = n - 1; // V_D[kf]: the search stopped at both ends
  while (d > 0) {
    const prev = (d - 1) * (d - 1);
    // V_{d-1}[k-1] (undefined at k = -d: that diagonal never held a path) and V_{d-1}[k+1].
    const pDel = k === -d ? 0 : vs[prev + k + d - 2];
    const pIns = vs[prev + k + d];
    const canRemove = pDel !== 0 && pDel - 1 < n;
    const canAdd = pIns !== 0 && pIns - 2 - k < m;
    const byDeletion = canRemove ? pDel - 1 : -2;
    const byInsertion = canAdd ? pIns - 2 : -2;
    if (byDeletion >= byInsertion) {
      const xPrev = pDel - 2;
      const keep = x - (xPrev + 1);
      if (keep > 0) ops.push([KEEP, keep]);
      ops.push([DELETE, 1]);
      x = xPrev;
      k = k - 1;
    } else {
      const xPrev = pIns - 2;
      const keep = x - xPrev;
      if (keep > 0) ops.push([KEEP, keep]);
      ops.push([INSERT, 1]);
      x = xPrev;
      k = k + 1;
    }
    d--;
  }
  // d = 0: the initial snake, from (-1, -1) to V_0[0].
  if (x + 1 > 0) ops.push([KEEP, x + 1]);
  ops.reverse();
  return ops;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function writtenPieces(out, op, line) {
  out.push(op, line);
  if (!line.endsWith('\n')) out.push('\n%\n');
}

/** make.fun's own patch of input.old into input.new. */
function diffPatch(oldText, newText) {
  const map = new Map();
  const aLines = [];
  const bLines = [];
  const aIds = [];
  const bIds = [];
  tokenizeIntern(oldText, map, aLines, aIds);
  tokenizeIntern(newText, map, bLines, bIds);
  const a = Int32Array.from(aIds);
  const b = Int32Array.from(bIds);
  const n = a.length;
  const m = b.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const midA = a.subarray(prefix, n - suffix);
  const midB = b.subarray(prefix, m - suffix);
  const { D, kf, vs } = myers(midA, midB);
  const mid = backtrack(midA, midB, D, kf, vs);
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...mid);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) writtenPieces(out, '=', aLines[at]);
      for (let i = 0; i < c.dels; i++) writtenPieces(out, '-', aLines[c.o + i]);
      for (let i = 0; i < c.ins; i++) writtenPieces(out, '+', bLines[c.p + i]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) writtenPieces(out, '=', aLines[at]);
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  return diffPatch(input.old, input.new);
}
