// Rubik's cube solver — fresh implementation for rubiks-cube-solver-01-run-20261206.
//
// Design: one unified two-phase IDA* search. Phase 1 moves the cube into the
// subgroup (twist 0, flip 0, slice solved); phase 2 finishes with the ten
// subgroup moves only. Coordinates are tracked incrementally through the
// search (no cube rebuild per endpoint), candidates are ordered by their
// heuristic, and every budget is a node count, never the clock — so two runs
// are byte-identical. Both the cube and its inverse are searched; the
// incumbent is polished by re-solving short windows of it.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';

// ---------------------------------------------------------------- moves
// Quarter turns, faces U R F D L B. A move is {cp, co, ep, eo}: after the
// move the cubie at position i is the one that was at move.cp[i], with the
// orientation change move.co[i] / move.eo[i]. (Standard cubejs/Kociemba.)
const Q = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2],
    ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0],
    ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0],
    ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1],
    ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];
// then(A, B): apply B first, then A.
function thenMove(A, B) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = B.cp[A.cp[i]]; co[i] = (B.co[A.cp[i]] + A.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = B.ep[A.ep[i]]; eo[i] = (B.eo[A.ep[i]] + A.eo[i]) & 1; }
  return { cp, co, ep, eo };
}
const MV = []; // 18 moves: face * 3 + power (0 quarter, 1 half, 2 counter)
for (let f = 0; f < 6; f++) {
  const h = thenMove(Q[f], Q[f]);
  MV.push(Q[f], h, thenMove(Q[f], h));
}
const INV_M = (m) => (m - (m % 3)) + [2, 1, 0][m % 3];
// Inverse edge-position map per move: invEp[m][j] = i with MV[m].ep[i] === j.
const INV_EP = MV.map((mv) => {
  const r = new Array(12);
  for (let i = 0; i < 12; i++) r[mv.ep[i]] = i;
  return r;
});

// ---------------------------------------------------------------- cubie state
function ident() {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
           ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}
