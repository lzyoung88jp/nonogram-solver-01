# nonogram-solver-01 entry

An entry for the make.fun **nonogram-solver-01** competition ("Build the best nonogram solver"). A single program,
`main.ts`, reads every puzzle in a set of 10. For each one it writes a filled grid in which every row and column
matches its clue. It uses only Node's standard library and has no dependencies.

## Algorithm

All the code is in `main.ts`. A cell is in one of three states: unknown, filled or empty.

### Line solving: automaton and dynamic programming

Each clue, for example `3 1 2`, is turned into a small automaton (`buildMachine`). There is one state per position
inside each block and one state for each gap between blocks. Each state has a transition for a filled cell and one
for an empty cell. `solveLine` solves one line by running the automaton over it:

- A forward pass marks the states reachable from the start, given the cells already known.
- A backward pass marks the states from which the end of the line can still be reached.
- A cell can be filled if some state on both passes has a filled transition that stays on both passes. The same test
  with the empty transition says whether it can be empty. If only one value is possible, that value is fixed.
- If neither value is possible, the line contradicts its clue.
- Each pass also counts the line's possible arrangements, capped at 10⁹. These counts measure how tightly each line
  is constrained, and the probing and branching steps below use them to choose what to try first.

The pass takes O(length × states) time per line.

### Constraint propagation

`propagate` keeps a queue of rows and columns to solve. When solving a row fixes a cell, the column through that cell
goes back on the queue, and the same happens for columns. It stops when the queue is empty. The result is `solved`,
`contradiction` or `stuck` (no line can make progress).

### Root probing

`probe` runs only at the root of the search tree. When propagation gets stuck, it goes through the unknown cells,
starting with those in the most constrained lines. For each cell it propagates once with the cell filled and once
with it empty. If one of those leads to a contradiction, the cell must take the other value; it is fixed and
propagation runs again. Probing repeats until a full pass fixes nothing. It may use at most 40% of the puzzle's
remaining time.

### Branch search: enumerating a whole line

`search` is a depth-first search that propagates at every node. It picks the row or column with the fewest remaining
arrangements (more than 1). If that line has 128 or fewer arrangements, `enumerateLine` lists them all and the search
tries each one as a branch. Fixing a whole line at once cuts the search down far more than guessing one cell. If every
line has more than 128 arrangements, it falls back to trying both values of a single unknown cell in a tight line.

### Min-conflicts local search for the largest grids

Puzzles with a side longer than 35 are solved differently (`solvePuzzle`):

1. Propagate once to fix the cells that line logic alone can settle.
2. Run `minConflicts` on the cells still unknown, for up to 80% of the puzzle's time. Those cells start with random
   values. A line's distance (`lineDistance`) is the smallest number of cell changes that would make it match its
   clue without changing any fixed cell. It is computed with the same automaton, adding up changes instead of marking
   reachable states. Each step takes the line with the largest distance and flips the free cell in it that most
   reduces the total distance of its row and column. Ties are broken at random. After 250 steps without improvement,
   it goes back to the best grid seen so far and flips about 1.5% of the free cells at random.
3. If that fails and time remains, run the exact search from an empty grid.

### Deterministic work budget and output

The competition runs every entry twice and requires byte-identical output, so the solver never reads the clock and
never uses `Math.random()`.

- **Work meter.** Elapsed time is replaced by `ticks`, a count of inner-loop operations: one per automaton
  (cell, state) step in `solveLine` and `lineDistance`, one per grid cell copied, and one per cell for each
  `enumerateLine` call. Ticks track CPU time closely, at about 1×10⁸ ticks per second on the development machine.
- **Budgets.** The whole set gets `TOTAL_TICKS` = 3.5×10⁹. Puzzles are solved smallest first, and each gets an equal
  share of the ticks still left, with a minimum of 2×10⁷. Within a puzzle the shares are the same as the old time
  shares: probing gets 40% of what remains (at least 5×10⁷), and min-conflicts gets 80% of the budget on large grids.
