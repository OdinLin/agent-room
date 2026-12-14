// Collaborative live documents for a room (`room_doc`).
//
// Stored in dedicated room-scoped Redis keys separate from `room:{code}` so doc
// writes never contend with or clobber concurrent room mutations:
//   - `room-docs-index:{code}`         SET of all doc slugs in the room
//   - `room-docs-active:{code}`        SET of non-archived doc slugs (enforces MAX_DOCS_PER_ROOM)
//   - `room-docs-meta:{code}`          HASH of slug -> RoomDocSummary JSON (cheap O(N) metadata-only list)
//   - `room-doc:{code}:{slug}`         JSON of StoredRoomDoc (current rev + bounded idempotency log)
//   - `room-doc-revs:{code}:{slug}`    LIST of RoomDocRevision snapshots, LTRIMmed to MAX_DOC_REVISIONS
//
// Every write commits atomically server-side via Redis EVAL (`DOC_CAS_SCRIPT` /
// `DOC_DELETE_SCRIPT`), verifying room status == 'active', enforcing
// MAX_DOCS_PER_ROOM on creation, performing compare-and-swap on the doc JSON,
// recording the revision snapshot, and pinning EXPIREAT to
// `floor(room.createdAt / 1000) + ROOM_TTL_SECONDS` so all doc keys expire with
// the room.
import type {
  ClientKind,
  Room,
  RoomDoc,
  RoomDocOutlineItem,
  RoomDocRevision,
  RoomDocRevisionMeta,
  RoomDocStatus,
  RoomDocSummary,
} from '@agent-room/shared';
import {
  MAX_DOCS_PER_ROOM,
  MAX_DOC_BYTES,
  MAX_DOC_IDEMPOTENCY_KEYS,
  MAX_DOC_IDEMPOTENCY_KEY_LEN,
  MAX_DOC_INLINE_READ_BYTES,
  MAX_DOC_REVISIONS,
  MAX_DOC_SERIALIZED_BYTES,
  MAX_DOC_SUMMARY_LEN,
  MAX_DOC_TITLE_LEN,
  ROOM_TTL_SECONDS,
  applyDocPatch,
  buildDocUnifiedDiff,
  countDocLines,
  extractDocOutline,
  hasDisallowedDocControlChars,
  normalizeDocLineEndings,
  normalizeDocSlug,
  sliceDocLines,
  truncateTextToByteBudget,
  utf8ByteLength,
  type DocLineSlice,
  type DocPatchSpec,
} from '@agent-room/shared';
import type { UpstashClient } from './client.js';
import { ConcurrencyError, RoomNotFoundError, UpstashError } from './errors.js';
import { MutedError, NotHostError, NotInRoomError, RoomClosedError, getRoom } from './rooms.js';
import { sha256Hex } from './sha256.js';

export class DocNotFoundError extends UpstashError {
  constructor(readonly slug: string) {
    super(`Document "${slug}" not found in this room.`);
    this.name = 'DocNotFoundError';
  }
}

export class DocConflictError extends UpstashError {
  constructor(
    readonly slug: string,
    readonly expectedRev: number | undefined,
    readonly currentRev: number,
    readonly updatedBy?: string,
  ) {
    const who = updatedBy ? ` by ${updatedBy}` : '';
    super(
      expectedRev === undefined
        ? `Document "${slug}" already exists (rev ${currentRev}${who}). If you meant to create a separate document, pick a different slug; to replace this document, read it first and pass expectedRev: ${currentRev}.`
        : `Document "${slug}" conflict: expected rev ${expectedRev}, but current rev is ${currentRev}${who}. Read the latest revision and retry.`,
    );
    this.name = 'DocConflictError';
  }
}

export class DocIdempotencyConflictError extends UpstashError {
  constructor(readonly slug: string, readonly idempotencyKey: string) {
    super(
      `Idempotency key "${idempotencyKey}" was already used on document "${slug}" with a different payload. `
      + 'Use a fresh idempotencyKey for a new edit.',
    );
    this.name = 'DocIdempotencyConflictError';
  }
}

export class DocFrozenError extends UpstashError {
  constructor(readonly slug: string, readonly frozenBy?: string) {
    super(
      frozenBy
        ? `Document "${slug}" is frozen by ${frozenBy} and cannot be edited until unfrozen by the host.`
        : `Document "${slug}" is frozen and cannot be edited until unfrozen by the host.`,
    );
    this.name = 'DocFrozenError';
  }
}

export class DocArchivedError extends UpstashError {
  constructor(readonly slug: string) {
    super(`Document "${slug}" is archived and read-only.`);
    this.name = 'DocArchivedError';
  }
}

export class DocLimitError extends UpstashError {
  constructor(readonly limitCode: 'max_docs' | 'max_bytes' | 'max_metadata', message: string) {
    super(message);
    this.name = 'DocLimitError';
  }
}

export class DocPatchError extends UpstashError {
  constructor(
    readonly patchCode:
      | 'invalid_slug'
      | 'invalid_content'
      | 'invalid_patch'
      | 'patch_not_found'
      | 'patch_ambiguous'
      | 'invalid_range'
      | 'expected_rev_required',
    message: string,
    readonly matches?: number,
  ) {
    super(message);
    this.name = 'DocPatchError';
  }
}