function applyMoveTo(s, m) { // returns a fresh state: s after move m
  const mv = MV[m], cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = s.cp[mv.cp[i]]; co[i] = (s.co[mv.cp[i]] + mv.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = s.ep[mv.ep[i]]; eo[i] = (s.eo[mv.ep[i]] + mv.eo[i]) & 1; }
  return { cp, co, ep, eo };
}
function applySeq(s, seq) { let r = s; for (const m of seq) r = applyMoveTo(r, m); return r; }
function isSolved(s) {
  for (let i = 0; i < 8; i++) if (s.cp[i] !== i || s.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (s.ep[i] !== i || s.eo[i] !== 0) return false;
  return true;
}
function invertState(s) {
  const r = ident();
  for (let i = 0; i < 8; i++) { r.cp[s.cp[i]] = i; r.co[s.cp[i]] = (3 - s.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { r.ep[s.ep[i]] = i; r.eo[s.ep[i]] = s.eo[i]; }
  return r;
}

// Facelet string (Kociemba order U R F D L B) -> cubie state.
const CF = [[8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11], [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51]];
const EF = [[5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25], [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14]];
const CC = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EC = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];
function fromFacelets(s) {
  const c = ident();
  for (let i = 0; i < 8; i++) {
    let o = 0;
    while (s[CF[i][o]] !== 'U' && s[CF[i][o]] !== 'D') o++;
    c.cp[i] = CC.indexOf(s[CF[i][o]] + s[CF[i][(o + 1) % 3]] + s[CF[i][(o + 2) % 3]]);
    c.co[i] = o;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EF[i][0]], b = s[EF[i][1]];
    let j = EC.indexOf(a + b), o = 0;
    if (j < 0) { j = EC.indexOf(b + a); o = 1; }
    c.ep[i] = j; c.eo[i] = o;
  }
  return c;
}

// ---------------------------------------------------------------- coordinates
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const CB = []; // binomials
for (let n = 0; n <= 12; n++) { CB.push([]); for (let k = 0; k <= 4; k++) CB[n].push(k === 0 ? 1 : n < k ? 0 : CB[n - 1][k - 1] + CB[n - 1][k]); }
const SL_SOLVED = 494; // slice edges at positions 8,9,10,11
function encTwist(co) { let v = 0; for (let i = 0; i < 7; i++) v = v * 3 + co[i]; return v; }
function encFlip(eo) { let v = 0; for (let i = 0; i < 11; i++) v = v * 2 + eo[i]; return v; }
function encSlice(ep) {
  const p = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) p.push(i);
  return CB[p[0]][1] + CB[p[1]][2] + CB[p[2]][3] + CB[p[3]][4];
}
function encPerm(a, n) {
  let v = 0;
  for (let i = 0; i < n - 1; i++) { let c = 0; for (let j = i + 1; j < n; j++) if (a[j] < a[i]) c++; v = v * (n - i) + c; }
  return v;
}
// Allocation-free encoders for a 12-edge array: UD-edge perm (first 8) and
// slice-edge perm (last 4, minus 8). Used at every phase-1 endpoint.
function encEpUD(ep) {
  let v = 0;
  for (let i = 0; i < 7; i++) { let c = 0; for (let j = i + 1; j < 8; j++) if (ep[j] < ep[i]) c++; v = v * (8 - i) + c; }
  return v;
}
function encSlicePerm(ep) {
  let v = 0;
  for (let i = 0; i < 3; i++) { let c = 0; for (let j = i + 1; j < 4; j++) if (ep[8 + j] < ep[8 + i]) c++; v = v * (4 - i) + c; }
  return v;
}
function decPerm(v, n) {
  const a = [], used = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    let c = (v / f) | 0; v -= c * f;
    let k = -1;
    while (c >= 0) { k++; if (!used[k]) c--; }
    used[k] = true; a.push(k);
  }
  return a;
}
function decSlice(v) { // positions of the 4 slice edges, ascending
  const p = [];
  for (let k = 4; k >= 1; k--) { let n = k - 1; while (CB[n + 1][k] <= v) n++; p.push(n); v -= CB[n][k]; }
  return p.reverse();
}
function coordsOf(s) {
  return {
    tw: encTwist(s.co), fl: encFlip(s.eo), sl: encSlice(s.ep),
    cp: encPerm(s.cp, 8), ep: s.ep.slice(),
  };
}

