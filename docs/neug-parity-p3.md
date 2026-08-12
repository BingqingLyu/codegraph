# NeuG Backend Parity Report (P3)

Date: 2026-08-12 · Branch: `neug-rebase-trial` · neug: `@graphscope-neug/neug@0.1.2`

## Setup

- **Target**: `/Users/bingqing_1/Documents/projects/graphify` copied twice
  (byte-identical, `diff -rq` clean), indexed once per backend. Polyglot:
  347 indexed files across ~20 languages (300 python, 12 cpp, 7 csharp,
  7 typescript, 6 pascal, 5 php, plus c/go/java/ruby/rust/scala/swift/...).
- **Build**: `npm run build` (dist artifacts); both runs on
  node-v22.20.0-darwin-arm64 (system node 22.11 lacks FTS5 for the sqlite
  path). NeuG database created fresh (old-DB rebuild is required after
  schema changes).
- **Harness**: `CodeGraph.init({backend, index: true})` → census dump
  (all nodes; per-source outgoing edges) → stratified sample of 60 symbol
  IDs round-robin over 53 connected (kind × language) groups → per ID run
  explore-resolution / callers / callees / impact on both backends → diff.
  The four query types map to what the MCP tools execute: `searchNodes`
  (explore's `findAllSymbols` resolution core, limit 50 filtered to exact
  name/qualifiedName matches) + `getNodesByName`, `getCallers(id)` (depth 1),
  `getCallees(id)` (depth 1), `getImpactRadius(id, 2)` (tool default depth).

## Graph census — identical

| | sqlite | neug | diff |
|---|---|---|---|
| nodes | 9,027 | 9,027 | 0 (ID set fully common) |
| edges (identity tuple: source,target,kind,line,col,provenance) | 26,183 | 26,183 | 0 |
| edge metadata (among identity-matched) | — | — | 0 |

Node IDs are content-derived (`kind:hash(filePath:kind:name:line)`), so the
common ID set proves identical extraction and node identity across backends.

## Query parity — 60 sampled symbols

| query | strict agreement | note |
|---|---|---|
| explore resolution (search@50 → exact matches) | **60/60 = 100%** | what `codegraph_explore` consumes |
| explore exact-name (`getNodesByName`) | **60/60 = 100%** | |
| callers (node‖edge-kind tuples) | 58/60 = 96.7% | node-set agreement **60/60 = 100%** |
| callees (node‖edge-kind tuples) | 59/60 = 98.3% | node-set agreement **60/60 = 100%** |
| impact nodes (depth 2) | **60/60 = 100%** | |
| impact edges (depth 2) | **60/60 = 100%** | |
| search top-12 raw set (diagnostic) | 26/60 = 43.3% (element overlap 66.9%) | ranking cutoff, see classification (b) |

## Translation bugs found and fixed (category a)

1. **Falsy-collapse of stored 0 in edge readers** — all five edge readers
   mapped `row || undefined`, collapsing a legitimate stored `col=0` to
   `undefined` (SQLite keeps 0). Symptom: 459/26,183 edge identity diffs
   (every `imports` edge, `col=0` vs `null`). Fix: write `-1` sentinel for
   absent line/col (matches SQLite's `IFNULL(line,-1)` identity convention;
   the dialect coerces null INT64 params to 0), readers map `< 0 → undefined`.
   Result: 459 → 0 edge diffs.
2. **Search candidate pool coverage** — neug matched only
   `n.name CONTAINS <text>` (case-sensitive); SQLite unions an FTS5 match
   over id/name/qualified_name/docstring/signature (case-insensitive token
   prefixes, BM25 weights 20/5/1/2) with a case-insensitive LIKE over
   name+qualified_name, plus exact-name supplement. Symptom: methods
   reachable via `qualified_name` ("HttpClient.get"), case-folded matches,
   docstring mentions, and file-path words all missing from the pool
   (pool-level sqlite-only: 23 nodes across 8 probe queries). Fix: kind/
   language filters stay in-DB; text match moved to a JS-side
   case-insensitive substring scan over the same fields SQLite covers
   (file nodes also match file_path, mirroring the FTS `id` column).
   Result: pool-level sqlite-only 23 → 1 (the residual is engine bug E1).
   The neug pool is a superset where it differs (substring ⊇ token-prefix,
   e.g. "postprocessor" contains "processor" but has no `processor*` token).