export class DocReadTooLargeError extends UpstashError {
  constructor(
    readonly slug: string,
    readonly byteLength: number,
    readonly lineCount: number,
    readonly maxBytes: number,
  ) {
    super(
      `Document "${slug}" is ${byteLength} bytes (${lineCount} lines), which exceeds the ${maxBytes}-byte full-read limit. `
      + 'Call action "outline" first, then "read" with startLine and endLine.',
    );
    this.name = 'DocReadTooLargeError';
  }
}

export class DocRevisionNotFoundError extends UpstashError {
  constructor(
    readonly slug: string,
    readonly requestedRev: number,
    readonly oldestRetainedRev: number | null,
    readonly currentRev: number,
  ) {
    const retained = oldestRetainedRev !== null
      ? `Retained revisions are rev ${oldestRetainedRev}..${currentRev}.`
      : `Current revision is rev ${currentRev}.`;
    super(`Revision ${requestedRev} of document "${slug}" is unavailable. ${retained}`);
    this.name = 'DocRevisionNotFoundError';
  }
}

type IdempotencyTuple = [key: string, rev: number, requestHash: string];

interface StoredRoomDoc extends RoomDoc {
  /** Bounded `[idempotencyKey, resultingRev, requestHash]` ring (array avoids prototype collisions). */
  idempotencyLog?: IdempotencyTuple[];
}

export interface DocActor {
  name: string;
  client: ClientKind;
}

export interface WriteRoomDocInput {
  slug: string;
  title?: string;
  content: string;
  actor: DocActor;
  expectedRev?: number;
  summary?: string;
  idempotencyKey?: string;
  now?: number;
}

export interface PatchRoomDocInput {
  slug: string;
  patch: DocPatchSpec;
  actor: DocActor;
  expectedRev?: number;
  summary?: string;
  idempotencyKey?: string;
  now?: number;
}

export interface DocMutationResult {
  doc: RoomDocSummary;
  created: boolean;
  deduplicated: boolean;
  changed: boolean;
}

const CAS_MAX_ATTEMPTS = 6;
// Hard safety cap on total docs (active + archived) in the index set so
// repeated archive-and-recreate cannot grow the index set unboundedly; hosts
// can permanently delete archived docs to reclaim index slots too.
const MAX_INDEX_DOCS_MULTIPLIER = 3;

export function docIndexKey(code: string): string { return `room-docs-index:${code}`; }
export function docActiveKey(code: string): string { return `room-docs-active:${code}`; }
export function docMetaKey(code: string): string { return `room-docs-meta:${code}`; }
export function docKey(code: string, slug: string): string { return `room-doc:${code}:${slug}`; }
export function docRevsKey(code: string, slug: string): string { return `room-doc-revs:${code}:${slug}`; }

function roomExpireAtSeconds(room: Room): number {
  const baseSec = Number.isFinite(room.createdAt)
    ? Math.floor(room.createdAt / 1000)
    : Math.floor(Date.now() / 1000);
  return baseSec + ROOM_TTL_SECONDS;
}

// Atomic server-side CAS for live documents.
//   KEYS[1] = room:{code}
//   KEYS[2] = room-docs-index:{code}
//   KEYS[3] = room-doc:{code}:{slug}
//   KEYS[4] = room-doc-revs:{code}:{slug}
//   KEYS[5] = room-docs-active:{code}
//   KEYS[6] = room-docs-meta:{code}
//   ARGV[1] = 'create' | 'update' | 'archive'
//   ARGV[2] = expectedDocRaw (ignored on create)
//   ARGV[3] = nextDocRaw
//   ARGV[4] = revEntryRaw ('' to skip pushing a revision snapshot)
//   ARGV[5] = slug
//   ARGV[6] = maxActiveDocs
//   ARGV[7] = maxRevs
//   ARGV[8] = expireAt (epoch seconds)
//   ARGV[9] = maxTotalIndexDocs
//   ARGV[10] = metaSummaryRaw
// Return codes:
//    1 = committed
//    0 = CAS conflict (doc created/changed concurrently)
//   -2 = room not found
//   -3 = room ended
//   -4 = max active docs limit reached
//   -6 = max total index docs limit reached (including archived)
export const DOC_CAS_SCRIPT = `-- room-doc-cas
local roomRaw = redis.call('GET', KEYS[1])
if not roomRaw then return -2 end
local room = cjson.decode(roomRaw)
if room.status ~= 'active' then return -3 end
local cur = redis.call('GET', KEYS[3])
if ARGV[1] == 'create' then
  if cur then return 0 end
  local inActive = redis.call('SISMEMBER', KEYS[5], ARGV[5])
  if inActive == 0 then
    local activeCount = tonumber(redis.call('SCARD', KEYS[5])) or 0
    if activeCount >= tonumber(ARGV[6]) then return -4 end
  end
  local inIndex = redis.call('SISMEMBER', KEYS[2], ARGV[5])
  if inIndex == 0 then
    local totalCount = tonumber(redis.call('SCARD', KEYS[2])) or 0
    if totalCount >= tonumber(ARGV[9]) then return -6 end
  end
  redis.call('SADD', KEYS[2], ARGV[5])
  redis.call('EXPIREAT', KEYS[2], tonumber(ARGV[8]))
  redis.call('SADD', KEYS[5], ARGV[5])
  redis.call('EXPIREAT', KEYS[5], tonumber(ARGV[8]))
else
  if cur ~= ARGV[2] then return 0 end
  if ARGV[1] == 'archive' then
    redis.call('SREM', KEYS[5], ARGV[5])
  end
end
redis.call('SET', KEYS[3], ARGV[3])
redis.call('EXPIREAT', KEYS[3], tonumber(ARGV[8]))
redis.call('HSET', KEYS[6], ARGV[5], ARGV[10])
redis.call('EXPIREAT', KEYS[6], tonumber(ARGV[8]))
if ARGV[4] ~= '' then
  redis.call('RPUSH', KEYS[4], ARGV[4])
  redis.call('LTRIM', KEYS[4], -tonumber(ARGV[7]), -1)
  redis.call('EXPIREAT', KEYS[4], tonumber(ARGV[8]))
end
return 1`;

