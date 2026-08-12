/**
 * NeuG Backend
 *
 * Drop-in replacement for QueryBuilder that stores the code graph in NeuG
 * (embedded graph database with Cypher). Implements the same public method
 * signatures so the rest of the codebase (GraphTraverser, MCP tools, etc.)
 * works unchanged via duck typing.
 *
 * Requires the `neug` npm package (N-API binding to NeuG C++).
 */

import {
  Node,
  Edge,
  FileRecord,
  UnresolvedReference,
  NodeKind,
  EdgeKind,
  Language,
  GraphStats,
  SearchOptions,
  SearchResult,
} from '../types';
import { safeJsonParse } from '../utils';
import { referenceNameTail } from './queries';
import { splitIdentifierSegments } from '../search/identifier-segments';
import { kindBonus, nameMatchBonus, scorePathRelevance } from '../search/query-utils';
import { parseQuery, boundedEditDistance } from '../search/query-parser';
import { isGeneratedFile } from '../extraction/generated-detection';

// NeuG types — imported dynamically, declared here for type safety

interface NeuGRawQueryResult {
  length(): number;
  hasNext(): boolean;
  getNext(): any[];
  getAt(index: number): any[];
}

interface NeuGConnection {
  execute(query: string, accessMode?: string, parameters?: Record<string, any> | null): NeuGQueryResult;
  close(): void;
}

class NeuGQueryResult implements Iterable<any[]> {
  private rows: any[][];
  readonly length: number;

  constructor(raw: NeuGRawQueryResult) {
    this.rows = [];
    const len = typeof raw.length === 'function' ? raw.length() : (raw as any).length;
    for (let i = 0; i < len; i++) {
      this.rows.push(raw.getAt(i));
    }
    this.length = this.rows.length;
  }

  toArray(): any[][] {
    return [...this.rows];
  }

  *[Symbol.iterator](): Iterator<any[]> {
    for (const row of this.rows) {
      yield row;
    }
  }
}

export class NeuGConnectionWrapper implements NeuGConnection {
  private raw: any;

  constructor(rawConn: any) {
    this.raw = rawConn;
  }

  execute(query: string, accessMode?: string, parameters?: Record<string, any> | null): NeuGQueryResult {
    const rawResult = this.raw.execute(query, accessMode, parameters);
    if (rawResult && typeof rawResult.getAt === 'function') {
      return new NeuGQueryResult(rawResult);
    }
    return rawResult;
  }

  close(): void {
    this.raw.close();
  }
}

// ---------------------------------------------------------------------------
// Schema DDL
// ---------------------------------------------------------------------------