3. **Pool cutoff order** — the pre-rescore slice to `limit*5` ran in storage
   order; for ubiquitous words ("get") docstring hits pushed exact name
   matches past the window SQLite's BM25 (name weight 20) keeps them inside
   of. Symptom: explore resolution lost 4 of 11 exact `get` definitions.
   Fix: sort the pool by best-matching field rank mirroring the BM25 column
   weights (name > qualified_name > signature > docstring > path) before
   slicing. Result: explore resolution 59/60 → 60/60.

## Residual diff classification

- **(b) Ranking / cutoff heuristics** — search top-12 raw-set agreement
  43.3% (element overlap 66.9%, avg result size 8.4 vs 8.5): SQLite ranks by
  BM25 over an FTS index; NeuG has no FTS, ranks by the shared JS
  multi-signal rescore (kindBonus + pathRelevance + nameMatchBonus) over a
  superset pool. Both pools now cover the same fields; the divergence is
  which borderline candidates land inside top-12. It does NOT propagate to
  explore behavior (resolution is exact-match-filtered: 100%) nor to
  callers/callees/impact (graph queries: 100%).
- **(c) Storage-engine edge ordering** — the 3 callers/callees tuple
  mismatches: both backends hold BOTH edges of a parallel pair
  (`instantiates` + `references` between the same nodes; census proves the
  edge sets identical); SQLite iterates in rowid/insertion order, NeuG in
  adjacency-storage order, and the shared tool layer's per-node dedupe keeps
  the FIRST edge's label. Node sets are identical (60/60); only the "via"
  label on one caller/callee row differs. No fix at the backend layer can
  reproduce rowid order; fixing it would require ordering guarantees the
  engine doesn't expose.

## Engine bugs in neug 0.1.2 (found via parity work, not fixable in the fork layer)

- **E1 — string reads truncate at 256 bytes.** Writes store the full value
  (CONTAINS sees it past byte 256), but values returned to JS are cut at
  256 bytes, for bound parameters AND inlined literals, on every read path
  (point query, full scan, even after reopen). Repro: store a 400-char
  ASCII string, `RETURN n.d` yields 256 chars. Corpus impact here: 58/9,027
  docstrings (0.64%) and 42/9,027 signatures (0.47%) exceed 256B; identity
  fields (name/qualified_name/file_path/decorators) and all edge metadata:
  0 affected. Consequence: text-search evidence beyond byte 256 is invisible
  (1 pool diff: `Handler` → `_extract_js_dir` docstring mention at ~byte
  350) and long docstrings/signatures display truncated. No read-side
  workaround exists (`substring()`/`substr()` absent from the dialect);
  a fork-side chunked-storage schema is possible but disproportionate for
  ~1% descriptive fields — recommended fix: engine side.
- **E2 — CONTAINS silently returns false** for strings containing newlines
  or non-ASCII bytes, even well under 256B (`'abc\nhandlers def' CONTAINS
  'handler'` → false). Search works around it via the JS scan; residual
  exposure: `iterateNodesByLanguageWithDecorator` (CONTAINS over decorators
  JSON — safe while decorator names stay ASCII/single-line) and
  `getNodesByNamePrefix` (STARTS WITH, nix-option path only).
- **E3 — known dialect limits** (probe-verified, already worked around):
  `length()` accepts RECURSIVE_REL only; LIMIT/SKIP take literals only;
  UNWIND with map params and multi-statement executes fail to compile;
  null INT64 params coerce to 0; composite primary keys unsupported.

## Verification artifacts

- Census/sample/diff data: workspace `parity/out/` (`*.stats.json`,
  `*.nodes.jsonl`, `*.edges.jsonl`, `sample.json`, `*.queries.jsonl`,
  `diff_report.json`); harness: `parity/parity_{index,sample,query,diff}.js`.
- `npx tsc --noEmit`: 0 errors. `npm run test:neug`: 83/83 (12 vocab tests
  from P2 + 4 search-coverage tests from P3 added to the pre-existing 67).
- SQLite default path: untouched — all changes are confined to
  `src/db/neug-backend.ts`, the `backend === 'neug'` branch of
  `CodeGraph.open()` in `src/index.ts`, and the neug test file.