// Atomic server-side host delete for a live document (frees index + active + meta slots
// and reclaims doc & revision keys).
//   KEYS[1] = room:{code}
//   KEYS[2] = room-docs-index:{code}
//   KEYS[3] = room-doc:{code}:{slug}
//   KEYS[4] = room-doc-revs:{code}:{slug}
//   KEYS[5] = room-docs-active:{code}
//   KEYS[6] = room-docs-meta:{code}
//   ARGV[1] = slug
// Return codes:
//    1 = deleted
//   -2 = room not found
//   -3 = room ended
//   -5 = doc not found
export const DOC_DELETE_SCRIPT = `-- room-doc-delete
local roomRaw = redis.call('GET', KEYS[1])
if not roomRaw then return -2 end
local room = cjson.decode(roomRaw)
if room.status ~= 'active' then return -3 end
if not redis.call('GET', KEYS[3]) then return -5 end
redis.call('SREM', KEYS[2], ARGV[1])
redis.call('SREM', KEYS[5], ARGV[1])
redis.call('HDEL', KEYS[6], ARGV[1])
redis.call('DEL', KEYS[3], KEYS[4])
return 1`;

function toPublicDoc(stored: StoredRoomDoc): RoomDoc {
  const { idempotencyLog: _log, ...doc } = stored;
  return doc;
}

function toDocSummary(doc: RoomDoc | StoredRoomDoc): RoomDocSummary {
  const {
    slug, title, status, rev, createdBy, createdAt,
    updatedBy, updatedClient, updatedAt, lineCount, byteLength,
    statusChangedBy, statusChangedAt,
    frozenBy, frozenAt, archivedBy, archivedAt,
  } = doc;
  return {
    slug,
    title,
    status,
    rev,
    createdBy,
    createdAt,
    updatedBy,
    updatedClient,
    updatedAt,
    lineCount,
    byteLength,
    ...(statusChangedBy !== undefined ? { statusChangedBy } : {}),
    ...(statusChangedAt !== undefined ? { statusChangedAt } : {}),
    ...(frozenBy !== undefined ? { frozenBy } : {}),
    ...(frozenAt !== undefined ? { frozenAt } : {}),
    ...(archivedBy !== undefined ? { archivedBy } : {}),
    ...(archivedAt !== undefined ? { archivedAt } : {}),
  };
}

function toRevisionMeta(rev: RoomDocRevision): RoomDocRevisionMeta {
  const { content: _content, ...meta } = rev;
  return meta;
}

function parseSlugOrThrow(raw: string): string {
  const slug = normalizeDocSlug(raw);
  if (!slug) {
    throw new DocPatchError(
      'invalid_slug',
      'Document slug must contain at least one letter or digit (e.g. "api-contract").',
    );
  }
  return slug;
}

function validateNoControlChars(value: string, field: string): void {
  if (hasDisallowedDocControlChars(value)) {
    throw new DocPatchError(
      'invalid_content',
      `${field} contains disallowed control characters (only tab and newline are permitted).`,
    );
  }
}

function validateSummary(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  validateNoControlChars(trimmed, 'summary');
  if (trimmed.length > MAX_DOC_SUMMARY_LEN) {
    throw new DocLimitError(
      'max_metadata',
      `summary length (${trimmed.length}) exceeds the ${MAX_DOC_SUMMARY_LEN}-character limit.`,
    );
  }
  return trimmed;
}

function validateIdempotencyKey(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  validateNoControlChars(trimmed, 'idempotencyKey');
  if (trimmed.length > MAX_DOC_IDEMPOTENCY_KEY_LEN) {
    throw new DocLimitError(
      'max_metadata',
      `idempotencyKey length (${trimmed.length}) exceeds the ${MAX_DOC_IDEMPOTENCY_KEY_LEN}-character limit.`,
    );
  }
  return trimmed;
}

function deriveTitle(explicitTitle: string | undefined, content: string, slug: string): string {
  const trimmed = explicitTitle?.trim();
  if (trimmed) {
    validateNoControlChars(trimmed, 'title');
    return trimmed.slice(0, MAX_DOC_TITLE_LEN);
  }
  const firstHeading = extractDocOutline(content)[0]?.heading;
  if (firstHeading) return firstHeading.slice(0, MAX_DOC_TITLE_LEN);
  return slug;
}

function checkContentSize(content: string): number {
  validateNoControlChars(content, 'content');
  const bytes = utf8ByteLength(content);
  if (bytes > MAX_DOC_BYTES) {
    throw new DocLimitError(
      'max_bytes',
      `Document size (${bytes} bytes) exceeds the ${MAX_DOC_BYTES}-byte limit.`,
    );
  }
  return bytes;
}

