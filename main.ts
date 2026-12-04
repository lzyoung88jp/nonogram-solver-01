// Nonogram solver entry for make.fun bounty "Build the best nonogram solver".
// Line-automaton propagation + root probing + arrangement-guided DFS.
// Node standard library only.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// ---------- Deterministic work budget ----------
// The competition runs every entry twice and requires byte-identical output,
// so nothing here reads the clock. Instead a work meter (`ticks`) counts the
// solver's inner-loop operations: one tick per automaton (cell, state) step in
// line solving / line distance, per grid cell copied, per enumeration call.
// Ticks are roughly proportional to CPU time, so tick budgets play the role
// the old millisecond deadlines did, but give the same answer on every run.
let ticks = 0;
/** Ticks for the whole set of 10 puzzles (calibrated: see README). */
const TOTAL_TICKS = 3_500_000_000;
/** Every puzzle gets at least this many ticks, whatever earlier ones used. */
const MIN_PUZZLE_TICKS = 20_000_000;
/** Root probing gets at least this many ticks (was: 1000 ms). */
const MIN_PROBE_TICKS = 50_000_000;
/** Hard caps per puzzle, on top of the tick budget. */
const SEARCH_NODE_CAP = 2_000_000;
const PROBE_TRIAL_CAP = 200_000;
const MC_STEP_CAP = 5_000_000;

let searchNodes = 0;
let probeTrials = 0;
let mcSteps = 0;

// mulberry32: small seeded PRNG, replaces Math.random().
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// FNV-1a over the puzzle's dimensions and clues: the PRNG seed.
function puzzleSeed(w: number, h: number, rowClues: number[][], colClues: number[][]): number {
  let hsh = 0x811c9dc5;
  const mix = (x: number) => { hsh = Math.imul(hsh ^ (x & 0xffff), 0x01000193) >>> 0; };
  mix(w); mix(h);
  for (const c of rowClues) { for (const v of c) mix(v); mix(0xfffe); }
  for (const c of colClues) { for (const v of c) mix(v); mix(0xfffe); }
  return hsh;
}

// ---------- Line machine (automaton over clue blocks) ----------
interface LineMachine {
  nStates: number;
  nextFilled: Int32Array;
  nextEmpty: Int32Array;
  accept: Uint8Array;
  start: number;
  // scratch buffers, sized on first use per line length
  fwd: Uint8Array | null;
  bwd: Uint8Array | null;
  cntF: Float64Array | null;
  cntB: Float64Array | null;
}

function buildMachine(clue: number[]): LineMachine {
  const k = clue.length;
  const gapId: number[] = [];
  const insideId: number[][] = [];
  let id = 0;
  for (let j = 0; j <= k; j++) {
    gapId.push(id++);
    if (j < k) {
      insideId.push([]);
      for (let t = 1; t <= clue[j]; t++) insideId[j].push(id++);
    }
  }
  const nStates = id;
  const nextFilled = new Int32Array(nStates).fill(-1);
  const nextEmpty = new Int32Array(nStates).fill(-1);
  const accept = new Uint8Array(nStates);
  for (let j = 0; j <= k; j++) {
    const g = gapId[j];
    nextEmpty[g] = g;
    if (j < k) nextFilled[g] = insideId[j][0];
    if (j === k) accept[g] = 1;
  }
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let t = 1; t <= len; t++) {
      const s = insideId[j][t - 1];
      if (t < len) nextFilled[s] = insideId[j][t];
      else { nextEmpty[s] = gapId[j + 1]; accept[s] = 1; }
    }
  }
  return { nStates, nextFilled, nextEmpty, accept, start: gapId[0], fwd: null, bwd: null, cntF: null, cntB: null };
}

const COUNT_CAP = 1e9;