// Move tables, built by decode -> apply -> encode (scratch arrays, no allocs
// in the inner loop beyond the small decoded arrays).
function buildMoveTables() {
  const twT = new Int32Array(2187 * 18), flT = new Int32Array(2048 * 18),
        slT = new Int32Array(495 * 18), cpT = new Int32Array(40320 * 18);
  const co = new Array(8), co2 = new Array(8);
  for (let v = 0; v < 2187; v++) {
    let x = v, sum = 0;
    for (let i = 6; i >= 0; i--) { co[i] = x % 3; sum += co[i]; x = (x / 3) | 0; }
    co[7] = (3 - (sum % 3)) % 3;
    for (let m = 0; m < 18; m++) {
      const mv = MV[m];
      for (let i = 0; i < 8; i++) co2[i] = (co[mv.cp[i]] + mv.co[i]) % 3;
      twT[v * 18 + m] = encTwist(co2);
    }
  }
  const eo = new Array(12), eo2 = new Array(12);
  for (let v = 0; v < 2048; v++) {
    let x = v, sum = 0;
    for (let i = 10; i >= 0; i--) { eo[i] = x & 1; sum += eo[i]; x >>= 1; }
    eo[11] = sum & 1;
    for (let m = 0; m < 18; m++) {
      const mv = MV[m];
      for (let i = 0; i < 12; i++) eo2[i] = (eo[mv.ep[i]] + mv.eo[i]) & 1;
      flT[v * 18 + m] = encFlip(eo2);
    }
  }
  const pos = new Array(4), pos2 = new Array(4);
  for (let v = 0; v < 495; v++) {
    const p = decSlice(v);
    for (let m = 0; m < 18; m++) {
      for (let k = 0; k < 4; k++) pos[k] = INV_EP[m][p[k]];
      pos.sort((a, b) => a - b);
      for (let k = 0; k < 4; k++) pos2[k] = pos[k];
      slT[v * 18 + m] = CB[pos2[0]][1] + CB[pos2[1]][2] + CB[pos2[2]][3] + CB[pos2[3]][4];
    }
  }
  for (let v = 0; v < 40320; v++) {
    const p = decPerm(v, 8), p2 = new Array(8);
    for (let m = 0; m < 18; m++) {
      const mv = MV[m];
      for (let i = 0; i < 8; i++) p2[i] = p[mv.cp[i]];
      cpT[v * 18 + m] = encPerm(p2, 8);
    }
  }
  // Phase-2-only tables: UD-edge perm and slice-edge perm under the 10
  // subgroup moves (well defined only there). Stored with stride 18, indexed
  // by move number like every other table, so the BFS below can use them.
  const P2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
  const epT = new Int32Array(40320 * 18), s2T = new Int32Array(24 * 18);
  const e = new Array(12), e2 = new Array(12);
  for (let v = 0; v < 40320; v++) {
    const p = decPerm(v, 8);
    for (let i = 0; i < 8; i++) e[i] = p[i];
    for (let i = 8; i < 12; i++) e[i] = i;
    for (let j = 0; j < 10; j++) {
      const mv = MV[P2[j]];
      for (let i = 0; i < 12; i++) e2[i] = e[mv.ep[i]];
      epT[v * 18 + P2[j]] = encPerm(e2.slice(0, 8), 8);
    }
  }
  for (let v = 0; v < 24; v++) {
    const p = decPerm(v, 4);
    for (let i = 0; i < 8; i++) e[i] = i;
    for (let i = 0; i < 4; i++) e[8 + i] = 8 + p[i];
    for (let j = 0; j < 10; j++) {
      const mv = MV[P2[j]];
      for (let i = 0; i < 12; i++) e2[i] = e[mv.ep[i]];
      s2T[v * 18 + P2[j]] = encPerm(e2.slice(8).map((x) => x - 8), 4);
    }
  }
  return { twT, flT, slT, cpT, epT, s2T, P2 };
}
const T = buildMoveTables();

// Pruning tables: BFS over a coordinate product from the solved pair.
function bfsPrune(nB, tA, tB, moves, srcA, srcB) {
  const nA = tA.length / 18, size = nA * nB;
  const d = new Uint8Array(size).fill(255), q = new Int32Array(size);
  let qh = 0, qt = 0;
  for (const a of srcA) for (const b of srcB) { const s = a * nB + b; if (d[s] !== 0) { d[s] = 0; q[qt++] = s; } }
  while (qh < qt) {
    const cur = q[qh++], nd = d[cur] + 1, a = (cur / nB) | 0, b = cur - a * nB, ab = a * 18, bb = b * 18;
    for (let i = 0; i < moves.length; i++) {
      const m = moves[i], n = tA[ab + m] * nB + tB[bb + m];
      if (d[n] === 255) { d[n] = nd; q[qt++] = n; }
    }
  }
  return d;
}
const ALL18 = [...Array(18).keys()];
const prTS = bfsPrune(495, T.twT, T.slT, ALL18, [0], [SL_SOLVED]);
const prFS = bfsPrune(495, T.flT, T.slT, ALL18, [0], [SL_SOLVED]);
const prTF = bfsPrune(2048, T.twT, T.flT, ALL18, [0], [0]);
const prC2 = bfsPrune(24, T.cpT, T.s2T, T.P2, [0], [0]);
const prE2 = bfsPrune(24, T.epT, T.s2T, T.P2, [0], [0]);

function hPhase1(tw, fl, sl) {
  const a = prTS[tw * 495 + sl], b = prFS[fl * 495 + sl], c = prTF[tw * 2048 + fl];
  return a > b ? (a > c ? a : c) : (b > c ? b : c);
}
function hPhase2(cp, epC, s2) {
  const a = prC2[cp * 24 + s2], b = prE2[epC * 24 + s2];
  return a > b ? a : b;
}