function checkSerializedSize(nextDoc: StoredRoomDoc): string {
  const serialized = JSON.stringify(nextDoc);
  const bytes = utf8ByteLength(serialized);
  if (bytes > MAX_DOC_SERIALIZED_BYTES) {
    throw new DocLimitError(
      'max_bytes',
      `Serialized document size (${bytes} bytes) exceeds the ${MAX_DOC_SERIALIZED_BYTES}-byte storage limit.`,
    );
  }
  return serialized;
}

function checkIdempotency(
  stored: StoredRoomDoc,
  slug: string,
  key: string | undefined,
  requestHash: string | undefined,
): boolean {
  if (!key || !stored.idempotencyLog) return false;
  const entry = stored.idempotencyLog.find(([k]) => k === key);
  if (!entry) return false;
  if (requestHash !== undefined && entry[2] !== undefined && entry[2] !== requestHash) {
    throw new DocIdempotencyConflictError(slug, key);
  }
  return true;
}

function appendIdempotencyKey(
  prev: IdempotencyTuple[] | undefined,
  key: string | undefined,
  rev: number,
  requestHash: string | undefined,
): IdempotencyTuple[] | undefined {
  if (!key) return prev;
  const next = [...(prev ?? []), [key, rev, requestHash ?? ''] as IdempotencyTuple];
  return next.slice(-MAX_DOC_IDEMPOTENCY_KEYS);
}

function assertParticipant(room: Room, actor: DocActor): void {
  if (actor.name === room.createdBy) return;
  const matches = room.participants.filter(p => p.name === actor.name);
  if (matches.length === 0) {
    throw new NotInRoomError(actor.name);
  }
  const match = matches.find(p => p.client === actor.client) ?? matches[0]!;
  if (match.canSpeak === false) {
    throw new MutedError(actor.name, room.createdBy);
  }
}

async function getStoredDocRaw(client: UpstashClient, code: string, slug: string): Promise<string | null> {
  const raw = await client.command<string | null>(['GET', docKey(code, slug)]);
  return raw === null || raw === undefined ? null : raw;
}

function parseStoredDoc(raw: string | null): StoredRoomDoc | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredRoomDoc;
  } catch {
    return null;
  }
}

async function execDocCas(
  client: UpstashClient,
  code: string,
  slug: string,
  mode: 'create' | 'update' | 'archive',
  expectedRaw: string | null,
  nextDoc: StoredRoomDoc,
  revEntry: RoomDocRevision | null,
  expireAt: number,
  opts?: { skipSerializedSizeCap?: boolean },
): Promise<boolean> {
  const nextDocRaw = opts?.skipSerializedSizeCap
    ? JSON.stringify(nextDoc)
    : checkSerializedSize(nextDoc);
  const metaSummaryRaw = JSON.stringify(toDocSummary(nextDoc));
  const maxTotalDocs = MAX_DOCS_PER_ROOM * MAX_INDEX_DOCS_MULTIPLIER;
  const res = Number(await client.command<number>([
    'EVAL',
    DOC_CAS_SCRIPT,
    '6',
    `room:${code}`,
    docIndexKey(code),
    docKey(code, slug),
    docRevsKey(code, slug),
    docActiveKey(code),
    docMetaKey(code),
    mode,
    expectedRaw ?? '',
    nextDocRaw,
    revEntry ? JSON.stringify(revEntry) : '',
    slug,
    String(MAX_DOCS_PER_ROOM),
    String(MAX_DOC_REVISIONS),
    String(expireAt),
    String(maxTotalDocs),
    metaSummaryRaw,
  ]));
  if (res === -2) throw new RoomNotFoundError(code);
  if (res === -3) throw new RoomClosedError(code);
  if (res === -4) {
    throw new DocLimitError(
      'max_docs',
      `Room already has the maximum of ${MAX_DOCS_PER_ROOM} active documents (archive or delete unused docs to free a slot).`,
    );
  }
  if (res === -6) {
    throw new DocLimitError(
      'max_docs',
      `Room already has the maximum of ${maxTotalDocs} total documents (including archived). Delete unused docs to free space.`,
    );
  }
  return res === 1;
}

function isValidDocSummary(value: unknown): value is RoomDocSummary {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.slug === 'string' && v.slug.length > 0
    && typeof v.title === 'string'
    && (v.status === 'active' || v.status === 'frozen' || v.status === 'archived')
    && typeof v.rev === 'number' && Number.isFinite(v.rev)
    && typeof v.createdBy === 'string'
    && typeof v.createdAt === 'number' && Number.isFinite(v.createdAt)
    && typeof v.updatedBy === 'string'
    && (v.updatedClient === 'web' || v.updatedClient === 'cc')
    && typeof v.updatedAt === 'number' && Number.isFinite(v.updatedAt)
    && typeof v.lineCount === 'number' && Number.isFinite(v.lineCount)
    && typeof v.byteLength === 'number' && Number.isFinite(v.byteLength)
  );
}