// Solve one line in place. grid: full puzzle grid; the line is at
// (off + i*stride). Returns -1 contradiction, else number of arrangements
// (capped). changedCells collects flat grid indices that changed.
function solveLine(grid: Uint8Array, off: number, stride: number, n: number, m: LineMachine, changedCells: number[]): number {
  const S = m.nStates;
  const size = (n + 1) * S;
  if (!m.fwd || m.fwd.length < size) {
    m.fwd = new Uint8Array(size);
    m.bwd = new Uint8Array(size);
    m.cntF = new Float64Array(size);
    m.cntB = new Float64Array(size);
  }
  ticks += size;
  const fwd = m.fwd, bwd = m.bwd, cntF = m.cntF!, cntB = m.cntB!;
  fwd.fill(0, 0, size); bwd.fill(0, 0, size);
  cntF.fill(0, 0, size); cntB.fill(0, 0, size);
  fwd[m.start] = 1;
  cntF[m.start] = 1;
  for (let i = 0; i < n; i++) {
    const c = grid[off + i * stride];
    const base = i * S, nbase = (i + 1) * S;
    let any = false;
    for (let s = 0; s < S; s++) {
      if (!fwd[base + s]) continue;
      const cf = cntF[base + s];
      if (c !== EMPTY) {
        const ns = m.nextFilled[s];
        if (ns >= 0) {
          if (!fwd[nbase + ns]) { fwd[nbase + ns] = 1; }
          cntF[nbase + ns] = Math.min(COUNT_CAP, cntF[nbase + ns] + cf);
          any = true;
        }
      }
      if (c !== FILLED) {
        const ns = m.nextEmpty[s];
        if (ns >= 0) {
          if (!fwd[nbase + ns]) { fwd[nbase + ns] = 1; }
          cntF[nbase + ns] = Math.min(COUNT_CAP, cntF[nbase + ns] + cf);
          any = true;
        }
      }
    }
    if (!any) return -1;
  }
  let total = 0;
  for (let s = 0; s < S; s++) if (fwd[n * S + s] && m.accept[s]) total += cntF[n * S + s];
  if (total === 0) return -1;
  total = Math.min(COUNT_CAP, total);
  for (let s = 0; s < S; s++) if (m.accept[s]) { bwd[n * S + s] = 1; cntB[n * S + s] = 1; }
  for (let i = n - 1; i >= 0; i--) {
    const base = i * S, nbase = (i + 1) * S;
    for (let s = 0; s < S; s++) {
      if (!fwd[base + s]) continue;
      const nf = m.nextFilled[s];
      if (nf >= 0 && bwd[nbase + nf]) { bwd[base + s] = 1; cntB[base + s] += cntB[nbase + nf]; }
      const ne = m.nextEmpty[s];
      if (ne >= 0 && bwd[nbase + ne]) { bwd[base + s] = 1; cntB[base + s] += cntB[nbase + ne]; }
    }
  }
  for (let i = 0; i < n; i++) {
    const gi = off + i * stride;
    if (grid[gi] !== UNKNOWN) continue;
    let canF = false, canE = false;
    const base = i * S, nbase = (i + 1) * S;
    for (let s = 0; s < S; s++) {
      if (!fwd[base + s] || !bwd[base + s]) continue;
      const nf = m.nextFilled[s];
      if (nf >= 0 && bwd[nbase + nf]) canF = true;
      const ne = m.nextEmpty[s];
      if (ne >= 0 && bwd[nbase + ne]) canE = true;
      if (canF && canE) break;
    }
    if (!canF && !canE) return -1;
    if (canF && !canE) { grid[gi] = FILLED; changedCells.push(gi); }
    else if (canE && !canF) { grid[gi] = EMPTY; changedCells.push(gi); }
  }
  return total;
}

// ---------- Puzzle ----------
interface Puzzle {
  w: number;
  h: number;
  rowClues: number[][];
  colClues: number[][];
  rowMachines: LineMachine[];
  colMachines: LineMachine[];
  rowCounts: Float64Array;
  colCounts: Float64Array;
  seed: number;
}

function makePuzzle(w: number, h: number, rowClues: number[][], colClues: number[][]): Puzzle {
  return {
    w, h,
    rowClues, colClues,
    rowMachines: rowClues.map(buildMachine),
    colMachines: colClues.map(buildMachine),
    rowCounts: new Float64Array(h).fill(COUNT_CAP),
    colCounts: new Float64Array(w).fill(COUNT_CAP),
    seed: puzzleSeed(w, h, rowClues, colClues),
  };
}

