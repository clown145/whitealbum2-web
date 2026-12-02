import { canonicalizeSavePath, validateSaveBytes } from '../../platform/web/save-transfer.mjs';
import { maxTransferSize } from '../../platform/web/save-zip.mjs';

const accountLimit = 16 * 1024 * 1024;
const manifestLimit = 128 * 1024;
const maxSlots = 3 * 102;
const maxCommits = 256;
const uploadLease = 30 * 60 * 1000;
const stagedLifetime = 24 * 60 * 60 * 1000;
// Even the smallest validated save occupies over 128 KiB.
const cleanupBatch = 128;
const markerSize = 36;
const validHash = /^[0-9a-f]{64}$/;
const validId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

class RepositoryError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function reject(status, code) {
  throw new RepositoryError(status, code);
}

function json(payload, status = 200) {
  return Response.json(payload, { status, headers });
}

function saveKind(path) {
  try {
    if (typeof path === 'string' && canonicalizeSavePath(path) === path) return path.endsWith('/Sys.sav') ? 2 : 1;
  } catch { /* Reject unrecognized save paths uniformly. */ }
  reject(400, 'invalid-save');
}

function headerKind(request) {
  const value = request.headers.get('X-WA2-Save-Path');
  if (value === null) return null;
  let path;
  try { path = decodeURIComponent(value); } catch { reject(400, 'invalid-save'); }
  return { path, kind: saveKind(path) };
}