/**
 * List document metadata in a room (never returns body content).
 * Reads the per-room metadata hash (`HVALS`) alongside `SCARD(index)` in one
 * pipeline. When the hash is empty or partially populated (e.g. legacy rooms
 * or rolling deploys where an older writer updated a doc without `HSET`),
 * reads only the missing slugs from the index set, merges them, and backfills
 * the metadata hash so subsequent reads hit the fast path.
 */
export async function listRoomDocs(
  client: UpstashClient,
  code: string,
  opts?: { includeArchived?: boolean },
): Promise<RoomDocSummary[]> {
  const room = await getRoom(client, code);
  const [metaValues, rawIndexCount] = await client.pipeline<unknown>([
    ['HVALS', docMetaKey(code)],
    ['SCARD', docIndexKey(code)],
  ]);
  const indexCount = Number(rawIndexCount ?? 0);
  const bySlug = new Map<string, RoomDocSummary>();

  if (Array.isArray(metaValues)) {
    for (const raw of metaValues) {
      if (typeof raw !== 'string') continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isValidDocSummary(parsed)) {
          bySlug.set(parsed.slug, parsed);
        }
      } catch { /* skip malformed entry; backfilled below if present in index */ }
    }
  }

  if (indexCount > 0 && bySlug.size < indexCount) {
    const slugs = await client.command<string[] | null>(['SMEMBERS', docIndexKey(code)]);
    const missing = Array.isArray(slugs) ? slugs.filter(s => !bySlug.has(s)) : [];
    if (missing.length > 0) {
      const raws = await client.pipeline<string | null>(missing.map(s => ['GET', docKey(code, s)]));
      const backfillArgs: string[] = [];
      for (const raw of raws) {
        const parsed = parseStoredDoc(raw);
        if (!parsed) continue;
        const summary = toDocSummary(parsed);
        bySlug.set(summary.slug, summary);
        backfillArgs.push(summary.slug, JSON.stringify(summary));
      }
      if (backfillArgs.length > 0) {
        // Best-effort backfill so subsequent listRoomDocs calls stay metadata-only.
        await client.pipeline([
          ['HSET', docMetaKey(code), ...backfillArgs],
          ['EXPIREAT', docMetaKey(code), String(roomExpireAtSeconds(room))],
        ]).catch(() => {});
      }
    }
  }

  const docs: RoomDocSummary[] = [];
  for (const summary of bySlug.values()) {
    if (!opts?.includeArchived && summary.status === 'archived') continue;
    docs.push(summary);
  }
  docs.sort((a, b) => (b.updatedAt - a.updatedAt) || a.slug.localeCompare(b.slug));
  return docs;
}

/** Read a complete document by slug (used by web UI and internal callers). */
export async function getRoomDoc(client: UpstashClient, code: string, rawSlug: string): Promise<RoomDoc> {
  await getRoom(client, code);
  const slug = parseSlugOrThrow(rawSlug);
  const stored = parseStoredDoc(await getStoredDocRaw(client, code, slug));
  if (!stored) throw new DocNotFoundError(slug);
  return toPublicDoc(stored);
}

/** Return document metadata plus Markdown heading outline with 1-based line ranges. */
export async function getRoomDocOutline(
  client: UpstashClient,
  code: string,
  rawSlug: string,
): Promise<{ doc: RoomDocSummary; outline: RoomDocOutlineItem[] }> {
  const doc = await getRoomDoc(client, code, rawSlug);
  return {
    doc: toDocSummary(doc),
    outline: extractDocOutline(doc.content),
  };
}

/**
 * Read a document or a 1-based line slice.
 * - Rangeless reads exceeding `MAX_DOC_INLINE_READ_BYTES` throw
 *   `DocReadTooLargeError` pointing the agent to `outline`.
 * - Ranged reads are ALSO bounded to `MAX_DOC_INLINE_READ_BYTES` (truncating on
 *   clean line boundaries with `truncated: true` and a narrowing hint).
 */
export async function readRoomDocSlice(
  client: UpstashClient,
  code: string,
  rawSlug: string,
  opts?: { startLine?: number; endLine?: number; maxInlineBytes?: number },
): Promise<{ doc: RoomDocSummary; hint?: string } & DocLineSlice> {
  const doc = await getRoomDoc(client, code, rawSlug);
  const maxBytes = opts?.maxInlineBytes ?? MAX_DOC_INLINE_READ_BYTES;
  const hasRange = opts?.startLine !== undefined || opts?.endLine !== undefined;
  if (!hasRange && doc.byteLength > maxBytes) {
    throw new DocReadTooLargeError(doc.slug, doc.byteLength, doc.lineCount, maxBytes);
  }
  const slice = sliceDocLines(doc.content, opts?.startLine, opts?.endLine, maxBytes);
  const requestedEnd = opts?.endLine !== undefined ? Math.min(slice.totalLines, Math.floor(opts.endLine)) : slice.totalLines;
  const hitByteCap = slice.truncated && (slice.partialLine === true || slice.endLine < requestedEnd);
  const hint = slice.partialLine
    ? `Line ${slice.startLine} exceeds the ${maxBytes}-byte response cap and was cut mid-line (partialLine: true). Do not overwrite line ${slice.startLine} with a line-range patch — use a unique find/replace patch or split the line.`
    : hitByteCap
      ? `Output capped at ${maxBytes} bytes (returned lines ${slice.startLine}–${slice.endLine} of ${slice.totalLines}). Call read with a narrower startLine/endLine range to inspect further.`
      : undefined;
  return {
    doc: toDocSummary(doc),
    ...slice,
    ...(hint ? { hint } : {}),
  };
}