const SCHEMA_DDL = [
  `CREATE NODE TABLE IF NOT EXISTS CodeNode (
    id STRING, kind STRING, name STRING, qualified_name STRING,
    file_path STRING, language STRING,
    start_line INT64, end_line INT64, start_column INT64, end_column INT64,
    docstring STRING, signature STRING, visibility STRING,
    is_exported INT64, is_async INT64, is_static INT64, is_abstract INT64,
    decorators STRING, type_parameters STRING, updated_at INT64,
    PRIMARY KEY(id)
  )`,
  // `generated` mirrors the SQLite files.generated column (schema v9): the
  // tool-generated flag consulted by getGeneratedPathsAmong /
  // countGeneratedFiles. Databases created before this column existed must
  // be rebuilt (CREATE ... IF NOT EXISTS won't add it).
  `CREATE NODE TABLE IF NOT EXISTS CodeFile (
    path STRING, content_hash STRING, language STRING,
    size INT64, modified_at INT64, indexed_at INT64, node_count INT64, errors STRING,
    generated INT64,
    PRIMARY KEY(path)
  )`,
  // ref_id is INT64 (not STRING) so the batched resolution loop's keyset
  // pagination (getUnresolvedReferencesBatchAfter: ref_id > ? ORDER BY
  // ref_id) enumerates in NUMERIC order. It is NOT named `id` because the
  // neug binder requires same-named properties to share one type across ALL
  // node tables, and CodeNode.id is STRING. status/name_tail mirror the
  // SQLite unresolved_refs lifecycle (#1240): rows are inserted 'pending',
  // a completed resolution pass deletes resolved ones and parks the rest as
  // 'failed' with their name tail for retry-on-redefinition.
  `CREATE NODE TABLE IF NOT EXISTS UnresolvedRef (
    ref_id INT64, from_node_id STRING, reference_name STRING, reference_kind STRING,
    line INT64, col INT64, candidates STRING, file_path STRING, language STRING,
    status STRING, name_tail STRING,
    PRIMARY KEY(ref_id)
  )`,
  `CREATE NODE TABLE IF NOT EXISTS ProjectMeta (
    key STRING, value STRING, updated_at INT64,
    PRIMARY KEY(key)
  )`,
  // Name-segment vocabulary (SQLite: name_segment_vocab, schema v7) — the
  // prose-word → symbol-name lookup behind the prompt hook's graph-derived
  // gate. SQLite's (segment, name) composite primary key has no Cypher
  // equivalent (single-property PKs only), so pair_id synthesizes it:
  // segment + '\x1f' + name. The separator is \x1f, NOT \x00: the N-API
  // binding truncates bound strings at NUL (probe-verified — distinct names
  // under one segment collapsed into a single row), and \x1f cannot collide
  // because segments are pure lowercase letter/digit runs (no punctuation).
  // MERGE on the PK reproduces INSERT OR IGNORE. name_len is materialized
  // because this dialect's length() only accepts RECURSIVE_REL — the
  // getNamesForSegment parity ORDER BY length(name) needs it stored.
  // Dedup is idempotent across sessions, so the write path can re-MERGE
  // freely; a full index clears the table at its start exactly like SQLite.
  `CREATE NODE TABLE IF NOT EXISTS NameSegmentVocab (
    pair_id STRING, segment STRING, name STRING, name_len INT64,
    PRIMARY KEY(pair_id)
  )`,
  `CREATE NODE TABLE IF NOT EXISTS SchemaVersion (
    version STRING, applied_at INT64, description STRING,
    PRIMARY KEY(version)
  )`,
  `CREATE REL TABLE IF NOT EXISTS CodeEdge (
    FROM CodeNode TO CodeNode,
    kind STRING, metadata STRING, line INT64, col INT64, provenance STRING
  )`,
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function rowToNode(row: any[]): Node {
  return {
    id: row[0],
    kind: row[1] as NodeKind,
    name: row[2],
    qualifiedName: row[3],
    filePath: row[4],
    language: row[5] as Language,
    startLine: row[6] ?? 0,
    endLine: row[7] ?? 0,
    startColumn: row[8] ?? 0,
    endColumn: row[9] ?? 0,
    docstring: row[10] ?? undefined,
    signature: row[11] ?? undefined,
    visibility: row[12] as Node['visibility'],
    isExported: row[13] === 1,
    isAsync: row[14] === 1,
    isStatic: row[15] === 1,
    isAbstract: row[16] === 1,
    decorators: row[17] ? safeJsonParse(row[17], undefined) : undefined,
    typeParameters: row[18] ? safeJsonParse(row[18], undefined) : undefined,
    updatedAt: row[19] ?? 0,
  };
}

function rowToFileRecord(row: any[]): FileRecord {
  return {
    path: row[0],
    contentHash: row[1],
    language: row[2] as Language,
    size: row[3] ?? 0,
    modifiedAt: row[4] ?? 0,
    indexedAt: row[5] ?? 0,
    nodeCount: row[6] ?? 0,
    errors: row[7] ? safeJsonParse(row[7], undefined) : undefined,
  };
}

function escapeCypherLiteral(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function cypherInList(values: readonly string[]): string {
  return '[' + values.map(v => `'${escapeCypherLiteral(v)}'`).join(', ') + ']';
}

/**
 * Edge identity key mirroring SQLite's UNIQUE idx_edges_identity columns
 * (source, target, kind, IFNULL(line,-1), IFNULL(col,-1)) — the dedup key
 * INSERT OR IGNORE conflicts on there. NeuG's CREATE has no conflict target,
 * so the write paths dedup against this key in-memory instead.
 */
function edgeIdentityKey(
  source: string, target: string, kind: string,
  line: number | undefined | null, col: number | undefined | null
): string {
  return `${source}\u0000${target}\u0000${kind}\u0000${line ?? -1}\u0000${col ?? -1}`;
}

/**
 * Chunk size for literal IN-lists. SQLite chunks under its bound-parameter
 * limit; NeuG's lists are inlined Cypher literals, so the chunking here
 * bounds QUERY SIZE instead (a few hundred escaped strings per statement).
 */
const NEUG_IN_CHUNK = 256;

function isLowValueFile(filePath: string): boolean {
  const lp = filePath.toLowerCase();
  return (
    /(?:^|\/)(tests?|__tests?__|spec)\//.test(lp) ||
    /_test\.go$/.test(lp) ||
    /(?:^|\/)test_[^/]+\.py$/.test(lp) ||
    /_test\.py$/.test(lp) ||
    /_spec\.rb$/.test(lp) ||
    /_test\.rb$/.test(lp) ||
    /\.(test|spec)\.[jt]sx?$/.test(lp) ||
    /(test|spec|tests)\.(java|kt|scala)$/.test(lp) ||
    /(tests?|spec)\.cs$/.test(lp) ||
    /tests?\.swift$/.test(lp) ||
    /_test\.dart$/.test(lp) ||
    isGeneratedFile(filePath)
  );
}

function rowToUnresolved(row: any[]): UnresolvedReference {
  return {
    // row[0] is the INT64 primary key — surfaced as rowId so the batched
    // resolution loop's cleanup targets exactly the rows it processed
    // (deleteReferencesByRowIds / markReferencesFailedByRowIds, #1269).
    rowId: Number(row[0]),
    fromNodeId: row[1],
    referenceName: row[2],
    referenceKind: row[3] as EdgeKind,
    line: row[4],
    column: row[5],
    candidates: row[6] ? safeJsonParse(row[6], undefined) : undefined,
    filePath: row[7],
    language: row[8] as Language,
  };
}


// ---------------------------------------------------------------------------
// NeuGQueryBuilder
// ---------------------------------------------------------------------------

export class NeuGQueryBuilder {
  private conn: NeuGConnection;
  private nodeCache: Map<string, Node> = new Map();
  private readonly maxCacheSize = 1000;
  private unresolvedIdCounter = 0;
  private unresolvedIdSeeded = false;
  /** Normalized project-name tokens (#720) — parity with QueryBuilder. */
  private projectNameTokens: Set<string> = new Set();
  /**
   * Session-dedupe for the segment vocabulary write path — the same bound
   * set QueryBuilder.collectNameSegmentRows keeps, so a name indexed twice
   * in one session (re-index, updateNode) costs one segmentation and one
   * MERGE batch, not one per write.
   */
  private segmentedNames: Set<string> = new Set();
  private static readonly MAX_SEGMENTED_NAMES = 65536;
  /**
   * Synthetic edge-id registry for the rebind pass. SQLite edges have a
   * rowid primary key that getResolutionEdgesByTargetName returns and
   * deleteEdgesByIds consumes; NeuG rels have no such key, so edges loaded
   * by getResolutionEdgesByTargetName are assigned session-unique ids here
   * and deleteEdgesByIds matches them back by their full property tuple.
   */
  private edgeIdCounter = 0;
  private edgeIdMap = new Map<number, {
    source: string; target: string; kind: string;
    metadata: string; line: number; col: number; provenance: string;
  }>();

  constructor(conn: NeuGConnection) {
    this.conn = conn;
  }

  /**
   * Next UnresolvedRef primary key. Lazily seeded from max(id) so a fresh
   * QueryBuilder over an EXISTING database continues above the stored keys
   * instead of restarting at 1 and colliding with them.
   */
  private nextUnresolvedId(): number {
    if (!this.unresolvedIdSeeded) {
      this.unresolvedIdSeeded = true;
      try {
        const rows = this.conn.execute('MATCH (r:UnresolvedRef) RETURN max(r.ref_id)', 'read').toArray();
        const maxId = rows[0]?.[0];
        if (maxId !== null && maxId !== undefined) {
          this.unresolvedIdCounter = Number(maxId);
        }
      } catch {
        // Fresh database (or table not yet created) — start from 0.
      }
    }
    this.unresolvedIdCounter++;
    return this.unresolvedIdCounter;
  }

  /**
   * Initialize the NeuG schema (called once after database creation)
   */
  initSchema(): void {
    for (const ddl of SCHEMA_DDL) {
      this.conn.execute(ddl, 'schema');
    }
  }

  // ===========================================================================
  // Node Operations
  // ===========================================================================

  insertNode(node: Node): void {
    if (!node.id || !node.kind || !node.name || !node.filePath || !node.language) {
      return;
    }
    this.nodeCache.delete(node.id);
    const params = {
      id: node.id,
      kind: node.kind,
      name: node.name,
      qualifiedName: node.qualifiedName ?? node.name,
      filePath: node.filePath,
      language: node.language,
      startLine: node.startLine ?? 0,
      endLine: node.endLine ?? 0,
      startColumn: node.startColumn ?? 0,
      endColumn: node.endColumn ?? 0,
      docstring: node.docstring ?? '',
      signature: node.signature ?? '',
      visibility: node.visibility ?? '',
      isExported: node.isExported ? 1 : 0,
      isAsync: node.isAsync ? 1 : 0,
      isStatic: node.isStatic ? 1 : 0,
      isAbstract: node.isAbstract ? 1 : 0,
      decorators: node.decorators ? JSON.stringify(node.decorators) : '',
      typeParameters: node.typeParameters ? JSON.stringify(node.typeParameters) : '',
      updatedAt: node.updatedAt ?? Date.now(),
    };
    const setClause = `
         n.kind = $kind, n.name = $name, n.qualified_name = $qualifiedName,
         n.file_path = $filePath, n.language = $language,
         n.start_line = $startLine, n.end_line = $endLine,
         n.start_column = $startColumn, n.end_column = $endColumn,
         n.docstring = $docstring, n.signature = $signature, n.visibility = $visibility,
         n.is_exported = $isExported, n.is_async = $isAsync,
         n.is_static = $isStatic, n.is_abstract = $isAbstract,
         n.decorators = $decorators, n.type_parameters = $typeParameters,
         n.updated_at = $updatedAt`;
    this.conn.execute(
      `MERGE (n:CodeNode {id: $id})
       ON CREATE SET ${setClause}
       ON MATCH SET ${setClause}`,
      'update', params
    );

    // Segment vocabulary rides the same write path as the node it describes —
    // parity with QueryBuilder.insertNode. insertNodes/updateNode both funnel
    // through here, so this single hook covers every node write. Deletes
    // intentionally leave orphan rows (re-verified against nodes before use);
    // a full index clears the table at its start. file/import kinds are
    // excluded — see the QueryBuilder.insertNode rationale.
    if (this.isSegmentableKind(node.kind)) this.insertNameSegments(node.name);
  }

  insertNodes(nodes: Node[]): void {
    for (const node of nodes) {
      this.insertNode(node);
    }
  }

  updateNode(node: Node): void {
    this.insertNode(node);
  }

  deleteNode(id: string): void {
    this.nodeCache.delete(id);
    this.conn.execute(
      `MATCH (n:CodeNode {id: $id}) DETACH DELETE n`,
      'update', { id }
    );
  }

  deleteNodesByFile(filePath: string): void {
    for (const [id, node] of this.nodeCache) {
      if (node.filePath === filePath) this.nodeCache.delete(id);
    }
    this.conn.execute(
      `MATCH (n:CodeNode {file_path: $fp}) DETACH DELETE n`,
      'update', { fp: filePath }
    );
  }

  getNodeById(id: string): Node | null {
    if (this.nodeCache.has(id)) {
      const cached = this.nodeCache.get(id)!;
      this.nodeCache.delete(id);
      this.nodeCache.set(id, cached);
      return cached;
    }
    const result = this.conn.execute(
      `MATCH (n:CodeNode {id: $id})
       RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
              n.start_line, n.end_line, n.start_column, n.end_column,
              n.docstring, n.signature, n.visibility,
              n.is_exported, n.is_async, n.is_static, n.is_abstract,
              n.decorators, n.type_parameters, n.updated_at`,
      'read', { id }
    );
    if (result.length === 0) return null;
    const node = rowToNode(result.toArray()[0]!);
    this.cacheNode(node);
    return node;
  }

  getNodesByIds(ids: readonly string[]): Map<string, Node> {
    const out = new Map<string, Node>();
    if (ids.length === 0) return out;

    const misses: string[] = [];
    for (const id of ids) {
      const cached = this.nodeCache.get(id);
      if (cached !== undefined) {
        this.nodeCache.delete(id);
        this.nodeCache.set(id, cached);
        out.set(id, cached);
      } else {
        misses.push(id);
      }
    }
    if (misses.length === 0) return out;

    const result = this.conn.execute(
      `MATCH (n:CodeNode) WHERE n.id IN ${cypherInList(misses)}
       RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
              n.start_line, n.end_line, n.start_column, n.end_column,
              n.docstring, n.signature, n.visibility,
              n.is_exported, n.is_async, n.is_static, n.is_abstract,
              n.decorators, n.type_parameters, n.updated_at`,
      'read'
    );
    for (const row of result) {
      const node = rowToNode(row);
      out.set(node.id, node);
      this.cacheNode(node);
    }
    return out;
  }

  private cacheNode(node: Node): void {
    if (this.nodeCache.size >= this.maxCacheSize) {
      const firstKey = this.nodeCache.keys().next().value;
      if (firstKey) this.nodeCache.delete(firstKey);
    }
    this.nodeCache.set(node.id, node);
  }

  clearCache(): void {
    this.nodeCache.clear();
  }

  getNodesByFile(filePath: string): Node[] {
    const result = this.conn.execute(
      `MATCH (n:CodeNode {file_path: $fp})
       RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
              n.start_line, n.end_line, n.start_column, n.end_column,
              n.docstring, n.signature, n.visibility,
              n.is_exported, n.is_async, n.is_static, n.is_abstract,
              n.decorators, n.type_parameters, n.updated_at
       ORDER BY n.start_line`,
      'read', { fp: filePath }
    );
    return result.toArray().map(rowToNode);
  }

  getNodesByKind(kind: NodeKind): Node[] {
    const result = this.conn.execute(
      `MATCH (n:CodeNode {kind: $kind})
       RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
              n.start_line, n.end_line, n.start_column, n.end_column,
              n.docstring, n.signature, n.visibility,
              n.is_exported, n.is_async, n.is_static, n.is_abstract,
              n.decorators, n.type_parameters, n.updated_at`,
      'read', { kind }
    );
    return result.toArray().map(rowToNode);
  }

  getAllNodes(): Node[] {
    const result = this.conn.execute(
      `MATCH (n:CodeNode)
       RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
              n.start_line, n.end_line, n.start_column, n.end_column,
              n.docstring, n.signature, n.visibility,
              n.is_exported, n.is_async, n.is_static, n.is_abstract,
              n.decorators, n.type_parameters, n.updated_at`,
      'read'
    );
    return result.toArray().map(rowToNode);
  }

  getNodesByName(name: string): Node[] {
    const result = this.conn.execute(
      // ORDER BY is load-bearing (CG-33): resolution binds an ambiguous
      // reference to the FIRST candidate, and (file_path, start_line) is a
      // property of the code — matches the SQLite reader so both backends
      // pick the same candidate.
      `MATCH (n:CodeNode {name: $name})
       RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
              n.start_line, n.end_line, n.start_column, n.end_column,
              n.docstring, n.signature, n.visibility,
              n.is_exported, n.is_async, n.is_static, n.is_abstract,
              n.decorators, n.type_parameters, n.updated_at
       ORDER BY n.file_path, n.start_line`,
      'read', { name }
    );
    return result.toArray().map(rowToNode);
  }

  getNodesByQualifiedNameExact(qualifiedName: string): Node[] {
    const result = this.conn.execute(
      `MATCH (n:CodeNode {qualified_name: $qn})
       RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
              n.start_line, n.end_line, n.start_column, n.end_column,
              n.docstring, n.signature, n.visibility,
              n.is_exported, n.is_async, n.is_static, n.is_abstract,
              n.decorators, n.type_parameters, n.updated_at`,
      'read', { qn: qualifiedName }
    );
    return result.toArray().map(rowToNode);
  }

  getNodesByLowerName(lowerName: string): Node[] {
    const result = this.conn.execute(
      `MATCH (n:CodeNode) WHERE lower(n.name) = $ln
       RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
              n.start_line, n.end_line, n.start_column, n.end_column,
              n.docstring, n.signature, n.visibility,
              n.is_exported, n.is_async, n.is_static, n.is_abstract,
              n.decorators, n.type_parameters, n.updated_at`,
      'read', { ln: lowerName }
    );
    return result.toArray().map(rowToNode);
  }

  searchNodes(query: string, options: SearchOptions = {}): SearchResult[] {
    const { limit = 100 } = options;

    const parsed = parseQuery(query);
    const mergedKinds =
      parsed.kinds.length > 0
        ? Array.from(new Set([...(options.kinds ?? []), ...parsed.kinds]))
        : options.kinds;
    const mergedLanguages =
      parsed.languages.length > 0
        ? Array.from(new Set([...(options.languages ?? []), ...parsed.languages]))
        : options.languages;
    const pathFilters = parsed.pathFilters;
    const nameFilters = parsed.nameFilters;
    const text = parsed.text;
    const kinds = mergedKinds;
    const languages = mergedLanguages;

    let results: SearchResult[] = [];

    if (text) {
      // SQLite's candidate pool is an FTS5 match over id/name/qualified_name/
      // docstring/signature (case-insensitive token prefixes, BM25 weights
      // 20/5/1/2) UNION a case-insensitive LIKE substring over name +
      // qualified_name. NeuG has no FTS, and the engine's CONTAINS is
      // unreliable as a substitute — probe-verified to silently return false
      // on strings with newlines, non-ASCII bytes, or ~1KB+ in length, which
      // describes most docstrings. So: kind/language filters run in-DB
      // (reliable equality predicates) and the text match is a JS-side
      // case-insensitive substring scan over the same fields SQLite covers.
      // File-node ids are "file:<relative path>", so FTS matches path words
      // for file nodes — mirrored via file_path. BM25 ranking can't be
      // reproduced; the shared multi-signal rescore below does the ordering.
      const terms = text.split(/\s+/).filter(t => t.length > 0).map(t => t.toLowerCase());
      let cypher = `MATCH (n:CodeNode)`;
      const conds: string[] = [];
      if (kinds && kinds.length > 0) {
        conds.push(`n.kind IN ${cypherInList(kinds)}`);
      }
      if (languages && languages.length > 0) {
        conds.push(`n.language IN ${cypherInList(languages)}`);
      }
      if (conds.length > 0) cypher += ` WHERE ${conds.join(' AND ')}`;
      cypher += ` RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
                         n.start_line, n.end_line, n.start_column, n.end_column,
                         n.docstring, n.signature, n.visibility,
                         n.is_exported, n.is_async, n.is_static, n.is_abstract,
                         n.decorators, n.type_parameters, n.updated_at`;
      const r = this.conn.execute(cypher, 'read');
      // Field rank mirrors SQLite's BM25 column weights — name(20) >
      // qualified_name(5) > signature(2) > docstring(1), id(0, here the file
      // path of file nodes) lowest. Sorting the pool by best-matching field
      // before the slice keeps exact name matches inside the fetch window
      // even for ubiquitous words ("get"), approximating BM25's name
      // dominance; a bare storage-order slice buries them under docstring
      // hits and drops them past the cutoff explore resolves from.
      const textOf = (row: any[]): string[] => [
        (row[2] ?? '').toLowerCase(),  // name
        (row[3] ?? '').toLowerCase(),  // qualified_name
        (row[11] ?? '').toLowerCase(), // signature
        (row[10] ?? '').toLowerCase(), // docstring
      ];
      const bestFieldRank = (row: any[]): number => {
        const fields = textOf(row);
        for (let i = 0; i < fields.length; i++) {
          if (terms.some(t => fields[i]!.includes(t))) return i;
        }
        return 4; // file-path-only match
      };
      const matched = r.toArray().filter(row => {
        if (terms.some(t => textOf(row).some(f => f.includes(t)))) return true;
        const filePath = row[1] === 'file' ? (row[4] ?? '').toLowerCase() : '';
        return filePath !== '' && terms.some(t => filePath.includes(t));
      });
      matched.sort((a, b) => bestFieldRank(a) - bestFieldRank(b));
      results = matched.slice(0, limit * 5).map(row => ({ node: rowToNode(row), score: 1 }));
    } else {
      // Filter-only search
      let cypher = `MATCH (n:CodeNode) WHERE true`;
      if (kinds && kinds.length > 0) {
        cypher += ` AND n.kind IN ${cypherInList(kinds)}`;
      }
      if (languages && languages.length > 0) {
        cypher += ` AND n.language IN ${cypherInList(languages)}`;
      }
      cypher += ` RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
                         n.start_line, n.end_line, n.start_column, n.end_column,
                         n.docstring, n.signature, n.visibility,
                         n.is_exported, n.is_async, n.is_static, n.is_abstract,
                         n.decorators, n.type_parameters, n.updated_at
                  ORDER BY n.name LIMIT ${limit * 5}`;
      const r = this.conn.execute(cypher, 'read');
      results = r.toArray().map(row => ({ node: rowToNode(row), score: 1 }));
    }

    // Fuzzy fallback when CONTAINS found nothing
    if (results.length === 0 && text && text.length >= 3) {
      const allNames = this.getAllNodeNames();
      const lowered = text.toLowerCase();
      const maxDist = lowered.length <= 4 ? 1 : 2;
      const candidates: Array<{ name: string; dist: number }> = [];
      for (const name of allNames) {
        const dist = boundedEditDistance(name.toLowerCase(), lowered, maxDist);
        if (dist <= maxDist) candidates.push({ name, dist });
      }
      candidates.sort((a, b) => a.dist - b.dist);
      for (const c of candidates.slice(0, limit * 2)) {
        if (results.length >= limit) break;
        const nodes = this.getNodesByName(c.name);
        for (const node of nodes) {
          results.push({ node, score: 1 / (c.dist + 1) });
        }
      }
    }

    // Multi-signal scoring
    if (results.length > 0 && (text || query)) {
      const scoringQuery = text || query;
      results = results.map(r => ({
        ...r,
        score: r.score
          + kindBonus(r.node.kind)
          + scorePathRelevance(r.node.filePath, scoringQuery)
          + nameMatchBonus(r.node.name, scoringQuery),
      }));
      results.sort((a, b) => b.score - a.score);
      if (results.length > limit) results = results.slice(0, limit);
    }

    // Apply path: + name: filters
    if (pathFilters.length > 0) {
      const lowered = pathFilters.map(p => p.toLowerCase());
      results = results.filter(r => {
        const fp = r.node.filePath.toLowerCase();
        return lowered.some(p => fp.includes(p));
      });
    }
    if (nameFilters.length > 0) {
      const lowered = nameFilters.map(n => n.toLowerCase());
      results = results.filter(r => {
        const nm = r.node.name.toLowerCase();
        return lowered.some(n => nm.includes(n));
      });
    }

    return results;
  }

  // ===========================================================================
  // Edge Operations
  // ===========================================================================

  insertEdge(edge: Edge): void {
    this.conn.execute(
      `MATCH (a:CodeNode {id: $src}), (b:CodeNode {id: $tgt})
       CREATE (a)-[:CodeEdge {kind: $kind, metadata: $metadata, line: $line, col: $col, provenance: $provenance}]->(b)`,
      'update',
      {
        src: edge.source,
        tgt: edge.target,
        kind: edge.kind,
        metadata: edge.metadata ? JSON.stringify(edge.metadata) : '',
        // -1 sentinel for absent line/col (NOT 0): SQLite keeps NULL and 0
        // distinct edges apart (IFNULL(line,-1) in the identity index) and
        // real col=0 edges exist; this dialect coerces null params to 0 for
        // INT64, so -1 carries "absent" (matches edgeIdentityKey's ?? -1).
        // Readers map it back to undefined.
        line: edge.line ?? -1,
        col: edge.column ?? -1,
        provenance: edge.provenance ?? '',
      }
    );
  }

  insertEdges(edges: Edge[]): void {
    // Identity-dedup within the batch: SQLite's edges table dedups through
    // the UNIQUE identity index (source, target, kind, line, col) that
    // INSERT OR IGNORE conflicts on (#1034); NeuG's CREATE has no conflict
    // target, so the same edge emitted twice in one batch would otherwise
    // materialize as duplicate rels.
    const seen = new Set<string>();
    for (const edge of edges) {
      const key = edgeIdentityKey(edge.source, edge.target, edge.kind, edge.line, edge.column);
      if (seen.has(key)) continue;
      seen.add(key);
      this.insertEdge(edge);
    }
  }

  /**
   * Store one file's whole extraction bundle — nodes, edges, unresolved refs,
   * and the file record. The NeuG counterpart of QueryBuilder.storeFileBundle
   * (the bulk-index path calls this once per file, in file order). Edges MUST
   * already be endpoint-filtered by the caller, exactly as on the SQLite path.
   * NeuG connections auto-commit per statement, so there is no transaction to
   * wrap; a mid-bundle failure leaves a partial file that the next sync's
   * per-file delete+re-store heals.
   */
  storeFileBundle(bundle: {
    nodes: Node[];
    edges: Edge[];
    refs: UnresolvedReference[];
    file: FileRecord;
  }): void {
    this.insertNodes(bundle.nodes);
    if (bundle.edges.length > 0) this.insertEdges(bundle.edges);
    if (bundle.refs.length > 0) this.insertUnresolvedRefsBatch(bundle.refs);
    this.upsertFile(bundle.file);
  }

  deleteEdgesBySource(sourceId: string): void {
    this.conn.execute(
      `MATCH (a:CodeNode {id: $src})-[e:CodeEdge]->() DELETE e`,
      'update', { src: sourceId }
    );
  }

  getOutgoingEdges(sourceId: string, kinds?: EdgeKind[], provenance?: string): Edge[] {
    let cypher = `MATCH (a:CodeNode {id: $src})-[e:CodeEdge]->(b:CodeNode)`;
    const params: Record<string, any> = { src: sourceId };
    const conditions: string[] = [];

    if (kinds && kinds.length > 0) {
      conditions.push(`e.kind IN ${cypherInList(kinds)}`);
    }
    if (provenance) {
      conditions.push('e.provenance = $prov');
      params.prov = provenance;
    }
    if (conditions.length > 0) {
      cypher += ` WHERE ${conditions.join(' AND ')}`;
    }
    cypher += ` RETURN e.kind, e.metadata, e.line, e.col, e.provenance, a.id, b.id`;

    const result = this.conn.execute(cypher, 'read', params);
    return result.toArray().map(row => ({
      source: row[5],
      target: row[6],
      kind: row[0] as EdgeKind,
      metadata: row[1] ? safeJsonParse(row[1], undefined) : undefined,
      line: row[2] >= 0 ? row[2] : undefined,
      column: row[3] >= 0 ? row[3] : undefined,
      provenance: row[4] ? row[4] as Edge['provenance'] : undefined,
    }));
  }

  getIncomingEdges(targetId: string, kinds?: EdgeKind[]): Edge[] {
    let cypher = `MATCH (a:CodeNode)-[e:CodeEdge]->(b:CodeNode {id: $tgt})`;
    const params: Record<string, any> = { tgt: targetId };

    if (kinds && kinds.length > 0) {
      cypher += ` WHERE e.kind IN ${cypherInList(kinds)}`;
    }
    cypher += ` RETURN e.kind, e.metadata, e.line, e.col, e.provenance, a.id, b.id`;

    const result = this.conn.execute(cypher, 'read', params);
    return result.toArray().map(row => ({
      source: row[5],
      target: row[6],
      kind: row[0] as EdgeKind,
      metadata: row[1] ? safeJsonParse(row[1], undefined) : undefined,
      line: row[2] >= 0 ? row[2] : undefined,
      column: row[3] >= 0 ? row[3] : undefined,
      provenance: row[4] ? row[4] as Edge['provenance'] : undefined,
    }));
  }

  findEdgesBetweenNodes(nodeIds: string[], kinds?: EdgeKind[]): Edge[] {
    if (nodeIds.length === 0) return [];

    const idList = cypherInList(nodeIds);
    let cypher = `MATCH (a:CodeNode)-[e:CodeEdge]->(b:CodeNode)
                  WHERE a.id IN ${idList} AND b.id IN ${idList}`;

    if (kinds && kinds.length > 0) {
      cypher += ` AND e.kind IN ${cypherInList(kinds)}`;
    }
    cypher += ` RETURN e.kind, e.metadata, e.line, e.col, e.provenance, a.id, b.id`;

    const result = this.conn.execute(cypher, 'read');
    return result.toArray().map(row => ({
      source: row[5],
      target: row[6],
      kind: row[0] as EdgeKind,
      metadata: row[1] ? safeJsonParse(row[1], undefined) : undefined,
      line: row[2] >= 0 ? row[2] : undefined,
      column: row[3] >= 0 ? row[3] : undefined,
      provenance: row[4] ? row[4] as Edge['provenance'] : undefined,
    }));
  }

  // ===========================================================================
  // File Operations
  // ===========================================================================

  upsertFile(file: FileRecord): void {
    const params = {
      path: file.path,
      contentHash: file.contentHash,
      language: file.language,
      size: file.size,
      modifiedAt: file.modifiedAt,
      indexedAt: file.indexedAt,
      nodeCount: file.nodeCount,
      errors: file.errors ? JSON.stringify(file.errors) : '',
      // Always REWRITTEN — a file that loses its banner in an edit must lose
      // the flag on the next sync (parity with SQLite upsertFile).
      generated: file.generated ? 1 : 0,
    };
    const setClause = `
         f.content_hash = $contentHash, f.language = $language,
         f.size = $size, f.modified_at = $modifiedAt, f.indexed_at = $indexedAt,
         f.node_count = $nodeCount, f.errors = $errors, f.generated = $generated`;
    this.conn.execute(
      `MERGE (f:CodeFile {path: $path})
       ON CREATE SET ${setClause}
       ON MATCH SET ${setClause}`,
      'update', params
    );
  }

  deleteFile(filePath: string): void {
    this.deleteNodesByFile(filePath);
    this.conn.execute(
      `MATCH (f:CodeFile {path: $path}) DELETE f`,
      'update', { path: filePath }
    );
  }

  getFileByPath(filePath: string): FileRecord | null {
    const result = this.conn.execute(
      `MATCH (f:CodeFile {path: $path})
       RETURN f.path, f.content_hash, f.language, f.size, f.modified_at,
              f.indexed_at, f.node_count, f.errors`,
      'read', { path: filePath }
    );
    if (result.length === 0) return null;
    return rowToFileRecord(result.toArray()[0]!);
  }

  getAllFiles(): FileRecord[] {
    const result = this.conn.execute(
      `MATCH (f:CodeFile)
       RETURN f.path, f.content_hash, f.language, f.size, f.modified_at,
              f.indexed_at, f.node_count, f.errors
       ORDER BY f.path`,
      'read'
    );
    return result.toArray().map(rowToFileRecord);
  }

  getStaleFiles(currentHashes: Map<string, string>): FileRecord[] {
    const files = this.getAllFiles();
    return files.filter(f => {
      const currentHash = currentHashes.get(f.path);
      return currentHash && currentHash !== f.contentHash;
    });
  }

  getAllFilePaths(): string[] {
    const result = this.conn.execute(
      `MATCH (f:CodeFile) RETURN f.path ORDER BY f.path`,
      'read'
    );
    return result.toArray().map(row => row[0]);
  }

  // ===========================================================================
  // Unresolved References
  // ===========================================================================

  insertUnresolvedRef(ref: UnresolvedReference): void {
    this.conn.execute(
      `CREATE (r:UnresolvedRef {
        ref_id: $id, from_node_id: $fromNodeId, reference_name: $refName,
        reference_kind: $refKind, line: $line, col: $col,
        candidates: $candidates, file_path: $filePath, language: $language,
        status: 'pending', name_tail: ''
      })`,
      'update',
      {
        id: this.nextUnresolvedId(),
        fromNodeId: ref.fromNodeId,
        refName: ref.referenceName,
        refKind: ref.referenceKind,
        line: ref.line,
        col: ref.column,
        candidates: ref.candidates ? JSON.stringify(ref.candidates) : '',
        filePath: ref.filePath ?? '',
        language: ref.language ?? 'unknown',
      }
    );
  }

  insertUnresolvedRefsBatch(refs: UnresolvedReference[]): void {
    for (const ref of refs) {
      this.insertUnresolvedRef(ref);
    }
  }

  deleteUnresolvedByNode(nodeId: string): void {
    this.conn.execute(
      `MATCH (r:UnresolvedRef {from_node_id: $nodeId}) DELETE r`,
      'update', { nodeId }
    );
  }

  getUnresolvedByName(name: string): UnresolvedReference[] {
    const result = this.conn.execute(
      `MATCH (r:UnresolvedRef {reference_name: $name})
       RETURN r.ref_id, r.from_node_id, r.reference_name, r.reference_kind,
              r.line, r.col, r.candidates, r.file_path, r.language`,
      'read', { name }
    );
    return result.toArray().map(rowToUnresolved);
  }

  getUnresolvedReferences(): UnresolvedReference[] {
    const result = this.conn.execute(
      `MATCH (r:UnresolvedRef)
       RETURN r.ref_id, r.from_node_id, r.reference_name, r.reference_kind,
              r.line, r.col, r.candidates, r.file_path, r.language`,
      'read'
    );
    return result.toArray().map(rowToUnresolved);
  }

  getUnresolvedReferencesCount(): number {
    // PENDING only — mirrors SQLite: rows parked as 'failed' by a completed
    // pass are retry candidates for the #1240 sweep, not outstanding work.
    const result = this.conn.execute(
      `MATCH (r:UnresolvedRef) WHERE r.status = 'pending' RETURN count(r)`,
      'read'
    );
    return result.toArray()[0]?.[0] ?? 0;
  }

  getUnresolvedReferencesBatch(offset: number, limit: number): UnresolvedReference[] {
    // PENDING rows in stable id order — mirrors the SQLite reader the
    // pipelined resolution loop prefetches against.
    const result = this.conn.execute(
      `MATCH (r:UnresolvedRef) WHERE r.status = 'pending'
       RETURN r.ref_id, r.from_node_id, r.reference_name, r.reference_kind,
              r.line, r.col, r.candidates, r.file_path, r.language
       ORDER BY r.ref_id SKIP ${offset} LIMIT ${limit}`,
      'read'
    );
    return result.toArray().map(rowToUnresolved);
  }

  getUnresolvedReferencesByFiles(filePaths: string[]): UnresolvedReference[] {
    if (filePaths.length === 0) return [];
    const result = this.conn.execute(
      `MATCH (r:UnresolvedRef) WHERE r.file_path IN ${cypherInList(filePaths)}
       RETURN r.ref_id, r.from_node_id, r.reference_name, r.reference_kind,
              r.line, r.col, r.candidates, r.file_path, r.language`,
      'read'
    );
    return result.toArray().map(rowToUnresolved);
  }

  clearUnresolvedReferences(): void {
    this.conn.execute(
      `MATCH (r:UnresolvedRef) DELETE r`,
      'update'
    );
  }

  deleteResolvedReferences(fromNodeIds: string[]): void {
    if (fromNodeIds.length === 0) return;
    this.conn.execute(
      `MATCH (r:UnresolvedRef) WHERE r.from_node_id IN ${cypherInList(fromNodeIds)} DELETE r`,
      'update'
    );
  }

  deleteSpecificResolvedReferences(refs: Array<{ fromNodeId: string; referenceName: string; referenceKind: string }>): void {
    for (const ref of refs) {
      this.conn.execute(
        `MATCH (r:UnresolvedRef {from_node_id: $fni, reference_name: $rn, reference_kind: $rk}) DELETE r`,
        'update', { fni: ref.fromNodeId, rn: ref.referenceName, rk: ref.referenceKind }
      );
    }
  }

  // ===========================================================================
  // Statistics
  // ===========================================================================

  getStats(): GraphStats {
    const nodeCountResult = this.conn.execute(
      `MATCH (n:CodeNode) RETURN count(n)`, 'read'
    );
    const edgeCountResult = this.conn.execute(
      `MATCH ()-[e:CodeEdge]->() RETURN count(e)`, 'read'
    );
    const fileCountResult = this.conn.execute(
      `MATCH (f:CodeFile) RETURN count(f)`, 'read'
    );

    const nodeCount = nodeCountResult.toArray()[0]?.[0] ?? 0;
    const edgeCount = edgeCountResult.toArray()[0]?.[0] ?? 0;
    const fileCount = fileCountResult.toArray()[0]?.[0] ?? 0;

    const nodesByKind = {} as Record<NodeKind, number>;
    const nkResult = this.conn.execute(
      `MATCH (n:CodeNode) RETURN n.kind, count(n) ORDER BY n.kind`,
      'read'
    );
    for (const row of nkResult) {
      nodesByKind[row[0] as NodeKind] = row[1];
    }

    const edgesByKind = {} as Record<EdgeKind, number>;
    const ekResult = this.conn.execute(
      `MATCH ()-[e:CodeEdge]->() RETURN e.kind, count(e) ORDER BY e.kind`,
      'read'
    );
    for (const row of ekResult) {
      edgesByKind[row[0] as EdgeKind] = row[1];
    }

    const filesByLanguage = {} as Record<Language, number>;
    const flResult = this.conn.execute(
      `MATCH (f:CodeFile) RETURN f.language, count(f) ORDER BY f.language`,
      'read'
    );
    for (const row of flResult) {
      filesByLanguage[row[0] as Language] = row[1];
    }

    return {
      nodeCount,
      edgeCount,
      fileCount,
      nodesByKind,
      edgesByKind,
      filesByLanguage,
      dbSizeBytes: 0,
      walSizeBytes: 0, // NeuG has no WAL sidecar
      lastUpdated: Date.now(),
    };
  }

  getAllNodeNames(): string[] {
    const result = this.conn.execute(
      `MATCH (n:CodeNode) RETURN DISTINCT n.name`,
      'read'
    );
    return result.toArray().map(row => row[0]);
  }

  // ===========================================================================
  // Project Metadata
  // ===========================================================================

  getMetadata(key: string): string | null {
    const result = this.conn.execute(
      `MATCH (m:ProjectMeta {key: $key}) RETURN m.value`,
      'read', { key }
    );
    if (result.length === 0) return null;
    return result.toArray()[0]![0];
  }

  setMetadata(key: string, value: string): void {
    const ts = Date.now();
    this.conn.execute(
      `MERGE (m:ProjectMeta {key: $key})
       ON CREATE SET m.value = $val, m.updated_at = $ts
       ON MATCH SET m.value = $val, m.updated_at = $ts`,
      'update', { key, val: value, ts }
    );
  }

  getAllMetadata(): Record<string, string> {
    const result = this.conn.execute(
      `MATCH (m:ProjectMeta) RETURN m.key, m.value`,
      'read'
    );
    const out: Record<string, string> = {};
    for (const row of result) {
      out[row[0]] = row[1];
    }
    return out;
  }

  // ===========================================================================
  // Additional Query Methods (needed by GraphQueryManager, ContextBuilder, MCP)
  // ===========================================================================

  getNodeAndEdgeCount(): { nodes: number; edges: number } {
    const nc = this.conn.execute('MATCH (n:CodeNode) RETURN count(n)', 'read');
    const ec = this.conn.execute('MATCH ()-[e:CodeEdge]->() RETURN count(e)', 'read');
    return { nodes: nc.toArray()[0]?.[0] ?? 0, edges: ec.toArray()[0]?.[0] ?? 0 };
  }

  getDominantFile(): { filePath: string; edgeCount: number; nextEdgeCount: number } | null {
    const result = this.conn.execute(
      `MATCH (n:CodeNode)-[e:CodeEdge]-(m:CodeNode)
       WHERE n.file_path = m.file_path
       RETURN n.file_path, count(e) AS edge_count
       ORDER BY edge_count DESC LIMIT 20`,
      'read'
    );
    const rows = result.toArray().filter(r => r[0] && !isLowValueFile(r[0]));
    if (rows.length === 0 || rows[0]![1] < 20) return null;
    return {
      filePath: rows[0]![0],
      edgeCount: rows[0]![1],
      nextEdgeCount: rows[1]?.[1] ?? 0,
    };
  }

  getTopRouteFile(): { filePath: string; routeCount: number; totalRoutes: number } | null {
    const result = this.conn.execute(
      `MATCH (n:CodeNode {kind: 'route'})
       RETURN n.file_path, count(n) AS cnt
       ORDER BY cnt DESC LIMIT 20`,
      'read'
    );
    const rows = result.toArray().filter(r => r[0] && !isLowValueFile(r[0]));
    if (rows.length === 0) return null;
    const totalRoutes = rows.reduce((sum, r) => sum + r[1], 0);
    const top = rows[0]!;
    if (totalRoutes < 3 || top[1] < 3) return null;
    if (top[1] / totalRoutes < 0.30) return null;
    return { filePath: top[0], routeCount: top[1], totalRoutes };
  }

  getRoutingManifest(limit: number = 40): {
    entries: Array<{ url: string; handler: string; handlerFile: string; handlerLine: number; handlerKind: string }>;
    topHandlerFile: string | null;
    topHandlerFileCount: number;
    totalRoutes: number;
  } | null {
    const result = this.conn.execute(
      `MATCH (r:CodeNode {kind: 'route'})-[e:CodeEdge]->(h:CodeNode)
       WHERE e.kind IN ['references', 'calls'] AND h.kind IN ['function', 'method', 'class']
       RETURN r.name, h.name, h.file_path, h.start_line, h.kind
       ORDER BY r.file_path, r.start_line LIMIT ${limit}`,
      'read'
    );
    const rows = result.toArray().filter(r => r[2] && !isLowValueFile(r[2]));
    if (rows.length < 3) return null;

    const fileCounts = new Map<string, number>();
    for (const r of rows) {
      fileCounts.set(r[2], (fileCounts.get(r[2]) ?? 0) + 1);
    }
    let topHandlerFile: string | null = null;
    let topHandlerFileCount = 0;
    for (const [file, count] of fileCounts) {
      if (count > topHandlerFileCount) {
        topHandlerFile = file;
        topHandlerFileCount = count;
      }
    }

    return {
      entries: rows.map(r => ({
        url: r[0],
        handler: r[1],
        handlerFile: r[2],
        handlerLine: r[3] ?? 0,
        handlerKind: r[4],
      })),
      topHandlerFile,
      topHandlerFileCount,
      totalRoutes: rows.length,
    };
  }

  findNodesByExactName(names: string[], options: SearchOptions = {}): SearchResult[] {
    if (names.length === 0) return [];
    const { kinds, languages, limit = 50 } = options;

    const nameToFiles = new Map<string, Set<string>>();
    for (const name of names) {
      let cypher = `MATCH (n:CodeNode {name: $name}) RETURN DISTINCT n.file_path LIMIT 100`;
      const r = this.conn.execute(cypher, 'read', { name });
      nameToFiles.set(name.toLowerCase(), new Set(r.toArray().map(row => row[0]).filter(Boolean)));
    }

    const distinctiveFiles = new Set<string>();
    for (const [, files] of nameToFiles) {
      if (files.size > 0 && files.size < 10) {
        for (const f of files) distinctiveFiles.add(f);
      }
    }

    const perNameLimit = Math.max(8, Math.ceil(limit / names.length));
    const allResults: SearchResult[] = [];
    const seenIds = new Set<string>();

    for (const name of names) {
      let cypher = `MATCH (n:CodeNode {name: $name})`;
      const conditions: string[] = [];
      if (kinds && kinds.length > 0) {
        conditions.push(`n.kind IN ${cypherInList(kinds)}`);
      }
      if (languages && languages.length > 0) {
        conditions.push(`n.language IN ${cypherInList(languages)}`);
      }
      if (conditions.length > 0) cypher += ` WHERE ${conditions.join(' AND ')}`;
      cypher += ` RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
                         n.start_line, n.end_line, n.start_column, n.end_column,
                         n.docstring, n.signature, n.visibility,
                         n.is_exported, n.is_async, n.is_static, n.is_abstract,
                         n.decorators, n.type_parameters, n.updated_at
                  LIMIT ${perNameLimit * 3}`;
      const r = this.conn.execute(cypher, 'read', { name });
      const nameResults: SearchResult[] = [];
      for (const row of r) {
        const node = rowToNode(row);
        if (seenIds.has(node.id)) continue;
        const coLocationBoost = distinctiveFiles.has(node.filePath) ? 20 : 0;
        nameResults.push({ node, score: 1 + coLocationBoost });
      }
      nameResults.sort((a, b) => b.score - a.score);
      for (const r of nameResults.slice(0, perNameLimit)) {
        seenIds.add(r.node.id);
        allResults.push(r);
      }
    }

    allResults.sort((a, b) => b.score - a.score);
    return allResults.slice(0, limit);
  }

  findNodesByNameSubstring(
    substring: string,
    options: SearchOptions & { excludePrefix?: boolean } = {}
  ): SearchResult[] {
    const { kinds, languages, limit = 30 } = options;
    const escaped = escapeCypherLiteral(substring);
    let cypher = `MATCH (n:CodeNode) WHERE n.name CONTAINS '${escaped}'`;
    if (kinds && kinds.length > 0) {
      cypher += ` AND n.kind IN ${cypherInList(kinds)}`;
    }
    if (languages && languages.length > 0) {
      cypher += ` AND n.language IN ${cypherInList(languages)}`;
    }
    cypher += ` RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
                       n.start_line, n.end_line, n.start_column, n.end_column,
                       n.docstring, n.signature, n.visibility,
                       n.is_exported, n.is_async, n.is_static, n.is_abstract,
                       n.decorators, n.type_parameters, n.updated_at
                LIMIT ${limit}`;
    const result = this.conn.execute(cypher, 'read');
    return result.toArray().map(row => ({ node: rowToNode(row), score: 1 }));
  }

  // ===========================================================================
  // Write / Resolution Chain (backfilled from upstream 1.5.0 queries.ts)
  // ===========================================================================

  /**
   * Swap the underlying connection in place (QueryBuilder.rebind parity).
   * The SQLite resolver-worker pool recycles read connections through it;
   * that pool never runs on NeuG, so in practice this is only reachable if
   * a caller explicitly hands us a new NeuG connection. Anything without an
   * `execute` method is ignored rather than corrupting the query layer.
   */
  rebind(conn: unknown): void {
    const candidate = conn as NeuGConnection | null | undefined;
    if (!candidate || typeof candidate.execute !== 'function') return;
    this.conn = candidate;
    this.nodeCache.clear();
    this.edgeIdMap.clear();
    this.edgeIdCounter = 0;
  }

  /** Set the normalized project-name tokens (#720) — QueryBuilder parity. */
  setProjectNameTokens(tokens: Set<string>): void {
    this.projectNameTokens = tokens;
  }

  /** The normalized project-name tokens (#720). */
  getProjectNameTokens(): Set<string> {
    return this.projectNameTokens;
  }

  /**
   * Most recent index timestamp across all tracked files, or null when
   * nothing is indexed yet (#329).
   */
  getLastIndexedAt(): number | null {
    const rows = this.conn.execute(
      'MATCH (f:CodeFile) RETURN max(f.indexed_at)', 'read'
    ).toArray();
    const last = rows[0]?.[0];
    return last === null || last === undefined ? null : Number(last);
  }

  /**
   * Keyset pagination over PENDING refs (QueryBuilder.getUnresolvedReferencesBatchAfter
   * parity): seek past the last-seen id instead of OFFSET-walking, so the
   * batched resolution loop stays O(batch) per read (§7a.2). INT64 id keeps
   * the enumeration numeric-ordered.
   */
  getUnresolvedReferencesBatchAfter(afterRowId: number, limit: number): UnresolvedReference[] {
    const result = this.conn.execute(
      `MATCH (r:UnresolvedRef) WHERE r.status = 'pending' AND r.ref_id > $after
       RETURN r.ref_id, r.from_node_id, r.reference_name, r.reference_kind,
              r.line, r.col, r.candidates, r.file_path, r.language
       ORDER BY r.ref_id LIMIT ${Math.max(0, Math.floor(limit))}`,
      'read', { after: afterRowId }
    );
    return result.toArray().map(rowToUnresolved);
  }

  /**
   * Delete unresolved-ref rows by row id — the precise cleanup for refs a
   * resolution pass actually processed (#1269). Returns rows actually
   * removed: the batched loop's non-progress guard keys on it (§7a.2).
   */
  deleteReferencesByRowIds(rowIds: number[]): number {
    if (rowIds.length === 0) return 0;
    let changed = 0;
    for (let i = 0; i < rowIds.length; i += NEUG_IN_CHUNK) {
      const chunk = rowIds.slice(i, i + NEUG_IN_CHUNK)
        .map(id => Math.floor(Number(id)));
      const inList = `[${chunk.join(', ')}]`;
      const count = this.conn.execute(
        `MATCH (r:UnresolvedRef) WHERE r.ref_id IN ${inList} RETURN count(r)`, 'read'
      ).toArray()[0]?.[0] ?? 0;
      if (Number(count) > 0) {
        this.conn.execute(
          `MATCH (r:UnresolvedRef) WHERE r.ref_id IN ${inList} DELETE r`, 'update'
        );
        changed += Number(count);
      }
    }
    return changed;
  }

  /**
   * Park refs a completed resolution pass could not resolve as
   * status='failed' with their name tail (#1240) — key-tuple variant.
   * NeuG SET takes literals only (no parameters), so the tail is inlined
   * with escaping.
   */
  markReferencesFailed(refs: Array<{ fromNodeId: string; referenceName: string; referenceKind: string }>): number {
    if (refs.length === 0) return 0;
    let changed = 0;
    for (const ref of refs) {
      const count = this.conn.execute(
        `MATCH (r:UnresolvedRef)
         WHERE r.from_node_id = $f AND r.reference_name = $n AND r.reference_kind = $k
         RETURN count(r)`,
        'read', { f: ref.fromNodeId, n: ref.referenceName, k: ref.referenceKind }
      ).toArray()[0]?.[0] ?? 0;
      if (Number(count) === 0) continue;
      const tail = escapeCypherLiteral(referenceNameTail(ref.referenceName));
      this.conn.execute(
        `MATCH (r:UnresolvedRef)
         WHERE r.from_node_id = $f AND r.reference_name = $n AND r.reference_kind = $k
         SET r.status = 'failed', r.name_tail = '${tail}'`,
        'update', { f: ref.fromNodeId, n: ref.referenceName, k: ref.referenceKind }
      );
      changed += Number(count);
    }
    return changed;
  }

  /**
   * Park refs as status='failed' by row id — the precise counterpart of
   * markReferencesFailed (#1269: a key-tuple flip would inherit sibling rows
   * in later batches into this row's failure).
   */
  markReferencesFailedByRowIds(refs: Array<{ rowId: number; referenceName: string }>): number {
    if (refs.length === 0) return 0;
    let changed = 0;
    for (const ref of refs) {
      const id = Math.floor(Number(ref.rowId));
      const count = this.conn.execute(
        'MATCH (r:UnresolvedRef {ref_id: $id}) RETURN count(r)', 'read', { id }
      ).toArray()[0]?.[0] ?? 0;
      if (Number(count) === 0) continue;
      const tail = escapeCypherLiteral(referenceNameTail(ref.referenceName));
      this.conn.execute(
        `MATCH (r:UnresolvedRef {ref_id: $id}) SET r.status = 'failed', r.name_tail = '${tail}'`,
        'update', { id }
      );
      changed += Number(count);
    }
    return changed;
  }

  /**
   * Failed refs whose name tail matches one of the given symbol names — the
   * candidates a sync retries after files carrying those names changed
   * (#1240). Names matching more than perNameCeiling failed refs are skipped
   * entirely (external/builtin noise like `get`/`map`).
   */
  getRetryableFailedReferences(names: string[], perNameCeiling: number = 500): UnresolvedReference[] {
    if (names.length === 0) return [];
    const unique = [...new Set(names)];
    const out: UnresolvedReference[] = [];
    for (let i = 0; i < unique.length; i += NEUG_IN_CHUNK) {
      const chunk = unique.slice(i, i + NEUG_IN_CHUNK);
      const rows = this.conn.execute(
        `MATCH (r:UnresolvedRef)
         WHERE r.status = 'failed' AND r.name_tail IN ${cypherInList(chunk)}
         RETURN r.ref_id, r.from_node_id, r.reference_name, r.reference_kind,
                r.line, r.col, r.candidates, r.file_path, r.language`,
        'read'
      ).toArray();
      // Per-tail ceiling, folded in JS (the SQLite does it in SQL).
      const byTail = new Map<string, any[][]>();
      for (const row of rows) {
        const tail = referenceNameTail(row[2]);
        const bucket = byTail.get(tail);
        if (bucket) bucket.push(row);
        else byTail.set(tail, [row]);
      }
      for (const [, bucket] of byTail) {
        if (bucket.length <= perNameCeiling) {
          for (const row of bucket) out.push(rowToUnresolved(row));
        }
      }
    }
    return out;
  }

  /**
   * Resolution edges whose TARGET symbol is named one of `names` — the edges
   * a sync must re-resolve after `names` gained or lost a definition (CG-33).
   * Excludes provenance='heuristic' (synthesized dispatch edges are not
   * resolution output). Names matching more than perNameCeiling edges are
   * skipped entirely. Each returned edge carries a session-unique synthetic
   * edgeId (NeuG rels have no rowid) that deleteEdgesByIds consumes.
   */
  getResolutionEdgesByTargetName(
    names: string[],
    perNameCeiling: number = 500
  ): Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> {
    if (names.length === 0) return [];
    const unique = [...new Set(names)];
    const out: Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> = [];
    for (let i = 0; i < unique.length; i += NEUG_IN_CHUNK) {
      const chunk = unique.slice(i, i + NEUG_IN_CHUNK);
      const rows = this.conn.execute(
        `MATCH (src:CodeNode)-[e:CodeEdge]->(tgt:CodeNode)
         WHERE tgt.name IN ${cypherInList(chunk)} AND e.provenance <> 'heuristic'
         RETURN e.kind, e.metadata, e.line, e.col, e.provenance,
                src.id, tgt.id, src.file_path, src.language, tgt.name`,
        'read'
      ).toArray();
      // Per-name ceiling, folded in JS.
      const byName = new Map<string, any[][]>();
      for (const row of rows) {
        const name = row[9];
        const bucket = byName.get(name);
        if (bucket) bucket.push(row);
        else byName.set(name, [row]);
      }
      for (const [, bucket] of byName) {
        if (bucket.length > perNameCeiling) continue;
        for (const row of bucket) {
          this.edgeIdCounter++;
          const edgeId = this.edgeIdCounter;
          // Store the RAW property tuple so deleteEdgesByIds can match the
          // exact rel back (metadata/provenance are stored strings; line/col
          // stored INT64 with 0 as the absent default).
          this.edgeIdMap.set(edgeId, {
            source: row[5],
            target: row[6],
            kind: row[0],
            metadata: row[1] ?? '',
            line: row[2] ?? 0,
            col: row[3] ?? 0,
            provenance: row[4] ?? '',
          });
          out.push({
            source: row[5],
            target: row[6],
            kind: row[0] as EdgeKind,
            metadata: row[1] ? safeJsonParse(row[1], undefined) : undefined,
            line: row[2] >= 0 ? row[2] : undefined,
            column: row[3] >= 0 ? row[3] : undefined,
            provenance: row[4] ? row[4] as Edge['provenance'] : undefined,
            edgeId,
            sourceFilePath: row[7],
            sourceLanguage: row[8] as Language,
          });
        }
      }
    }
    return out;
  }

  /**
   * Delete edges by synthetic id — the rebind pass's half of a re-resolution.
   * Ids unknown to this session's edgeIdMap contribute nothing (a rel has no
   * rowid to delete by). Returns rels actually removed.
   */
  deleteEdgesByIds(edgeIds: number[]): number {
    if (edgeIds.length === 0) return 0;
    let changed = 0;
    for (const edgeId of edgeIds) {
      const key = this.edgeIdMap.get(edgeId);
      if (!key) continue;
      const params = {
        src: key.source, tgt: key.target, kind: key.kind,
        line: key.line, col: key.col, metadata: key.metadata, provenance: key.provenance,
      };
      const match = `MATCH (a:CodeNode {id: $src})-[e:CodeEdge]->(b:CodeNode {id: $tgt})
         WHERE e.kind = $kind AND e.line = $line AND e.col = $col
           AND e.metadata = $metadata AND e.provenance = $provenance`;
      const count = this.conn.execute(
        `${match} RETURN count(e)`, 'read', params
      ).toArray()[0]?.[0] ?? 0;
      if (Number(count) > 0) {
        this.conn.execute(`${match} DELETE e`, 'update', params);
        changed += Number(count);
      }
      this.edgeIdMap.delete(edgeId);
    }
    return changed;
  }

  /**
   * Cross-file edges whose TARGET is a node in `filePath` and whose SOURCE
   * is in a different file, paired with the target's (name, kind) so a
   * re-index can resurrect them onto the target's new ID (#899). All edge
   * kinds except `contains`.
   */
  getCrossFileIncomingEdgesWithTarget(
    filePath: string
  ): Array<Edge & { targetName: string; targetKind: NodeKind; sourceFilePath: string; sourceLanguage: Language }> {
    const result = this.conn.execute(
      `MATCH (src:CodeNode)-[e:CodeEdge]->(tgt:CodeNode)
       WHERE tgt.file_path = $fp AND e.kind <> 'contains' AND src.file_path <> $fp
       RETURN e.kind, e.metadata, e.line, e.col, e.provenance,
              src.id, tgt.id, tgt.name, tgt.kind, src.file_path, src.language`,
      'read', { fp: filePath }
    );
    return result.toArray().map(row => ({
      source: row[5],
      target: row[6],
      kind: row[0] as EdgeKind,
      metadata: row[1] ? safeJsonParse(row[1], undefined) : undefined,
      line: row[2] >= 0 ? row[2] : undefined,
      column: row[3] >= 0 ? row[3] : undefined,
      provenance: row[4] ? row[4] as Edge['provenance'] : undefined,
      targetName: row[7],
      targetKind: row[8] as NodeKind,
      sourceFilePath: row[9],
      sourceLanguage: row[10] as Language,
    }));
  }

  /**
   * Distinct files that DEPEND ON `filePath` — cross-file incoming edges of
   * any kind except `contains` (QueryBuilder.getDependentFilePaths parity).
   */
  getDependentFilePaths(filePath: string): string[] {
    const result = this.conn.execute(
      `MATCH (src:CodeNode)-[e:CodeEdge]->(tgt:CodeNode)
       WHERE tgt.file_path = $fp AND e.kind <> 'contains' AND src.file_path <> $fp
       RETURN DISTINCT src.file_path`,
      'read', { fp: filePath }
    );
    return result.toArray().map(row => row[0]).filter(Boolean);
  }

  /**
   * Distinct files that `filePath` DEPENDS ON — the inverse of
   * getDependentFilePaths (QueryBuilder.getDependencyFilePaths parity).
   */
  getDependencyFilePaths(filePath: string): string[] {
    const result = this.conn.execute(
      `MATCH (src:CodeNode)-[e:CodeEdge]->(tgt:CodeNode)
       WHERE src.file_path = $fp AND e.kind <> 'contains' AND tgt.file_path <> $fp
       RETURN DISTINCT tgt.file_path`,
      'read', { fp: filePath }
    );
    return result.toArray().map(row => row[0]).filter(Boolean);
  }

  /**
   * Nodes whose name starts with `prefix` (QueryBuilder.getNodesByNamePrefix
   * parity — the range scan stands in for SQLite's index range).
   */
  getNodesByNamePrefix(prefix: string, limit = 20): Node[] {
    const result = this.conn.execute(
      `MATCH (n:CodeNode) WHERE n.name >= $lo AND n.name < $hi
       RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
              n.start_line, n.end_line, n.start_column, n.end_column,
              n.docstring, n.signature, n.visibility,
              n.is_exported, n.is_async, n.is_static, n.is_abstract,
              n.decorators, n.type_parameters, n.updated_at
       ORDER BY n.name LIMIT ${Math.max(0, Math.floor(limit))}`,
      'read', { lo: prefix, hi: prefix + '\uFFFF' }
    );
    return result.toArray().map(rowToNode);
  }

  /**
   * Stream the distinct node names — the resolver's cache warm-up reader.
   * NeuG result sets are materialized (no open cursor), so this fetches the
   * full set and yields row by row.
   */
  *iterateNodeNames(): IterableIterator<string> {
    const result = this.conn.execute(
      'MATCH (n:CodeNode) RETURN DISTINCT n.name', 'read'
    );
    for (const row of result) {
      if (row[0]) yield row[0];
    }
  }

  /** All nodes of one kind (framework detection passes). */
  *iterateNodesByKind(kind: NodeKind): IterableIterator<Node> {
    const result = this.conn.execute(
      `MATCH (n:CodeNode {kind: $kind})
       RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
              n.start_line, n.end_line, n.start_column, n.end_column,
              n.docstring, n.signature, n.visibility,
              n.is_exported, n.is_async, n.is_static, n.is_abstract,
              n.decorators, n.type_parameters, n.updated_at`,
      'read', { kind }
    );
    for (const row of result) {
      yield rowToNode(row);
    }
  }

  /**
   * All nodes of one language whose decorators JSON contains the quoted
   * decorator name (SQLite: `decorators LIKE '%"<name>"%'`). CONTAINS takes
   * a literal in this dialect, so the quoted name is inlined with escaping.
   */
  *iterateNodesByLanguageWithDecorator(language: Language, decorator: string): IterableIterator<Node> {
    const needle = escapeCypherLiteral(`"${decorator}"`);
    const result = this.conn.execute(
      `MATCH (n:CodeNode) WHERE n.language = $lang AND n.decorators CONTAINS '${needle}'
       RETURN n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language,
              n.start_line, n.end_line, n.start_column, n.end_column,
              n.docstring, n.signature, n.visibility,
              n.is_exported, n.is_async, n.is_static, n.is_abstract,
              n.decorators, n.type_parameters, n.updated_at`,
      'read', { lang: language }
    );
    for (const row of result) {
      yield rowToNode(row);
    }
  }

  /**
   * One page of distinct segmentable node names (file basenames and import
   * specifiers excluded — the vocab gate in QueryBuilder.insertNode). Used
   * by the batched vocab rebuild; on NeuG the vocab itself is advisory and
   * stubbed, but the reader stays real so the shared rebuild loop runs.
   */
  getDistinctNodeNames(limit: number, offset: number): string[] {
    const result = this.conn.execute(
      `MATCH (n:CodeNode) WHERE n.kind <> 'file' AND n.kind <> 'import'
       RETURN DISTINCT n.name
       ORDER BY n.name SKIP ${Math.max(0, Math.floor(offset))} LIMIT ${Math.max(0, Math.floor(limit))}`,
      'read'
    );
    return result.toArray().map(row => row[0]);
  }

  /**
   * Distinct languages present in the files table — lets the dynamic-edge
   * synthesizers skip passes for languages the project doesn't contain (#1212).
   */
  getDistinctFileLanguages(): Set<string> {
    const result = this.conn.execute(
      'MATCH (f:CodeFile) RETURN DISTINCT f.language', 'read'
    );
    return new Set(result.toArray().map(row => row[0]).filter(Boolean));
  }

  /** Distinct node names present in the given files (sync's retry lookup). */
  getNodeNamesByFiles(filePaths: string[]): string[] {
    if (filePaths.length === 0) return [];
    const names = new Set<string>();
    for (let i = 0; i < filePaths.length; i += NEUG_IN_CHUNK) {
      const chunk = filePaths.slice(i, i + NEUG_IN_CHUNK);
      const rows = this.conn.execute(
        `MATCH (n:CodeNode) WHERE n.file_path IN ${cypherInList(chunk)}
         RETURN DISTINCT n.name`,
        'read'
      ).toArray();
      for (const row of rows) if (row[0]) names.add(row[0]);
    }
    return [...names];
  }

  /**
   * Distinct `file\0name` pairs defined by the given files — sync's
   * definition delta (CG-33): keying by file sees a name that MOVES between
   * two changed files as one removal plus one addition, unlike a bare name
   * set where it cancels out.
   */
  getNodeNamePairsByFiles(filePaths: string[]): Set<string> {
    const pairs = new Set<string>();
    if (filePaths.length === 0) return pairs;
    for (let i = 0; i < filePaths.length; i += NEUG_IN_CHUNK) {
      const chunk = filePaths.slice(i, i + NEUG_IN_CHUNK);
      const rows = this.conn.execute(
        `MATCH (n:CodeNode) WHERE n.file_path IN ${cypherInList(chunk)}
         RETURN DISTINCT n.file_path, n.name`,
        'read'
      ).toArray();
      for (const row of rows) {
        if (row[0] && row[1]) pairs.add(`${row[0]}\u0000${row[1]}`);
      }
    }
    return pairs;
  }

  /**
   * Which of `filePaths` the index flagged as tool-generated (schema v9
   * parity). Defensive try/catch: a NeuG database created before the
   * `generated` column existed fails the property lookup — degrade to "no
   * content signal" (callers still union the path-convention check) instead
   * of breaking search ranking until the database is rebuilt.
   */
  getGeneratedPathsAmong(filePaths: Iterable<string>): Set<string> {
    const unique = [...new Set(filePaths)];
    const found = new Set<string>();
    if (unique.length === 0) return found;
    try {
      for (let i = 0; i < unique.length; i += NEUG_IN_CHUNK) {
        const chunk = unique.slice(i, i + NEUG_IN_CHUNK);
        const rows = this.conn.execute(
          `MATCH (f:CodeFile) WHERE f.generated = 1 AND f.path IN ${cypherInList(chunk)}
           RETURN f.path`,
          'read'
        ).toArray();
        for (const row of rows) found.add(row[0]);
      }
    } catch {
      // Pre-`generated` database — no content signal available.
    }
    return found;
  }

  /**
   * A reusable `(path) => boolean` over a bounded candidate list, unioning
   * the indexed flag with the path convention (generatedPredicateFor parity).
   */
  generatedPredicateFor(filePaths: Iterable<string>): (filePath: string) => boolean {
    const flagged = this.getGeneratedPathsAmong(filePaths);
    return (filePath: string) => flagged.has(filePath) || isGeneratedFile(filePath);
  }

  /**
   * Which of `filePaths` are AMBIENT DECLARATION files (CG-28) — declare
   * nothing but type-level kinds, originate no calls/instantiates, and
   * nothing else in the index points at them. Mirrors the four-condition
   * SQLite rule; the counting folds happen in JS.
   */
  getAmbientDeclarationPathsAmong(filePaths: Iterable<string>): Set<string> {
    const unique = [...new Set(filePaths)];
    const found = new Set<string>();
    if (unique.length === 0) return found;

    for (let i = 0; i < unique.length; i += NEUG_IN_CHUNK) {
      const chunk = unique.slice(i, i + NEUG_IN_CHUNK);
      const rows = this.conn.execute(
        `MATCH (n:CodeNode) WHERE n.file_path IN ${cypherInList(chunk)}
         RETURN n.file_path, n.kind`,
        'read'
      ).toArray();
      // Conditions (1)+(2): at least one declared symbol, and EVERY declared
      // symbol is type-level. file/import/export/parameter are structural
      // bookkeeping — they neither qualify nor disqualify.
      const BOOKKEEPING = new Set(['file', 'import', 'export', 'parameter']);
      const TYPE_LEVEL = new Set(['interface', 'type_alias', 'enum', 'enum_member', 'namespace']);
      const declared = new Map<string, number>();
      const typeDeclared = new Map<string, number>();
      for (const row of rows) {
        const fp = row[0];
        const kind = row[1];
        if (BOOKKEEPING.has(kind)) continue;
        declared.set(fp, (declared.get(fp) ?? 0) + 1);
        if (TYPE_LEVEL.has(kind)) typeDeclared.set(fp, (typeDeclared.get(fp) ?? 0) + 1);
      }
      let candidates: string[] = [];
      for (const [fp, n] of declared) {
        if (n > 0 && n === (typeDeclared.get(fp) ?? 0)) candidates.push(fp);
      }
      if (candidates.length === 0) continue;

      const disqualify = (cypher: (list: string) => string): void => {
        if (candidates.length === 0) return;
        const hit = new Set(
          this.conn.execute(cypher(cypherInList(candidates)), 'read')
            .toArray().map(row => row[0])
        );
        candidates = candidates.filter(p => !hit.has(p));
      };
      // (3) originates behaviour
      disqualify(list =>
        `MATCH (n:CodeNode)-[e:CodeEdge]->()
         WHERE e.kind IN ['calls', 'instantiates'] AND n.file_path IN ${list}
         RETURN DISTINCT n.file_path`);
      // (4) something outside the file depends on it
      disqualify(list =>
        `MATCH (s:CodeNode)-[e:CodeEdge]->(t:CodeNode)
         WHERE t.file_path IN ${list} AND s.file_path <> t.file_path
         RETURN DISTINCT t.file_path`);
      for (const p of candidates) found.add(p);
    }
    return found;
  }

  /** A reusable `(path) => boolean` ambient-declaration test (parity). */
  ambientDeclarationPredicateFor(filePaths: Iterable<string>): (filePath: string) => boolean {
    const flagged = this.getAmbientDeclarationPathsAmong(filePaths);
    return (filePath: string) => flagged.has(filePath);
  }

  /** How many indexed files carry the generated flag (surfaced by status). */
  countGeneratedFiles(): number {
    try {
      const rows = this.conn.execute(
        'MATCH (f:CodeFile) WHERE f.generated = 1 RETURN count(f)', 'read'
      ).toArray();
      return Number(rows[0]?.[0] ?? 0);
    } catch {
      return 0; // pre-`generated` database
    }
  }

  // ===========================================================================
  // Name-segment vocabulary (prompt-hook graph-derived gate)
  //
  // Real storage on the NameSegmentVocab node table — see its SCHEMA_DDL
  // comment for the pair_id/name_len design. Method semantics mirror
  // QueryBuilder's name_segment_vocab section one for one; the dialect
  // substitutions (composite PK → synthetic pair_id, length() → stored
  // name_len, IN-parameters → literal lists) are all probe-verified.
  // ===========================================================================

  /** Which node kinds contribute their name to the segment vocabulary —
   *  the same single gate as QueryBuilder.isSegmentableKind. */
  private isSegmentableKind(kind: string): boolean {
    return kind !== 'file' && kind !== 'import';
  }

  /**
   * Collect (segment, name) pairs for a name, honouring the same
   * session-dedupe semantics as QueryBuilder.collectNameSegmentRows.
   */
  private collectNameSegmentRows(name: string, out: Array<{ segment: string; name: string }>): void {
    if (this.segmentedNames.has(name)) return;
    if (this.segmentedNames.size >= NeuGQueryBuilder.MAX_SEGMENTED_NAMES) this.segmentedNames.clear();
    this.segmentedNames.add(name);
    for (const segment of splitIdentifierSegments(name)) out.push({ segment, name });
  }

  /** Write `name`'s segments into NameSegmentVocab (idempotent). */
  private insertNameSegments(name: string): void {
    const pairs: Array<{ segment: string; name: string }> = [];
    this.collectNameSegmentRows(name, pairs);
    this.insertNameSegmentPairs(pairs);
  }

  /**
   * MERGE each (segment, name) pair — the PK conflict gives INSERT OR
   * IGNORE semantics. UNWIND and multi-statement executes are both
   * unsupported by this dialect (probe-verified), so pairs go one
   * parameterized MERGE each (~0.14ms/stmt measured — a 20k-pair full
   * index adds ~3s).
   */
  private insertNameSegmentPairs(pairs: Array<{ segment: string; name: string }>): void {
    for (const { segment, name } of pairs) {
      this.conn.execute(
        `MERGE (v:NameSegmentVocab {pair_id: $pid})
         ON CREATE SET v.segment = $segment, v.name = $name, v.name_len = $len`,
        'update',
        { pid: `${segment}\x1f${name}`, segment, name, len: name.length }
      );
    }
  }

  /** Wipe the segment vocabulary (a full index calls this at its start) —
   *  parity with QueryBuilder.clearNameSegmentVocab, including the
   *  session-dedupe reset. */
  clearNameSegmentVocab(): void {
    this.conn.execute('MATCH (v:NameSegmentVocab) DELETE v', 'update');
    this.segmentedNames.clear();
  }

  /** True when the vocab has no rows — parity with
   *  QueryBuilder.isNameSegmentVocabEmpty. A fresh database IS empty, so
   *  sync's/heal's backfill loop now genuinely runs on NeuG. */
  isNameSegmentVocabEmpty(): boolean {
    const result = this.conn.execute(
      'MATCH (v:NameSegmentVocab) RETURN 1 LIMIT 1', 'read'
    );
    return result.length === 0;
  }

  /** Insert segments for a batch of names (vocab heal path) — parity with
   *  QueryBuilder.insertNameSegmentsBatch. */
  insertNameSegmentsBatch(names: string[]): void {
    const pairs: Array<{ segment: string; name: string }> = [];
    for (const name of names) this.collectNameSegmentRows(name, pairs);
    this.insertNameSegmentPairs(pairs);
  }

  /**
   * Names whose segments cover at least `minWords` distinct PROMPT WORDS —
   * exact parity with QueryBuilder.getSegmentCoOccurrence, including the
   * variant→word fold INSIDE the query (count(DISTINCT word), not segment)
   * and the matches DESC / length(name) ASC ordering. CASE arms and the
   * IN-list are inlined as escaped literals (this dialect's IN takes
   * literals); minWords/limit are inlined as integer literals (LIMIT
   * rejects parameters).
   */
  getSegmentCoOccurrence(
    variants: Array<{ segment: string; word: string }>,
    minWords: number,
    limit: number,
  ): Array<{ name: string; matches: number }> {
    if (variants.length === 0) return [];
    const inList = cypherInList(variants.map(v => v.segment));
    const whens = variants
      .map(v => `WHEN '${escapeCypherLiteral(v.segment)}' THEN '${escapeCypherLiteral(v.word)}'`)
      .join(' ');
    const result = this.conn.execute(
      `MATCH (v:NameSegmentVocab) WHERE v.segment IN ${inList}
       WITH v.name AS name, v.name_len AS name_len,
            CASE v.segment ${whens} END AS word
       WITH name, name_len, count(DISTINCT word) AS matches
       WHERE matches >= ${Math.max(0, Math.floor(minWords))}
       RETURN name, matches
       ORDER BY matches DESC, name_len ASC
       LIMIT ${Math.max(0, Math.floor(limit))}`,
      'read'
    );
    return result.toArray().map(row => ({ name: row[0], matches: Number(row[1]) }));
  }

  /** How many distinct names each segment appears in — parity with
   *  QueryBuilder.getSegmentNameCounts. Rows are unique per (segment, name)
   *  by PK, so count(*) IS the distinct-name count. */
  getSegmentNameCounts(segments: string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (segments.length === 0) return out;
    for (let i = 0; i < segments.length; i += NEUG_IN_CHUNK) {
      const chunk = segments.slice(i, i + NEUG_IN_CHUNK);
      const result = this.conn.execute(
        `MATCH (v:NameSegmentVocab) WHERE v.segment IN ${cypherInList(chunk)}
         RETURN v.segment, count(*)`,
        'read'
      );
      for (const row of result) {
        out.set(row[0], Number(row[1]));
      }
    }
    return out;
  }

  /** Names containing the given segment (rare-single-word tier) — parity
   *  with QueryBuilder.getNamesForSegment; ORDER BY length(name) ASC is
   *  served by the stored name_len (this dialect has no length(STRING)). */
  getNamesForSegment(segment: string, limit: number): string[] {
    const result = this.conn.execute(
      `MATCH (v:NameSegmentVocab) WHERE v.segment = $segment
       RETURN v.name
       ORDER BY v.name_len ASC
       LIMIT ${Math.max(0, Math.floor(limit))}`,
      'read', { segment }
    );
    return result.toArray().map(row => row[0]);
  }

  // ===========================================================================
  // Raw Cypher Execution (NeuG-only capability)
  // ===========================================================================

  executeCypher(query: string, params?: Record<string, any>): any[][] {
    const result = this.conn.execute(query, 'read', params ?? null);
    return result.toArray();
  }

  // ===========================================================================
  // Clear
  // ===========================================================================

  clear(): void {
    this.nodeCache.clear();
    this.conn.execute(`MATCH (n:CodeNode) DETACH DELETE n`, 'update');
    this.conn.execute(`MATCH (f:CodeFile) DELETE f`, 'update');
    this.conn.execute(`MATCH (r:UnresolvedRef) DELETE r`, 'update');
  }
}