async function boundedBody(request, limit) {
  if (Number(request.headers.get('Content-Length')) > limit) reject(413, 'quota');
  if (!request.body) reject(400, 'invalid-body');
  const chunks = [];
  const reader = request.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        reject(413, 'quota');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0];
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function hex(buffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function objectKey({ owner, hash, object_id }) {
  return `cloud-saves/v1/${encodeURIComponent(owner)}/${hash}/${object_id}`;
}

const selectHead = `SELECT c.id, c.manifest
  FROM cloud_save_heads h JOIN cloud_save_commits c ON c.owner = h.owner AND c.id = h.commit_id
  WHERE h.owner = ?`;
const selectUsed = 'SELECT COALESCE(SUM(size), 0) AS used FROM cloud_save_blobs WHERE owner = ?';
const selectBlob = 'SELECT * FROM cloud_save_blobs WHERE owner = ? AND hash = ?';

function head(row) {
  return row ? { id: row.id, entries: JSON.parse(row.manifest) } : null;
}

async function repository(db, owner) {
  const [heads, usage] = await db.batch([db.prepare(selectHead).bind(owner), db.prepare(selectUsed).bind(owner)]);
  return { head: head(heads.results[0]), used: usage.results[0].used, limit: accountLimit };
}

async function clearHistory(db, owner) {
  await db.batch([
    db.prepare(`DELETE FROM cloud_save_commits WHERE owner = ? AND id IS NOT (
      SELECT commit_id FROM cloud_save_heads WHERE owner = ?
    )`).bind(owner, owner),
    db.prepare(`UPDATE cloud_save_blobs AS b SET status = 'deleting', expires_at = ?
      WHERE b.owner = ? AND b.status = 'ready' AND b.expires_at = 0
      AND NOT EXISTS (SELECT 1 FROM cloud_save_commit_blobs r WHERE r.owner = b.owner AND r.hash = b.hash)`)
      .bind(Date.now(), owner),
  ]);
}

async function purgeExpired(db, bucket, owner = null) {
  const now = Date.now();
  const candidates = owner === null ? '' : 'AND owner = ?';
  const args = owner === null ? [now, cleanupBatch] : [now, owner, cleanupBatch];
  const [, deleting] = await db.batch([
    db.prepare(`UPDATE cloud_save_blobs SET status = 'deleting',
      expires_at = CASE WHEN status = 'uploading' THEN ? ELSE expires_at END
      WHERE (owner, hash) IN (
        SELECT owner, hash FROM cloud_save_blobs WHERE expires_at > 0 AND expires_at <= ?
        AND status IN ('uploading', 'ready') ${candidates} ORDER BY expires_at LIMIT ?
      )`).bind(now + uploadLease, ...args),
    db.prepare(`SELECT * FROM cloud_save_blobs WHERE status = 'deleting' AND expires_at <= ?
      ${candidates} ORDER BY expires_at LIMIT ?`).bind(...args),
  ]);
  if (!deleting.results.length) return;
  await bucket.delete(deleting.results.map(objectKey));
  // Keep the quota reservation until R2 has confirmed deletion. A later
  // upload gets a new object key even if an older cleanup request finishes late.
  const keys = deleting.results.map(({ owner, hash, object_id }) => [owner, hash, object_id]);
  await db.prepare(`DELETE FROM cloud_save_blobs WHERE status = 'deleting' AND (owner, hash, object_id) IN (
    SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?)
  )`).bind(JSON.stringify(keys)).run();
}

export async function cleanupCloudRepository(env) {
  await purgeExpired(env.CLOUD_SAVE_DB, env.CLOUD_SAVE_BUCKET);
}

async function getBlob(db, bucket, owner, hash, request) {
  const expected = headerKind(request);
  const object = await db.prepare(selectBlob).bind(owner, hash).first();
  if (object?.status !== 'ready' || (expected && !(object.kinds & expected.kind))) reject(404, 'not-found');
  const responseHeaders = { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': String(object.size) };
  if (request.method === 'HEAD') return new Response(null, { headers: responseHeaders });
  const stored = await bucket.get(objectKey(object));
  if (!stored || stored.size !== object.size || !stored.checksums?.sha256 || hex(stored.checksums.sha256) !== hash) {
    await stored?.body?.cancel();
    reject(503, 'storage-unavailable');
  }
  return new Response(stored.body, { headers: responseHeaders });
}

async function reserveBlob(db, owner, hash, size, kind) {
  const now = Date.now();
  const [, , rows] = await db.batch([
    db.prepare(`INSERT INTO cloud_save_blobs (owner, hash, object_id, size, status, kinds, expires_at)
      SELECT ?, ?, ?, ?, 'uploading', ?, ? WHERE
      (SELECT COALESCE(SUM(size), 0) FROM cloud_save_blobs WHERE owner = ?) + ? <= ?
      ON CONFLICT (owner, hash) DO NOTHING`).bind(owner, hash, crypto.randomUUID(), size, kind, now + uploadLease,
        owner, size, accountLimit),
    db.prepare(`UPDATE cloud_save_blobs SET expires_at = MAX(expires_at, ?)
      WHERE owner = ? AND hash = ? AND status = 'uploading' AND expires_at > ?`)
      .bind(now + uploadLease, owner, hash, now),
    db.prepare(selectBlob).bind(owner, hash),
  ]);
  return rows.results[0];
}

async function writeReservedBlob(db, bucket, object, key, body, checksum) {
  // A unique, small marker gives the write a fence in R2. A full delayed PUT
  // cannot resurrect the payload after cleanup deletes its marker or object.
  const token = crypto.randomUUID();
  const tokenBytes = new TextEncoder().encode(token);
  let stored = await bucket.put(key, tokenBytes, { onlyIf: new Headers({ 'If-None-Match': '*' }) }) ||
    await bucket.head(key);
  if (!stored) reject(409, 'upload-retry');
  if (stored.size !== markerSize) return stored;

  const current = await db.prepare(selectBlob).bind(object.owner, object.hash).first();
  if (current?.object_id !== object.object_id || current.status === 'deleting') {
    await bucket.delete(key);
    reject(409, 'upload-retry');
  }
  if (current.status === 'uploading' && current.expires_at <= Date.now()) reject(409, 'upload-retry');
  stored = await bucket.put(key, body, { sha256: checksum, onlyIf: new Headers({ 'If-Match': stored.httpEtag }) }) ||
    await bucket.head(key);
  if (!stored || stored.size === markerSize) reject(409, 'upload-retry');
  return stored;
}

async function putBlob(db, bucket, owner, hash, request) {
  const expected = headerKind(request);
  if (!expected) reject(400, 'invalid-save');
  const body = await boundedBody(request, accountLimit);
  try { validateSaveBytes(expected.path, body); } catch { reject(400, 'invalid-save'); }
  const checksum = await crypto.subtle.digest('SHA-256', body);
  if (hex(checksum) !== hash) reject(400, 'hash-mismatch');
  let object = await reserveBlob(db, owner, hash, body.length, expected.kind);
  if (!object || object.status === 'deleting' || (object.status === 'uploading' && object.expires_at <= Date.now())) {
    await purgeExpired(db, bucket, owner);
    object = await reserveBlob(db, owner, hash, body.length, expected.kind);
  }
  if (!object) reject(413, 'quota');
  if (object.status === 'deleting' || (object.status === 'uploading' && object.expires_at <= Date.now())) {
    reject(409, 'upload-retry');
  }
  if (object.size !== body.length) reject(400, 'hash-mismatch');

  const key = objectKey(object);
  if (object.status === 'uploading') {
    const stored = await writeReservedBlob(db, bucket, object, key, body, checksum);
    if (!stored || stored.size !== body.length || !stored.checksums?.sha256 || hex(stored.checksums.sha256) !== hash) {
      reject(503, 'storage-unavailable');
    }
  }
  const accepted = await db.prepare(`UPDATE cloud_save_blobs SET kinds = kinds | ?, status = 'ready',
    expires_at = CASE WHEN expires_at = 0 THEN 0 ELSE ? END
    WHERE owner = ? AND hash = ? AND object_id = ? AND status IN ('uploading', 'ready')`)
    .bind(expected.kind, Date.now() + stagedLifetime, owner, hash, object.object_id).run();
  if (accepted.meta.changes !== 1) {
    // This generation was taken out of circulation by cleanup, and cannot be
    // referenced by any commit. Compensate even if its write finished late.
    await bucket.delete(key);
    reject(409, 'upload-retry');
  }
  return new Response(null, { status: 204, headers });
}

async function readManifest(request) {
  const body = await boundedBody(request, manifestLimit);
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); }
  catch { reject(400, 'invalid-manifest'); }
  const { baseId, entries, requestId, historyOnly = false } = value ?? {};
  if (baseId !== null && !(typeof baseId === 'string' && validId.test(baseId))) reject(400, 'invalid-manifest');
  if (requestId !== undefined && !(typeof requestId === 'string' && validId.test(requestId))) reject(400, 'invalid-manifest');
  if (typeof historyOnly !== 'boolean') reject(400, 'invalid-manifest');
  if (!Array.isArray(entries) || entries.length > maxSlots) reject(400, 'invalid-manifest');

  const seen = new Set();
  let total = 0;
  const normalized = entries.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) reject(400, 'invalid-manifest');
    const { path, hash, size } = entry;
    saveKind(path);
    if (seen.has(path) || typeof hash !== 'string' || !validHash.test(hash) ||
        !Number.isSafeInteger(size) || size < 1 || size > accountLimit) reject(400, 'invalid-manifest');
    total += size;
    if (total > maxTransferSize) reject(400, 'invalid-manifest');
    seen.add(path);
    return { path, hash, size };
  });
  normalized.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return { baseId, requestId, historyOnly, manifest: JSON.stringify(normalized), count: normalized.length };
}