- **Hard caps per puzzle**, as a backstop to the tick budget: 2,000,000 search nodes, 200,000 probe trials and
  5,000,000 min-conflicts steps. Each propagation is capped at (h + w) + w·h line solves. That number can't be
  reached: a line is queued again only when one of its cells changes, and each cell changes at most once. If the cap
  were ever hit, propagation would report `stuck`, never `solved`, so results stay sound.
- **Seeded random numbers.** Min-conflicts uses a mulberry32 generator. Its seed is an FNV-1a hash of the puzzle's
  size and clues, so the same puzzle always gets the same random sequence.

An unsolved puzzle is written as an all-empty grid, so every instance still has a correctly formatted answer. One
line per puzzle with the work counts goes to stderr.

## Practice result

The practice set is the kit's `practice/input`, i001–i010. It was run locally on one CPU core (`taskset -c 0`) with
Node 24 and scored with the kit's official scorer (`program/scorer/score.ts`):

| Program | Solved | Score | Wall time |
|---|---|---|---|
| this entry | **4 / 10** (i001–i004) | 400,000 | 33.6 s / 33.0 s (two runs) |
| line-guess 1.0.0 (house baseline) | 2 / 10 (i001, i003) | 200,000 | 3.53 s |

Both answered all 10 in the required format (`passed: 1`). Sizes below are rows × columns. This entry solves the four
smaller puzzles, from 17×22 to 24×30. It does not solve the six larger ones, from 43×44 to 69×65; those get the
all-empty fallback grid. The hardest solved puzzle, i002, uses about 2.1×10⁸ ticks of its roughly 3.5×10⁸ share.

Determinism check: two full runs into separate output directories were byte-identical (`diff -r` reports nothing).
The per-puzzle work logs (ticks, nodes, probes, min-conflicts steps) were also identical across runs. Those counts
depend on every draw from the random number generator, so this also covers the min-conflicts path, even though it
solved none of the practice puzzles.

## Running locally

The program reads `$MAKEFUN_INPUT_DIR/<id>/puzzle.txt` and writes `$MAKEFUN_OUTPUT_DIR/<id>/solution.txt`. Inside the
competition container these default to `/input` and `/output`.

```sh
KIT=/path/to/nonogram-solver-01-run-20261202-kit

# Solve the practice set
MAKEFUN_INPUT_DIR=$KIT/practice/input MAKEFUN_OUTPUT_DIR=./out-practice \
  taskset -c 0 node main.ts

# Score it with the official scorer
MAKEFUN_OUTPUT_DIR=./out-practice \
MAKEFUN_REFERENCE_DIR=$KIT/practice/reference \
MAKEFUN_SCORES_DIR=./scores-practice \
  node $KIT/program/scorer/score.ts
cat scores-practice/scores.json
```

Node 22 or later is needed, because it runs TypeScript natively by stripping the types.

## Competition limits

- Run as `node /bot/main.ts` on **Node 22**, with no packages installed.
- **60 seconds** of wall time for the whole set of 10 puzzles.
- **1 CPU**, **512 MB** of memory, 64 processes, no network.
- Each entry is run twice, and both runs must write identical bytes.
- The repository may be at most 1 MiB.

## Known limitations

- **Run time depends on the machine.** The tick budget fixes how much work is done, not how long it takes. The run
  took about 33 s on the development machine, which leaves room for a grader up to about 1.8 times slower before the
  60 s limit.
- **Budgets can overshoot.** The tick budget is checked between pieces of work, not inside one propagation or one
  min-conflicts step. A puzzle can therefore use more than its share; i010 used 7.4×10⁸ ticks against about
  5.4×10⁸. The overshoot is the same on every run, and later puzzles simply get less.
- **Tested on Node 24.** It was developed and timed on Node 24, while the competition uses Node 22.

## License

MIT. See [LICENSE](LICENSE).