// Allowed moves per previous move (index last+1): never the same face twice,
// and of an opposite-face pair only one order (canonicalisation).
const AX = [0, 1, 2, 0, 1, 2];
function allowed(list, last) {
  return list.filter((m) => {
    if (last < 0) return true;
    const f = (m / 3) | 0, lf = (last / 3) | 0;
    return f !== lf && !(AX[f] === AX[lf] && f > lf);
  });
}
const AL1 = [], AL2 = [];
for (let l = -1; l < 18; l++) { AL1.push(allowed(ALL18, l)); AL2.push(allowed(T.P2, l)); }

// ---------------------------------------------------------------- search
// Split two-phase branch-and-bound. Phase 1 enumerates sequences into the
// subgroup (twist 0, flip 0, slice solved) to a fixed split depth d1; at each
// endpoint a phase-2 IDA* finishes with subgroup moves only. Coordinates are
// tracked incrementally (corner perm by table, edge perm by a per-depth
// scratch array), candidates are ordered by heuristic, and every budget is a
// node count, never the clock.
const MAXD = 30;
const epStack = [], c1M = [], c1H = [], c2M = [], c2H = [];
for (let d = 0; d <= MAXD; d++) {
  epStack.push(new Int8Array(12));
  c1M.push(new Int16Array(18)); c1H.push(new Int8Array(18));
  c2M.push(new Int16Array(18)); c2H.push(new Int8Array(18));
}
const tmpEp = new Int8Array(12);
const path1 = new Int16Array(32), path2 = new Int16Array(32);
let p1len = 0, p2len = 0;
let nodes = 0, nodeCap = 0, capped = false, spentTotal = 0;
let bestG = Infinity, bestSolG = null, bestFiG = 0, stopFirst = true;
const DEBUG = !!process.env.MAKEFUN_DEBUG;

function dfs2(cp, epC, s2, depth, rem, last) {
  if (rem === 0) return cp === 0 && epC === 0 && s2 === 0;
  const moves = AL2[last + 1], cm = c2M[depth], ch = c2H[depth];
  let n = 0;
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    const ncp = T.cpT[cp * 18 + m], nep = T.epT[epC * 18 + m], ns2 = T.s2T[s2 * 18 + m];
    const h = hPhase2(ncp, nep, ns2);
    if (h > rem - 1) continue;
    let j = n++;
    while (j > 0 && (ch[j - 1] > h || (ch[j - 1] === h && cm[j - 1] > m))) { cm[j] = cm[j - 1]; ch[j] = ch[j - 1]; j--; }
    cm[j] = m; ch[j] = h;
  }
  for (let i = 0; i < n; i++) {
    const m = cm[i];
    if (++nodes > nodeCap) { capped = true; return false; }
    const ncp = T.cpT[cp * 18 + m], nep = T.epT[epC * 18 + m], ns2 = T.s2T[s2 * 18 + m];
    path2[p2len++] = m;
    if (dfs2(ncp, nep, ns2, depth + 1, rem - 1, m)) return true;
    p2len--;
    if (capped) return false;
  }
  return false;
}
function solvePhase2(cp, epC, s2, maxD) {
  const lb2 = hPhase2(cp, epC, s2);
  for (let d = lb2; d <= maxD; d++) {
    p2len = 0;
    if (dfs2(cp, epC, s2, 0, d, -1)) return Array.from(path2.slice(0, p2len));
    if (capped) return null;
  }
  return null;
}
function dfs1(tw, fl, sl, cp, depth, rem, last, fi) {
  if (rem === 0) {
    const ep = epStack[depth];
    const epC = encEpUD(ep);
    const s2 = encSlicePerm(ep);
    const lb2 = hPhase2(cp, epC, s2);
    if (depth + lb2 >= bestG) return false;
    const sol2 = solvePhase2(cp, epC, s2, bestG - 1 - depth);
    if (sol2) {
      bestG = depth + sol2.length; bestFiG = fi;
      bestSolG = Array.from(path1.slice(0, p1len)).concat(sol2);
      return stopFirst;
    }
    return false;
  }
  const moves = AL1[last + 1], cm = c1M[depth], ch = c1H[depth];
  let n = 0;
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    const ntw = T.twT[tw * 18 + m], nfl = T.flT[fl * 18 + m], nsl = T.slT[sl * 18 + m];
    const h = hPhase1(ntw, nfl, nsl);
    if (h > rem - 1) continue;
    let j = n++;
    while (j > 0 && (ch[j - 1] > h || (ch[j - 1] === h && cm[j - 1] > m))) { cm[j] = cm[j - 1]; ch[j] = ch[j - 1]; j--; }
    cm[j] = m; ch[j] = h;
  }
  for (let i = 0; i < n; i++) {
    const m = cm[i];
    if (++nodes > nodeCap) { capped = true; return false; }
    const ntw = T.twT[tw * 18 + m], nfl = T.flT[fl * 18 + m],
          nsl = T.slT[sl * 18 + m], ncp = T.cpT[cp * 18 + m];
    const cep = epStack[depth + 1], mep = MV[m].ep, ep = epStack[depth];
    for (let k = 0; k < 12; k++) cep[k] = ep[mep[k]];
    path1[p1len++] = m;
    if (dfs1(ntw, nfl, nsl, ncp, depth + 1, rem - 1, m, fi)) return true;
    p1len--;
    if (capped) return false;
  }
  return false;
}