const commitCount = 'SELECT COUNT(*) FROM cloud_save_commits WHERE owner = ?';

async function commit(db, owner, request) {
  const { baseId, requestId, historyOnly, manifest, count } = await readManifest(request);
  // Only the attempt that inserts a commit may publish its references or HEAD.
  // The prefix distinguishes a replay's requested disposition without a schema change.
  const token = crypto.randomUUID();
  const attemptId = historyOnly ? 'archive:' + token : token;
  const id = requestId ?? token;
  const archive = Number(historyOnly);
  const sql = (query, ...args) => db.prepare(query).bind(...args);
  const [, , , , heads, usage, history, matches] = await db.batch([
    sql(`INSERT INTO cloud_save_commits (owner, id, attempt_id, parent_id, created_at, position, entry_count, manifest)
      SELECT ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM cloud_save_commits WHERE owner = ?), ?, ?
      WHERE (SELECT commit_id FROM cloud_save_heads WHERE owner = ?) IS ?
      AND (? = 1 OR NOT EXISTS (${selectHead} AND c.manifest = ?))
      AND NOT EXISTS (SELECT 1 FROM cloud_save_commits WHERE owner = ? AND id = ?)
      AND (${commitCount}) < ?
      AND NOT EXISTS (
        SELECT 1 FROM json_each(?) AS e WHERE NOT EXISTS (
          SELECT 1 FROM cloud_save_blobs b WHERE b.owner = ? AND b.status = 'ready'
          AND b.hash = json_extract(e.value, '$.hash') AND b.size = json_extract(e.value, '$.size')
          AND (b.kinds & CASE WHEN substr(json_extract(e.value, '$.path'), -8) = '/Sys.sav' THEN 2 ELSE 1 END) > 0
        )
      )`, owner, id, attemptId, baseId, Date.now(), owner, count, manifest, owner, baseId, archive, owner, manifest, owner, id,
      owner, maxCommits, manifest, owner),
    sql(`INSERT INTO cloud_save_commit_blobs (owner, commit_id, hash)
      SELECT DISTINCT c.owner, c.id, json_extract(e.value, '$.hash')
      FROM cloud_save_commits c, json_each(c.manifest) e WHERE c.owner = ? AND c.id = ? AND c.attempt_id = ?`, owner, id, attemptId),
    sql(`UPDATE cloud_save_blobs SET expires_at = 0 WHERE owner = ? AND hash IN (
      SELECT b.hash FROM cloud_save_commit_blobs b JOIN cloud_save_commits c ON b.owner = c.owner AND b.commit_id = c.id
      WHERE c.owner = ? AND c.id = ? AND c.attempt_id = ?
    )`, owner, owner, id, attemptId),
    sql(`INSERT INTO cloud_save_heads (owner, commit_id)
      SELECT owner, id FROM cloud_save_commits WHERE owner = ? AND id = ? AND attempt_id = ? AND ? = 0
      ON CONFLICT (owner) DO UPDATE SET commit_id = excluded.commit_id`, owner, id, attemptId, archive),
    sql(selectHead, owner),
    sql(selectUsed, owner),
    sql(`SELECT (${commitCount}) AS count`, owner),
    sql('SELECT id, attempt_id, parent_id, manifest FROM cloud_save_commits WHERE owner = ? AND id = ?', owner, id),
  ]);
  const current = heads.results[0];
  const used = usage.results[0].used;
  const stored = matches.results[0];
  const isArchive = stored?.attempt_id.startsWith('archive:');
  const result = { head: head(current), used, limit: accountLimit };
  if (historyOnly && isArchive && stored.parent_id === baseId && stored.manifest === manifest) {
    return json({ ...result, archived: head(stored) });
  }
  // An identical publication is also success when an earlier response was
  // lost or another device published the same bytes.
  if (!historyOnly && !isArchive && (!stored || stored.manifest === manifest) && current?.manifest === manifest) {
    return json(result);
  }
  if (stored) reject(409, 'request-id-used');
  if ((current?.id ?? null) !== baseId) reject(409, 'head-changed');
  if (history.results[0].count >= maxCommits) reject(409, 'history-limit');
  reject(400, 'missing-blob');
}