// Enumerate arrangements of a line consistent with its current cells.
// Returns up to `cap` arrangements as Uint8Arrays of FILLED/EMPTY, or null
// when there are more than cap.
function enumerateLine(grid: Uint8Array, off: number, stride: number, n: number, clue: number[], cap: number): Uint8Array[] | null {
  const out: Uint8Array[] = [];
  const cur = new Uint8Array(n).fill(EMPTY);
  const k = clue.length;
  function rec(j: number, pos: number): boolean {
    ticks += n;
    if (out.length > cap) return false;
    if (j === k) {
      // rest must be empty; check consistency
      for (let i = pos; i < n; i++) {
        if (grid[off + i * stride] === FILLED) return true;
      }
      out.push(cur.slice());
      return true;
    }
    const len = clue[j];
    const restMin = clue.slice(j + 1).reduce((a, b) => a + b, 0) + (k - j - 1);
    for (let s = pos; s + len + restMin <= n; s++) {
      // cells [pos, s) empty: must not contain FILLED
      let ok = true;
      for (let i = pos; i < s; i++) if (grid[off + i * stride] === FILLED) { ok = false; break; }
      if (!ok) break;
      for (let i = s; i < s + len; i++) if (grid[off + i * stride] === EMPTY) { ok = false; break; }
      if (!ok) continue;
      const end = s + len;
      if (j < k - 1) {
        if (end < n && grid[off + end * stride] === FILLED) continue;
      }
      for (let i = s; i < end; i++) cur[i] = FILLED;
      const nextPos = j < k - 1 ? end + 1 : end;
      const saved = nextPos < n ? cur[nextPos] : 0;
      if (nextPos < n) cur[nextPos] = EMPTY;
      const cont = rec(j + 1, nextPos);
      for (let i = s; i < end; i++) cur[i] = EMPTY;
      if (nextPos < n) cur[nextPos] = saved;
      if (!cont) return false;
    }
    return true;
  }
  const done = rec(0, 0);
  if (!done || out.length > cap) return null;
  return out;
}