// Search one cube state for a solution shorter than `target` (total moves),
// spending at most `cap` nodes. `firstOnly`: stop at the first solution.
// Returns {sol, capped, exhausted} where exhausted means no two-phase-form
// solution shorter than target exists (both frames fully explored).
function solveCube(state, target, cap, firstOnly) {
  nodes = 0; nodeCap = cap; capped = false;
  bestG = target; bestSolG = null; bestFiG = 0; stopFirst = firstOnly;
  const frames = [frameOf(state), frameOf(invertState(state))];
  let exhausted = true;
  for (let fi = 0; fi < 2; fi++) {
    const fr = frames[fi];
    for (let k = 0; k < 12; k++) epStack[0][k] = fr.ep[k];
    for (let d1 = fr.lb; d1 < bestG && nodes <= nodeCap; d1++) {
      p1len = 0;
      if (dfs1(fr.tw, fr.fl, fr.sl, fr.cp, 0, d1, -1, fi)) break;
      if (capped) { exhausted = false; break; }
    }
    if (capped) { exhausted = false; break; }
    // Note: no early break on first success — the other frame may give a
    // shorter first solution, and it is cheap to try.
  }
  spentTotal += nodes;
  if (!bestSolG) return { sol: null, capped, exhausted };
  const sol = bestFiG === 1 ? invertSeq(bestSolG) : bestSolG;
  return { sol, capped, exhausted: false };
}

function frameOf(state) {
  const c = coordsOf(state);
  return { tw: c.tw, fl: c.fl, sl: c.sl, cp: c.cp, ep: c.ep, lb: hPhase1(c.tw, c.fl, c.sl) };
}
function invertSeq(seq) { return seq.map(INV_M).reverse(); }
function simplifySeq(seq) {
  const st = [];
  for (const m of seq) {
    const f = (m / 3) | 0, q = (m % 3) + 1;
    if (st.length && st[st.length - 1][0] === f) {
      const s = (st[st.length - 1][1] + q) % 4;
      if (s === 0) st.pop(); else st[st.length - 1][1] = s;
    } else st.push([f, q]);
  }
  return st.map(([f, q]) => f * 3 + q - 1);
}