export async function cloudRepository(request, env, path, user) {
  const db = env.CLOUD_SAVE_DB;
  const bucket = env.CLOUD_SAVE_BUCKET;
  const owner = user.id;
  const method = request.method;
  try {
    if (['POST', 'PUT', 'DELETE'].includes(method) && request.headers.get('Origin') !== new URL(request.url).origin) {
      reject(403, 'invalid-origin');
    }
    if (method === 'GET' && path === '/repository') return json(await repository(db, owner));
    if (method === 'GET' && path === '/history') {
      const { results } = await db.prepare(`SELECT id, parent_id AS parentId, created_at AS createdAt, entry_count AS count
        FROM cloud_save_commits WHERE owner = ? ORDER BY position DESC`)
        .bind(owner).all();
      return json({ commits: results });
    }
    if (method === 'DELETE' && path === '/history') {
      await clearHistory(db, owner);
      await purgeExpired(db, bucket, owner);
      return json(await repository(db, owner));
    }
    if (method === 'POST' && path === '/commits') return await commit(db, owner, request);
    const match = /^\/(commits|blobs)\/([^/]+)$/.exec(path);
    if (match) {
      const [, resource, id] = match;
      if (resource === 'commits' && method === 'GET' && validId.test(id)) {
        const row = await db.prepare('SELECT id, manifest FROM cloud_save_commits WHERE owner = ? AND id = ?')
          .bind(owner, id).first();
        if (!row) reject(404, 'not-found');
        return json(head(row));
      }
      if (resource === 'blobs' && validHash.test(id)) {
        if (method === 'PUT') return await putBlob(db, bucket, owner, id, request);
        if (method === 'GET' || method === 'HEAD') return await getBlob(db, bucket, owner, id, request);
      }
    }
    reject(404, 'not-found');
  } catch (error) {
    if (error instanceof RepositoryError) return json({ error: error.code }, error.status);
    return json({ error: 'storage-unavailable' }, 503);
  }
}