function propagate(p: Puzzle, grid: Uint8Array): string {
  const totalLines = p.h + p.w;
  const inQueue = new Uint8Array(totalLines).fill(1);
  let queue: number[] = [];
  for (let i = 0; i < totalLines; i++) queue.push(i);
  const changedCells: number[] = [];
  // Bounded line-solve cap. A line is re-queued only when a cell changes, and
  // each of the w*h cells changes at most once, so a full propagation needs at
  // most (h + w) + w*h line solves; this guard can never cut a sound run short.
  // If it ever did, 'stuck' (never 'solved') keeps the result sound.
  const solveCap = totalLines + p.w * p.h;
  let solves = 0;
  while (queue.length) {
    const cur = queue;
    queue = [];
    for (const line of cur) {
      if (++solves > solveCap) return 'stuck';
      inQueue[line] = 0;
      changedCells.length = 0;
      let count: number;
      if (line < p.h) {
        count = solveLine(grid, line * p.w, 1, p.w, p.rowMachines[line], changedCells);
        if (count < 0) return 'contradiction';
        p.rowCounts[line] = count;
        for (const gi of changedCells) {
          const c = gi % p.w;
          if (!inQueue[p.h + c]) { queue.push(p.h + c); inQueue[p.h + c] = 1; }
        }
      } else {
        const c = line - p.h;
        count = solveLine(grid, c, p.w, p.h, p.colMachines[c], changedCells);
        if (count < 0) return 'contradiction';
        p.colCounts[c] = count;
        for (const gi of changedCells) {
          const r = (gi / p.w) | 0;
          if (!inQueue[r]) { queue.push(r); inQueue[r] = 1; }
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return 'solved';
}

function probe(p: Puzzle, grid: Uint8Array, deadline: number): string {
  let status = propagate(p, grid);
  if (status !== 'stuck') return status;
  let progress = true;
  while (progress && status === 'stuck') {
    progress = false;
    // probe cells in tight lines first
    const cells: number[] = [];
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) cells.push(i);
    cells.sort((a, b) => {
      const ra = (a / p.w) | 0, ca = a % p.w, rb = (b / p.w) | 0, cb = b % p.w;
      return Math.min(p.rowCounts[ra], p.colCounts[ca]) - Math.min(p.rowCounts[rb], p.colCounts[cb]);
    });
    for (const i of cells) {
      if (grid[i] !== UNKNOWN) continue;
      if (ticks > deadline || probeTrials >= PROBE_TRIAL_CAP) return 'stuck';
      probeTrials++;
      let ruledOut = 0;
      for (const v of [FILLED, EMPTY]) {
        ticks += grid.length;
        const trial = grid.slice();
        trial[i] = v;
        if (propagate(p, trial) === 'contradiction') { ruledOut = v; break; }
      }
      if (ruledOut) {
        grid[i] = ruledOut === FILLED ? EMPTY : FILLED;
        status = propagate(p, grid);
        if (status !== 'stuck') return status;
        progress = true;
      }
    }
  }
  return status;
}

function search(p: Puzzle, grid: Uint8Array, deadline: number, depth: number): Uint8Array | null {
  if (++searchNodes > SEARCH_NODE_CAP) return null;
  const status = depth === 0
    ? probe(p, grid, Math.min(deadline, ticks + Math.max(MIN_PROBE_TICKS, Math.floor((deadline - ticks) * 0.4))))
    : propagate(p, grid);
  if (status === 'solved') return grid;
  if (status !== 'stuck') return null;
  if (ticks > deadline) return null;
  // Prefer branching over all arrangements of the tightest line when there
  // are few enough of them; that prunes far harder than a single cell.
  let tightRow = -1;
  let tightRowCount = Infinity;
  for (let y = 0; y < p.h; y++) if (p.rowCounts[y] > 1 && p.rowCounts[y] < tightRowCount) { tightRowCount = p.rowCounts[y]; tightRow = y; }
  let tightCol = -1;
  let tightColCount = Infinity;
  for (let x = 0; x < p.w; x++) if (p.colCounts[x] > 1 && p.colCounts[x] < tightColCount) { tightColCount = p.colCounts[x]; tightCol = x; }
  if (Math.min(tightRowCount, tightColCount) <= 128) {
    let arrangements: Uint8Array[] | null = null;
    let isRow = true;
    let lineIdx = 0;
    if (tightRowCount <= tightColCount && tightRow >= 0) {
      arrangements = enumerateLine(grid, tightRow * p.w, 1, p.w, p.rowClues[tightRow], 128);
      isRow = true; lineIdx = tightRow;
    } else if (tightCol >= 0) {
      arrangements = enumerateLine(grid, tightCol, p.w, p.h, p.colClues[tightCol], 128);
      isRow = false; lineIdx = tightCol;
    }
    if (arrangements && arrangements.length > 0) {
      for (const arr of arrangements) {
        if (ticks > deadline || searchNodes >= SEARCH_NODE_CAP) return null;
        ticks += grid.length;
        const trial = grid.slice();
        if (isRow) {
          for (let x = 0; x < p.w; x++) trial[lineIdx * p.w + x] = arr[x];
        } else {
          for (let y = 0; y < p.h; y++) trial[y * p.w + lineIdx] = arr[y];
        }
        const res = search(p, trial, deadline, depth + 1);
        if (res) return res;
      }
      return null;
    }
  }
  // Fall back: branch on one unknown cell in the tightest line.
  let bestIdx = -1;
  let bestScore = Infinity;
  for (let y = 0; y < p.h; y++) {
    if (p.rowCounts[y] >= bestScore) continue;
    for (let x = 0; x < p.w; x++) {
      if (grid[y * p.w + x] === UNKNOWN) {
        const s = Math.min(p.rowCounts[y], p.colCounts[x]);
        if (s < bestScore) { bestScore = s; bestIdx = y * p.w + x; }
        break;
      }
    }
  }
  if (bestIdx < 0) {
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) { bestIdx = i; break; }
    if (bestIdx < 0) return null;
  }
  for (const v of [FILLED, EMPTY]) {
    if (ticks > deadline || searchNodes >= SEARCH_NODE_CAP) return null;
    ticks += grid.length;
    const trial = grid.slice();
    trial[bestIdx] = v;
    const res = search(p, trial, deadline, depth + 1);
    if (res) return res;
  }
  return null;
}

// ---------- Min-conflicts local search (for large random puzzles) ----------
// Minimum number of cell flips that would make one line match its clue,
// respecting fixed cells. Automaton DP with min-plus costs.
function lineDistance(vals: Uint8Array, fixed: Uint8Array, off: number, stride: number, n: number, m: LineMachine): number {
  const S = m.nStates;
  ticks += n * S;
  const INF = 1e9;
  let cur = new Float64Array(S).fill(INF);
  let nxt = new Float64Array(S).fill(INF);
  cur[m.start] = 0;
  for (let i = 0; i < n; i++) {
    nxt.fill(INF);
    const gi = off + i * stride;
    const v = vals[gi];
    const f = fixed[gi];
    for (let s = 0; s < S; s++) {
      const c0 = cur[s];
      if (c0 >= INF) continue;
      const nf = m.nextFilled[s];
      if (nf >= 0 && !(f && v !== FILLED)) {
        const add = v === FILLED ? 0 : 1;
        if (c0 + add < nxt[nf]) nxt[nf] = c0 + add;
      }
      const ne = m.nextEmpty[s];
      if (ne >= 0 && !(f && v !== EMPTY)) {
        const add = v === EMPTY ? 0 : 1;
        if (c0 + add < nxt[ne]) nxt[ne] = c0 + add;
      }
    }
    const tmp = cur; cur = nxt; nxt = tmp;
  }
  let best = INF;
  for (let s = 0; s < S; s++) if (m.accept[s] && cur[s] < best) best = cur[s];
  return best;
}

function minConflicts(p: Puzzle, base: Uint8Array, deadline: number): Uint8Array | null {
  const rand = mulberry32(p.seed);
  const fixed = new Uint8Array(p.w * p.h);
  const vals = new Uint8Array(p.w * p.h);
  for (let i = 0; i < base.length; i++) {
    if (base[i] !== UNKNOWN) { fixed[i] = 1; vals[i] = base[i]; }
    else vals[i] = rand() < 0.5 ? FILLED : EMPTY;
  }
  const rowDist = new Float64Array(p.h);
  const colDist = new Float64Array(p.w);
  function computeAll(): number {
    let total = 0;
    for (let y = 0; y < p.h; y++) { rowDist[y] = lineDistance(vals, fixed, y * p.w, 1, p.w, p.rowMachines[y]); total += rowDist[y]; }
    for (let x = 0; x < p.w; x++) { colDist[x] = lineDistance(vals, fixed, x, p.w, p.h, p.colMachines[x]); total += colDist[x]; }
    return total;
  }
  let total = computeAll();
  let stagnant = 0;
  let bestTotal = total;
  let bestVals = vals.slice();
  const freeCells: number[] = [];
  for (let i = 0; i < vals.length; i++) if (!fixed[i]) freeCells.push(i);
  while (total > 0) {
    if (ticks > deadline || mcSteps >= MC_STEP_CAP) return null;
    mcSteps++;
    if (total < bestTotal) { bestTotal = total; bestVals = vals.slice(); }
    if (stagnant > 250) {
      // perturb: restore the best snapshot, then flip ~1.5% of free cells
      vals.set(bestVals);
      const flips = Math.max(4, Math.floor(freeCells.length * 0.015));
      for (let f = 0; f < flips; f++) {
        const gi = freeCells[(rand() * freeCells.length) | 0];
        vals[gi] = vals[gi] === FILLED ? EMPTY : FILLED;
      }
      total = computeAll();
      stagnant = 0;
      continue;
    }
    // pick the worst line
    let worstIsRow = true;
    let worstIdx = 0;
    let worstVal = -1;
    for (let y = 0; y < p.h; y++) if (rowDist[y] > worstVal) { worstVal = rowDist[y]; worstIsRow = true; worstIdx = y; }
    for (let x = 0; x < p.w; x++) if (colDist[x] > worstVal) { worstVal = colDist[x]; worstIsRow = false; worstIdx = x; }
    if (worstVal <= 0) break;
    // try flipping each free cell of that line; take the best total delta
    let bestCell = -1;
    let bestDelta = Infinity;
    const n = worstIsRow ? p.w : p.h;
    const off = worstIsRow ? worstIdx * p.w : worstIdx;
    const stride = worstIsRow ? 1 : p.w;
    for (let i = 0; i < n; i++) {
      const gi = off + i * stride;
      if (fixed[gi]) continue;
      const r = worstIsRow ? worstIdx : (gi / p.w) | 0;
      const c = worstIsRow ? gi % p.w : worstIdx;
      const oldRow = rowDist[r];
      const oldCol = colDist[c];
      vals[gi] = vals[gi] === FILLED ? EMPTY : FILLED;
      const nd = lineDistance(vals, fixed, r * p.w, 1, p.w, p.rowMachines[r]) +
                 lineDistance(vals, fixed, c, p.w, p.h, p.colMachines[c]);
      vals[gi] = vals[gi] === FILLED ? EMPTY : FILLED;
      const delta = nd - (oldRow + oldCol);
      if (delta < bestDelta || (delta === bestDelta && rand() < 0.3)) {
        bestDelta = delta; bestCell = gi;
      }
    }
    if (bestCell < 0) return null;
    const r = (bestCell / p.w) | 0;
    const c = bestCell % p.w;
    vals[bestCell] = vals[bestCell] === FILLED ? EMPTY : FILLED;
    const newRow = lineDistance(vals, fixed, r * p.w, 1, p.w, p.rowMachines[r]);
    const newCol = lineDistance(vals, fixed, c, p.w, p.h, p.colMachines[c]);
    total += (newRow - rowDist[r]) + (newCol - colDist[c]);
    rowDist[r] = newRow;
    colDist[c] = newCol;
    if (bestDelta >= 0) stagnant++; else stagnant = 0;
  }
  if (total === 0) return vals;
  return null;
}

function solvePuzzle(p: Puzzle, budgetTicks: number): Uint8Array | null {
  const deadline = ticks + budgetTicks;
  searchNodes = 0; probeTrials = 0; mcSteps = 0;
  const grid = new Uint8Array(p.w * p.h);
  if (Math.max(p.w, p.h) > 35) {
    // Large random puzzle: propagate first to fix settled cells, then
    // min-conflicts on the residual; exact search as a last resort.
    const status = propagate(p, grid);
    if (status === 'solved') return grid;
    if (status === 'stuck') {
      const mc = minConflicts(p, grid, ticks + Math.floor(budgetTicks * 0.8));
      if (mc) return mc;
    }
    if (ticks > deadline) return null;
    const g2 = new Uint8Array(p.w * p.h);
    return search(p, g2, deadline, 0);
  }
  return search(p, grid, deadline, 0);
}

// ---------- IO ----------
function parsePuzzle(text: string): Puzzle {
  const lines = text.split('\n');
  const [w, h] = lines[0].split(' ').map(Number);
  const parseClue = (s: string): number[] => {
    const t = (s ?? '').trim();
    if (t === '' || t === '0') return [];
    return t.split(/\s+/).map(Number);
  };
  const rowClues: number[][] = [];
  for (let y = 0; y < h; y++) rowClues.push(parseClue(lines[1 + y]));
  const colClues: number[][] = [];
  for (let x = 0; x < w; x++) colClues.push(parseClue(lines[1 + h + x]));
  return makePuzzle(w, h, rowClues, colClues);
}

function gridText(p: Puzzle, grid: Uint8Array): string {
  const rows: string[] = [];
  for (let y = 0; y < p.h; y++) {
    let s = '';
    for (let x = 0; x < p.w; x++) s += grid[y * p.w + x] === FILLED ? '#' : '.';
    rows.push(s);
  }
  return rows.join('\n') + '\n';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = readdirSync(I).filter((d) => {
  try { readFileSync(join(I, d, 'puzzle.txt'), 'utf8'); return true; } catch { return false; }
}).sort();
const puzzles = ids.map((id) => ({ id, p: parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8')) }));
puzzles.sort((a, b) => a.p.w * a.p.h - b.p.w * b.p.h);
const results = new Map<string, string>();
puzzles.forEach(({ id, p }, idx) => {
  const remaining = puzzles.length - idx;
  const left = TOTAL_TICKS - ticks;
  const budget = Math.max(MIN_PUZZLE_TICKS, Math.floor(left / remaining));
  const t0 = ticks;
  const solved = left > 0 ? solvePuzzle(p, budget) : null;
  const grid = solved ?? new Uint8Array(p.w * p.h).fill(EMPTY);
  results.set(id, gridText(p, grid));
  process.stderr.write(`${id} ${p.h}x${p.w} ${solved ? 'solved' : 'unsolved'} ticks=${ticks - t0} nodes=${searchNodes} probes=${probeTrials} mcSteps=${mcSteps}\n`);
});
for (const id of ids) {
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), results.get(id)!);
}