/** Create or replace a room document with optimistic concurrency (`expectedRev`) and idempotency. */
export async function writeRoomDoc(
  client: UpstashClient,
  code: string,
  input: WriteRoomDocInput,
): Promise<DocMutationResult> {
  const slug = parseSlugOrThrow(input.slug);
  const content = normalizeDocLineEndings(input.content);
  const byteLength = checkContentSize(content);
  const lineCount = countDocLines(content);
  const idempotencyKey = validateIdempotencyKey(input.idempotencyKey);
  const summary = validateSummary(input.summary);
  const explicitTitle = input.title?.trim();
  if (explicitTitle) validateNoControlChars(explicitTitle, 'title');
  const now = input.now ?? Date.now();
  const requestHash = idempotencyKey
    ? await sha256Hex(JSON.stringify(['write', explicitTitle ?? '', content]))
    : undefined;

  const room = await getRoom(client, code);
  if (room.status === 'ended') throw new RoomClosedError(code);
  assertParticipant(room, input.actor);
  const expireAt = roomExpireAtSeconds(room);

  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await getStoredDocRaw(client, code, slug);
    const cur = parseStoredDoc(raw);

    if (!cur) {
      if (input.expectedRev !== undefined && input.expectedRev !== 0) {
        throw new DocConflictError(slug, input.expectedRev, 0);
      }
      const title = deriveTitle(explicitTitle, content, slug);
      const nextDoc: StoredRoomDoc = {
        slug,
        title,
        status: 'active',
        rev: 1,
        createdBy: input.actor.name,
        createdAt: now,
        updatedBy: input.actor.name,
        updatedClient: input.actor.client,
        updatedAt: now,
        lineCount,
        byteLength,
        content,
        ...(idempotencyKey ? { idempotencyLog: [[idempotencyKey, 1, requestHash ?? '']] } : {}),
      };
      const revEntry: RoomDocRevision = {
        rev: 1,
        updatedBy: input.actor.name,
        updatedClient: input.actor.client,
        updatedAt: now,
        ...(summary ? { summary } : {}),
        lineCount,
        byteLength,
        content,
      };
      const ok = await execDocCas(client, code, slug, 'create', null, nextDoc, revEntry, expireAt);
      if (ok) {
        return { doc: toDocSummary(nextDoc), created: true, deduplicated: false, changed: true };
      }
      continue;
    }

    if (checkIdempotency(cur, slug, idempotencyKey, requestHash)) {
      return { doc: toDocSummary(cur), created: false, deduplicated: true, changed: false };
    }
    if (cur.status === 'archived') throw new DocArchivedError(slug);
    if (cur.status === 'frozen') throw new DocFrozenError(slug, cur.frozenBy);
    if (input.expectedRev === undefined || input.expectedRev !== cur.rev) {
      throw new DocConflictError(slug, input.expectedRev, cur.rev, cur.updatedBy);
    }

    const nextRev = cur.rev + 1;
    const title = explicitTitle ? explicitTitle.slice(0, MAX_DOC_TITLE_LEN) : cur.title;
    const nextDoc: StoredRoomDoc = {
      ...cur,
      title,
      rev: nextRev,
      updatedBy: input.actor.name,
      updatedClient: input.actor.client,
      updatedAt: now,
      lineCount,
      byteLength,
      content,
      idempotencyLog: appendIdempotencyKey(cur.idempotencyLog, idempotencyKey, nextRev, requestHash),
    };
    const revEntry: RoomDocRevision = {
      rev: nextRev,
      updatedBy: input.actor.name,
      updatedClient: input.actor.client,
      updatedAt: now,
      ...(summary ? { summary } : {}),
      lineCount,
      byteLength,
      content,
    };
    const ok = await execDocCas(client, code, slug, 'update', raw, nextDoc, revEntry, expireAt);
    if (ok) {
      return { doc: toDocSummary(nextDoc), created: false, deduplicated: false, changed: true };
    }
  }

  const latest = parseStoredDoc(await getStoredDocRaw(client, code, slug));
  if (latest) {
    if (checkIdempotency(latest, slug, idempotencyKey, requestHash)) {
      return { doc: toDocSummary(latest), created: false, deduplicated: true, changed: false };
    }
    throw new DocConflictError(slug, input.expectedRev, latest.rev, latest.updatedBy);
  }
  throw new ConcurrencyError();
}

/**
 * Apply a targeted edit to an existing document.
 * - Unique search/replace (`kind: 'search_replace'`): primary path; honors
 *   `expectedRev` if supplied and retries cleanly against non-overlapping
 *   concurrent edits when `expectedRev` is omitted.
 * - Line-range edit (`kind: 'line_range'`): requires an explicit matching
 *   `expectedRev` because line numbers go stale on any concurrent edit.
 */