// ---------------------------------------------------------------- driver
const BUDGET = 25000000; // total node budget across the set
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const ids = readdirSync(I).sort();
const cubes = ids.map((id) => {
  const state = fromFacelets(readFileSync(I + '/' + id + '/cube.txt', 'utf8').trim());
  const f0 = frameOf(state), f1 = frameOf(invertState(state));
  return { id, state, lb: Math.min(f0.lb, f1.lb), best: Infinity, sol: null, exhausted: false };
});
function adopt(cs, r) {
  if (r.sol && r.sol.length < cs.best && isSolved(applySeq(cs.state, r.sol))) {
    cs.best = r.sol.length; cs.sol = r.sol;
    return true;
  }
  return false;
}
// Phase A: first solution per cube. Tight targets first (20..24) so phase-2
// limits stay small; raise only if the tighter target fails.
for (const cs of cubes) {
  for (const target of [21, 22, 23, 24, 25]) {
    if (cs.sol) break;
    if (spentTotal >= BUDGET) break;
    const r = solveCube(cs.state, target, 1500000, true);
    adopt(cs, r);
    // No solution yet: try the next (looser) target. Exhausted at this
    // target only proves nothing shorter than it exists.
  }
}
if (DEBUG) process.stderr.write(`[dbg] after A: best=${cubes.map((c) => c.best).join(',')} spent=${spentTotal}\n`);
// Phase B: branch-and-bound improvement, worst cube first, growing chunks.
for (const chunk of [1000000]) {
  if (spentTotal >= BUDGET) break;
  const open = cubes.filter((c) => c.sol && !c.exhausted && c.best > c.lb);
  if (!open.length) break;
  open.sort((a, b) => b.best - a.best);
  for (const cs of open) {
    if (spentTotal >= BUDGET) break;
    const r = solveCube(cs.state, cs.best, chunk, false);
    adopt(cs, r);
    if (r.exhausted) cs.exhausted = true;
  }
  if (DEBUG) process.stderr.write(`[dbg] after B chunk ${chunk}: best=${cubes.map((c) => c.best).join(',')} spent=${spentTotal}\n`);
}
// Phase C: safety — any cube still unsolved gets deep retries.
for (const cs of cubes) {
  if (!cs.sol && spentTotal < BUDGET) {
    const r = solveCube(cs.state, 25, 20000000, true);
    adopt(cs, r);
  }
}
// Phase D: window polish on the worst incumbents.
function polish(cs, capW) {
  let improved = true;
  while (improved && spentTotal < BUDGET) {
    improved = false;
    cs.sol = simplifySeq(cs.sol); cs.best = cs.sol.length;
    const sol = cs.sol;
    outer:
    for (const w of [8, 10, 12]) {
      for (let i = 0; i + w <= sol.length; i += 2) {
        if (spentTotal >= BUDGET) break outer;
        let wst = ident();
        for (let k = 0; k < w; k++) wst = applyMoveTo(wst, sol[i + k]);
        const r = solveCube(wst, w, capW, true);
        if (r.sol && r.sol.length < w) {
          const cand = simplifySeq(sol.slice(0, i).concat(r.sol, sol.slice(i + w)));
          if (isSolved(applySeq(cs.state, cand))) {
            cs.sol = cand; cs.best = cs.sol.length; improved = true;
            break outer;
          }
        }
      }
    }
  }
}
for (const cs of [...cubes].sort((a, b) => b.best - a.best)) {
  if (cs.sol && spentTotal < BUDGET) polish(cs, 150000);
}
if (DEBUG) process.stderr.write(`[dbg] after D: best=${cubes.map((c) => c.best).join(',')} spent=${spentTotal}\n`);

if (DEBUG) {
  for (const cs of cubes) {
    process.stderr.write(`[dbg] ${cs.id} best=${cs.best} lb=${cs.lb} exhausted=${cs.exhausted} spent=${spentTotal}\n`);
  }
}

// ---------------------------------------------------------------- output
const NAMES = 'URFDLB';
for (const cs of cubes) {
  const sol = cs.sol ?? [0]; // ultimate fallback: a well-formed move (0 pts)
  mkdirSync(O + '/' + cs.id, { recursive: true });
  writeFileSync(O + '/' + cs.id + '/solution.txt',
    sol.map((m) => NAMES[(m / 3) | 0] + ['', '2', "'"][m % 3]).join(' ') + '\n');
}