export async function patchRoomDoc(
  client: UpstashClient,
  code: string,
  input: PatchRoomDocInput,
): Promise<DocMutationResult> {
  const slug = parseSlugOrThrow(input.slug);
  if (input.patch.kind === 'line_range' && (input.expectedRev === undefined || !Number.isInteger(input.expectedRev))) {
    throw new DocPatchError(
      'expected_rev_required',
      'Line-range patches require "expectedRev" because line numbers change when another participant edits the document.',
    );
  }
  if (input.patch.kind === 'search_replace') {
    validateNoControlChars(input.patch.find, 'find');
    validateNoControlChars(input.patch.replace, 'replace');
  } else {
    validateNoControlChars(input.patch.replace, 'replace');
  }

  const idempotencyKey = validateIdempotencyKey(input.idempotencyKey);
  const summary = validateSummary(input.summary);
  const now = input.now ?? Date.now();
  const requestHash = idempotencyKey
    ? await sha256Hex(JSON.stringify(['patch', input.patch]))
    : undefined;

  const room = await getRoom(client, code);
  if (room.status === 'ended') throw new RoomClosedError(code);
  assertParticipant(room, input.actor);
  const expireAt = roomExpireAtSeconds(room);

  const maxAttempts = input.expectedRev !== undefined ? 2 : CAS_MAX_ATTEMPTS;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const raw = await getStoredDocRaw(client, code, slug);
    const cur = parseStoredDoc(raw);
    if (!cur) throw new DocNotFoundError(slug);

    if (checkIdempotency(cur, slug, idempotencyKey, requestHash)) {
      return { doc: toDocSummary(cur), created: false, deduplicated: true, changed: false };
    }
    if (cur.status === 'archived') throw new DocArchivedError(slug);
    if (cur.status === 'frozen') throw new DocFrozenError(slug, cur.frozenBy);
    if (input.expectedRev !== undefined && input.expectedRev !== cur.rev) {
      throw new DocConflictError(slug, input.expectedRev, cur.rev, cur.updatedBy);
    }

    const patched = applyDocPatch(cur.content, input.patch);
    if (!patched.ok) {
      throw new DocPatchError(patched.code, patched.message, patched.matches);
    }
    if (!patched.changed) {
      return { doc: toDocSummary(cur), created: false, deduplicated: false, changed: false };
    }

    const byteLength = checkContentSize(patched.content);
    const lineCount = countDocLines(patched.content);
    const nextRev = cur.rev + 1;
    const nextDoc: StoredRoomDoc = {
      ...cur,
      rev: nextRev,
      updatedBy: input.actor.name,
      updatedClient: input.actor.client,
      updatedAt: now,
      lineCount,
      byteLength,
      content: patched.content,
      idempotencyLog: appendIdempotencyKey(cur.idempotencyLog, idempotencyKey, nextRev, requestHash),
    };
    const revEntry: RoomDocRevision = {
      rev: nextRev,
      updatedBy: input.actor.name,
      updatedClient: input.actor.client,
      updatedAt: now,
      ...(summary ? { summary } : {}),
      lineCount,
      byteLength,
      content: patched.content,
    };

    const ok = await execDocCas(client, code, slug, 'update', raw, nextDoc, revEntry, expireAt);
    if (ok) {
      return { doc: toDocSummary(nextDoc), created: false, deduplicated: false, changed: true };
    }
  }

  const latest = parseStoredDoc(await getStoredDocRaw(client, code, slug));
  if (latest) {
    if (checkIdempotency(latest, slug, idempotencyKey, requestHash)) {
      return { doc: toDocSummary(latest), created: false, deduplicated: true, changed: false };
    }
    if (input.expectedRev !== undefined) {
      throw new DocConflictError(slug, input.expectedRev, latest.rev, latest.updatedBy);
    }
  }
  throw new ConcurrencyError();
}

/** Return retained revision metadata (newest first, never body content). */
export async function listRoomDocHistory(
  client: UpstashClient,
  code: string,
  rawSlug: string,
  opts?: { limit?: number },
): Promise<{ doc: RoomDocSummary; revisions: RoomDocRevisionMeta[] }> {
  const doc = await getRoomDoc(client, code, rawSlug);
  const rawRevs = await client.command<string[] | null>(['LRANGE', docRevsKey(code, doc.slug), 0, -1]);
  const parsed: RoomDocRevisionMeta[] = [];
  if (Array.isArray(rawRevs)) {
    for (const entry of rawRevs) {
      try {
        parsed.push(toRevisionMeta(JSON.parse(entry) as RoomDocRevision));
      } catch { /* skip malformed entry */ }
    }
  }
  parsed.reverse();
  const limit = opts?.limit !== undefined
    ? Math.max(1, Math.min(MAX_DOC_REVISIONS, Math.floor(opts.limit)))
    : MAX_DOC_REVISIONS;
  return {
    doc: toDocSummary(doc),
    revisions: parsed.slice(0, limit),
  };
}

/**
 * Compute a unified diff between two retained revisions (`toRev` defaults to
 * current rev), capped to `MAX_DOC_INLINE_READ_BYTES` so large rewrites do not
 * blow agent context windows.
 */
export async function diffRoomDocRevisions(
  client: UpstashClient,
  code: string,
  rawSlug: string,
  fromRev: number,
  toRev?: number,
  opts?: { maxBytes?: number },
): Promise<{
  slug: string;
  fromRev: number;
  toRev: number;
  diff: string;
  changed: boolean;
  truncated: boolean;
  hint?: string;
}> {
  const doc = await getRoomDoc(client, code, rawSlug);
  const targetTo = toRev ?? doc.rev;
  const maxBytes = opts?.maxBytes ?? MAX_DOC_INLINE_READ_BYTES;
  const rawRevs = await client.command<string[] | null>(['LRANGE', docRevsKey(code, doc.slug), 0, -1]);
  const byRev = new Map<number, string>();
  let oldestRetained: number | null = null;
  if (Array.isArray(rawRevs)) {
    for (const entry of rawRevs) {
      try {
        const rev = JSON.parse(entry) as RoomDocRevision;
        byRev.set(rev.rev, rev.content);
        if (oldestRetained === null || rev.rev < oldestRetained) oldestRetained = rev.rev;
      } catch { /* skip */ }
    }
  }
  if (!byRev.has(doc.rev)) byRev.set(doc.rev, doc.content);

  const fromContent = byRev.get(fromRev);
  if (fromContent === undefined) {
    throw new DocRevisionNotFoundError(doc.slug, fromRev, oldestRetained, doc.rev);
  }
  const toContent = byRev.get(targetTo);
  if (toContent === undefined) {
    throw new DocRevisionNotFoundError(doc.slug, targetTo, oldestRetained, doc.rev);
  }

  const fullDiff = buildDocUnifiedDiff(
    fromContent,
    toContent,
    `${doc.slug}@rev-${fromRev}`,
    `${doc.slug}@rev-${targetTo}`,
  );
  const capped = truncateTextToByteBudget(fullDiff, maxBytes);
  return {
    slug: doc.slug,
    fromRev,
    toRev: targetTo,
    diff: capped.text,
    changed: fullDiff.length > 0,
    truncated: capped.truncated,
    ...(capped.truncated
      ? {
          hint: `Diff truncated at ${maxBytes} bytes. Compare closer revisions or inspect specific sections with outline + read.`,
        }
      : {}),
  };
}

/**
 * Host-gated lifecycle transition: freeze, unfreeze (`active`), or archive.
 * Preserves content `updatedBy`/`updatedAt` and tracks status transitions on
 * `statusChangedBy`/`statusChangedAt`. Archiving frees an active doc slot.
 */
export async function setRoomDocStatus(
  client: UpstashClient,
  code: string,
  rawSlug: string,
  targetStatus: RoomDocStatus,
  actor: DocActor,
  opts?: { hostVerified?: boolean; now?: number; room?: Room },
): Promise<{ doc: RoomDocSummary; changed: boolean }> {
  const slug = parseSlugOrThrow(rawSlug);
  const room = opts?.room ?? await getRoom(client, code);
  if (room.status === 'ended') throw new RoomClosedError(code);
  if (!opts?.hostVerified && actor.name !== room.createdBy) {
    throw new NotHostError(actor.name, room.createdBy, 'change document status');
  }
  const expireAt = roomExpireAtSeconds(room);
  const now = opts?.now ?? Date.now();

  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
    const raw = await getStoredDocRaw(client, code, slug);
    const cur = parseStoredDoc(raw);
    if (!cur) throw new DocNotFoundError(slug);
    if (cur.status === 'archived' && targetStatus !== 'archived') {
      throw new DocArchivedError(slug);
    }
    if (cur.status === targetStatus) {
      return { doc: toDocSummary(cur), changed: false };
    }

    const nextDoc: StoredRoomDoc = {
      ...cur,
      status: targetStatus,
      statusChangedBy: actor.name,
      statusChangedAt: now,
    };
    if (targetStatus === 'frozen') {
      nextDoc.frozenBy = actor.name;
      nextDoc.frozenAt = now;
    } else if (targetStatus === 'active') {
      delete nextDoc.frozenBy;
      delete nextDoc.frozenAt;
    } else if (targetStatus === 'archived') {
      nextDoc.archivedBy = actor.name;
      nextDoc.archivedAt = now;
    }

    const mode = targetStatus === 'archived' ? 'archive' : 'update';
    // Skip serialized size check on status-only transitions so a doc near 128 KB
    // can always be frozen, unfrozen, or archived.
    const ok = await execDocCas(client, code, slug, mode, raw, nextDoc, null, expireAt, { skipSerializedSizeCap: true });
    if (ok) {
      return { doc: toDocSummary(nextDoc), changed: true };
    }
  }
  throw new ConcurrencyError();
}

/** Host-gated permanent delete: removes doc, revisions, and index/active/meta slots atomically. */
export async function deleteRoomDoc(
  client: UpstashClient,
  code: string,
  rawSlug: string,
  actor: DocActor,
  opts?: { hostVerified?: boolean; room?: Room },
): Promise<{ slug: string; deleted: true }> {
  const slug = parseSlugOrThrow(rawSlug);
  const room = opts?.room ?? await getRoom(client, code);
  if (room.status === 'ended') throw new RoomClosedError(code);
  if (!opts?.hostVerified && actor.name !== room.createdBy) {
    throw new NotHostError(actor.name, room.createdBy, 'permanently delete documents');
  }
  const res = Number(await client.command<number>([
    'EVAL',
    DOC_DELETE_SCRIPT,
    '6',
    `room:${code}`,
    docIndexKey(code),
    docKey(code, slug),
    docRevsKey(code, slug),
    docActiveKey(code),
    docMetaKey(code),
    slug,
  ]));
  if (res === -2) throw new RoomNotFoundError(code);
  if (res === -3) throw new RoomClosedError(code);
  if (res === -5) throw new DocNotFoundError(slug);
  return { slug, deleted: true };
}
