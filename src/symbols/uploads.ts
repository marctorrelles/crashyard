// Sentry's chunked uploads: sentry-cli and the build plugins send a file as chunks named by their SHA-1, then ask
// to assemble them. A debug file becomes one row per object (architecture) with its SymCache; a ProGuard mapping one
// row with its ProguardCache; an artifact bundle (a zip of minified files and source maps) is indexed by its files' debug ids.
import { createHash } from 'node:crypto'
import { unzipSync, strFromU8 } from 'fflate'
import type { Symbolic } from './symcache'

export const CHUNK_SIZE = 8 * 1024 * 1024
// What a 128 MB isolate can assemble and convert itself: the file, then its copy in the Wasm module that makes the
// SymCache, which grows to about three times the file (a 16 MB dSYM took 44 MB, a 107 MB one 328 MB)
export const MAX_FILE = 48 * 1024 * 1024
// With the SymCache builder (builder.ts), debug files past WORKER_FILE go to it, up to BIG_FILE: its container has 4 GB
export const WORKER_FILE = 16 * 1024 * 1024
export const BIG_FILE = 512 * 1024 * 1024
// A ProGuard mapping's ProguardCache, read in place at lookup, is about 45% of the mapping; making one takes about
// 4.4 times the mapping in Wasm (8 MB took 36 MB), so past PROGUARD_WORKER it's the builder's. A lookup holds the
// cache in the isolate, so it stops at MAX_PROGUARD_CACHE: a 112 MB mapping makes 48 MB, read in 50 MB of Wasm
export const PROGUARD_WORKER = 8 * 1024 * 1024
export const MAX_PROGUARD_CACHE = 64 * 1024 * 1024
// A minified file and its source map make a SourceMapCache in 10 to 14 times the two in Wasm (a 3.4 MB pair took
// 45 MB, Caliu's worker of 20.4 MB 207 MB), so a pair past SOURCEMAP_WORKER is the builder's. A lookup holds the cache
// in the shared module, so it stops at MAX_SOURCEMAP_CACHE: Caliu's worker makes 21.6 MB. A cache is 1.06 to 1.7 times
// its pair, so a pair past MAX_SOURCEMAP_PAIR is refused before it's unzipped, and the rest when the builder says
export const SOURCEMAP_WORKER = 4 * 1024 * 1024
export const MAX_SOURCEMAP_CACHE = 32 * 1024 * 1024
export const MAX_SOURCEMAP_PAIR = 30 * 1024 * 1024
// Megabytes with one decimal, rounded up, so a pair just past a limit doesn't read as at it
const mb = (bytes: number) => Math.ceil((bytes / 1024 / 1024) * 10) / 10
/** Asks the builder's container: a path and the file as the body */
export type Build = (path: string, body: ReadableStream, size: number) => Promise<Response>

export const chunkKey = (sha1: string) => `chunks/${sha1}`

export async function sha1(bytes: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest('SHA-1', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Which of these chunks aren't in R2 yet */
export async function missingChunks(files: R2Bucket, chunks: string[]) {
  const heads = await Promise.all(chunks.map((c) => files.head(chunkKey(c))))
  return chunks.filter((_, i) => !heads[i])
}

/** The chunks, joined, and checked against the file's SHA-1 */
export async function joinChunks(
  files: R2Bucket,
  chunks: string[],
  checksum: string,
): Promise<Uint8Array<ArrayBuffer>> {
  // Sizes first, then each chunk read into its place: the file is held once, not beside a copy of every chunk
  const objects = await Promise.all(
    chunks.map(async (c) => {
      const object = await files.head(chunkKey(c))
      if (!object) throw new Error(`chunk ${c} is gone`)
      return object
    }),
  )
  const size = objects.reduce((n, o) => n + o.size, 0)
  if (size > MAX_FILE)
    throw new Error(
      `This file is over ${MAX_FILE / 1024 / 1024} MB, the most crashyard can process here. Debug files can be bigger with the SymCache builder (docs/deploying.md).`,
    )
  const file = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    const object = await files.get(chunkKey(c))
    if (!object) throw new Error(`chunk ${c} is gone`)
    const part = new Uint8Array(await object.arrayBuffer())
    if (at + part.length > size) throw new Error('the chunks don’t add up to the checksum')
    file.set(part, at)
    at += part.length
  }
  if ((await sha1(file)) !== checksum) throw new Error('the chunks don’t add up to the checksum')
  return file
}

/** The size of the file the chunks make, from their heads */
export async function chunksSize(files: R2Bucket, chunks: string[]) {
  const heads = await Promise.all(chunks.map((c) => files.head(chunkKey(c))))
  return heads.reduce((n, h, i) => {
    if (!h) throw new Error(`chunk ${chunks[i]} is gone`)
    return n + h.size
  }, 0)
}

/** The chunks joined straight into R2 as a multipart upload, never whole in memory, and checked against the file's
 *  SHA-1; a file that doesn't add up is aborted. sentry-cli's chunks are all CHUNK_SIZE but the last, as R2's parts
 *  must be */
export async function assembleInto(files: R2Bucket, chunks: string[], checksum: string, key: string) {
  const hash = createHash('sha1')
  const upload = await files.createMultipartUpload(key)
  try {
    const parts: R2UploadedPart[] = []
    for (const [i, c] of chunks.entries()) {
      const object = await files.get(chunkKey(c))
      if (!object) throw new Error(`chunk ${c} is gone`)
      const part = new Uint8Array(await object.arrayBuffer())
      hash.update(part)
      parts.push(await upload.uploadPart(i + 1, part))
    }
    if (hash.digest('hex') !== checksum) throw new Error('the chunks don’t add up to the checksum')
    await upload.complete(parts)
  } catch (error) {
    await upload.abort().catch(() => {})
    throw error
  }
}

// A ProGuard (R8) mapping: lines of `original.Class -> obfuscated:`, with comments
const isProguard = (file: Uint8Array) =>
  /^(?:#[^\n]*\n)*[\w.$]+ -> [\w.$]+:\s*$/m.test(strFromU8(file.subarray(0, 4096)).split('\n').slice(0, 40).join('\n'))

const mappingId = (claimed: string | undefined, name: string) => {
  const debugId = claimed?.toLowerCase() ?? name.match(/[0-9a-f-]{36}/i)?.[0].toLowerCase()
  if (!debugId) throw new Error('a ProGuard mapping needs its UUID (sentry-cli upload-proguard sets it)')
  return debugId
}

// Waits before each new try at the builder, when it threw (Cloudflare had no container instance for it in the Durable
// Object's own 30 s, the Durable Object was reset) or answered a gateway's 502, 503 or 504: about five minutes in
// all with the Durable Object's waits, as one miss failed a whole iOS archive
export const BUILD_RETRIES = [2, 5, 10, 20, 40].map((s) => s * 1000)
const RETRIED = new Set([502, 503, 504])

/** Asks the builder's container, trying again while it can't be reached, and says what it refused. `body` makes the
 *  file afresh for each try, as a stream is read once; `waits` are BUILD_RETRIES but in tests */
export async function ask(
  build: Build,
  path: string,
  body: () => ReadableStream | Promise<ReadableStream>,
  size: number,
  waits = BUILD_RETRIES,
) {
  for (let i = 0; ; i++) {
    const stream = await body()
    let answer: Response
    try {
      answer = await build(path, stream, size)
    } catch (error) {
      if (i >= waits.length) throw error
      console.warn(`SymCache builder ${path}: try ${i + 1} failed, trying again`, error)
      await new Promise((resolve) => setTimeout(resolve, waits[i]))
      continue
    }
    if (answer.ok) return answer
    if (RETRIED.has(answer.status) && i < waits.length) {
      await answer.body?.cancel()
      console.warn(`SymCache builder ${path}: try ${i + 1} answered HTTP ${answer.status}, trying again`)
      await new Promise((resolve) => setTimeout(resolve, waits[i]))
      continue
    }
    const why = (await answer.json().catch(() => null)) as { error?: string } | null
    throw new Error(why?.error ?? `the SymCache builder answered HTTP ${answer.status}`)
  }
}

/** What the builder made, straight on to R2 at the length it sent in `x-length` */
async function putBuilt(files: R2Bucket, key: string, answer: Response, max = Infinity) {
  const length = Number(answer.headers.get('x-length'))
  if (!length || !answer.body) throw new Error('the SymCache builder sent no SymCache')
  if (length > max) {
    await answer.body.cancel()
    throw new Error(
      `This ProGuard mapping is too big to read crash reports with. Its lookup table is ${Math.ceil(length / 1024 / 1024)} MB and crashyard can hold ${max / 1024 / 1024} MB.`,
    )
  }
  const { readable, writable } = new FixedLengthStream(length)
  const piped = answer.body.pipeTo(writable)
  await Promise.all([files.put(key, readable), piped])
}

export type DebugFileRow = {
  id: number
  debug_id: string
  code_id: string | null
  arch: string | null
  kind: string
  name: string
  checksum: string
  size: number
  /** 1 with debug info, 0 a symbol table only, null for a mapping or a file uploaded before 0040 */
  debug_info: number | null
  created_at: number
}

/** Stores an assembled debug file: one row per object, its SymCache beside it. Returns the rows. A ProGuard mapping
 *  past PROGUARD_WORKER goes to the builder, when there's one */
export async function storeDebugFile(
  env: { DB: D1Database; FILES: R2Bucket },
  symbolic: () => Promise<Symbolic>,
  build: Build | undefined,
  projectId: number,
  checksum: string,
  name: string,
  claimedDebugId: string | undefined,
  file: Uint8Array<ArrayBuffer>,
  now: number,
): Promise<DebugFileRow[]> {
  const fileKey = `debug-files/${projectId}/${checksum}`
  const rows: Omit<DebugFileRow, 'id'>[] = []
  const caches: [string, Uint8Array][] = []
  if (isProguard(file)) {
    const debugId = mappingId(claimedDebugId, name)
    const key = `symcaches/${projectId}/${debugId}/${checksum}`
    if (file.length <= PROGUARD_WORKER) caches.push([key, (await symbolic()).proguardCache(file)])
    else if (build)
      await putBuilt(
        env.FILES,
        key,
        await ask(build, '/proguardcache', () => new Blob([file]).stream(), file.length),
        MAX_PROGUARD_CACHE,
      )
    else
      throw new Error(
        `ProGuard mappings over ${PROGUARD_WORKER / 1024 / 1024} MB need the SymCache builder. See docs/deploying.md.`,
      )
    rows.push({
      debug_id: debugId,
      code_id: null,
      arch: null,
      kind: 'proguard',
      name,
      checksum,
      size: file.length,
      debug_info: null,
      created_at: now,
    })
  } else {
    // One instance per file: its memory grows to a few times the file, and is dropped with it
    const s = await symbolic()
    for (const object of s.objects(file)) {
      if (!object.hasDebugInfo && !object.hasSymbols) continue
      const debugId = object.debugId.toLowerCase()
      caches.push([`symcaches/${projectId}/${debugId}/${checksum}`, s.symcache(file, object.debugId)])
      rows.push({
        debug_id: debugId,
        code_id: object.codeId,
        arch: object.arch,
        kind: object.fileFormat,
        name,
        checksum,
        size: file.length,
        debug_info: object.hasDebugInfo ? 1 : 0,
        created_at: now,
      })
    }
    if (!rows.length) throw new Error('nothing to symbolicate with in this file: no debug info, no symbols')
  }
  await Promise.all([env.FILES.put(fileKey, file), ...caches.map(([key, bytes]) => env.FILES.put(key, bytes))])
  return insertRows(env.DB, projectId, checksum, fileKey, rows, now)
}

/**
 * A debug file too big for the worker, its chunks joined into R2 and its SymCaches (a ProGuard mapping's
 * ProguardCache) made by the builder's container, each streamed from R2 to it and back: the worker never holds the
 * file
 */
export async function storeBigDebugFile(
  env: { DB: D1Database; FILES: R2Bucket },
  build: Build,
  projectId: number,
  checksum: string,
  name: string,
  claimedDebugId: string | undefined,
  chunks: string[],
  size: number,
  now: number,
): Promise<DebugFileRow[]> {
  const fileKey = `debug-files/${projectId}/${checksum}`
  await assembleInto(env.FILES, chunks, checksum, fileKey)
  try {
    // Read from R2 again for each try at the builder
    const send = (path: string) =>
      ask(
        build,
        path,
        async () => {
          const object = await env.FILES.get(fileKey)
          if (!object) throw new Error('the assembled file is gone')
          return object.body
        },
        size,
      )
    const head = await env.FILES.get(fileKey, { range: { offset: 0, length: 4096 } })
    if (head && isProguard(new Uint8Array(await head.arrayBuffer()))) {
      const debugId = mappingId(claimedDebugId, name)
      const cache = await send('/proguardcache')
      await putBuilt(env.FILES, `symcaches/${projectId}/${debugId}/${checksum}`, cache, MAX_PROGUARD_CACHE)
      const row = {
        debug_id: debugId,
        code_id: null,
        arch: null,
        kind: 'proguard',
        name,
        checksum,
        size,
        debug_info: null,
        created_at: now,
      }
      return await insertRows(env.DB, projectId, checksum, fileKey, [row], now)
    }
    const objects = (await (await send('/objects')).json()) as {
      debugId: string
      codeId: string | null
      arch: string
      fileFormat: string
      hasDebugInfo: boolean
      hasSymbols: boolean
    }[]
    const rows: Omit<DebugFileRow, 'id'>[] = []
    for (const object of objects.filter((o) => o.hasDebugInfo || o.hasSymbols)) {
      const debugId = object.debugId.toLowerCase()
      const answer = await send(`/symcache?id=${encodeURIComponent(object.debugId)}`)
      await putBuilt(env.FILES, `symcaches/${projectId}/${debugId}/${checksum}`, answer)
      rows.push({
        debug_id: debugId,
        code_id: object.codeId,
        arch: object.arch,
        kind: object.fileFormat,
        name,
        checksum,
        size,
        debug_info: object.hasDebugInfo ? 1 : 0,
        created_at: now,
      })
    }
    if (!rows.length) throw new Error('nothing to symbolicate with in this file: no debug info, no symbols')
    return insertRows(env.DB, projectId, checksum, fileKey, rows, now)
  } catch (error) {
    await env.FILES.delete(fileKey)
    throw error
  }
}

async function insertRows(
  db: D1Database,
  projectId: number,
  checksum: string,
  fileKey: string,
  rows: Omit<DebugFileRow, 'id'>[],
  now: number,
) {
  const stored: DebugFileRow[] = []
  for (const row of rows) {
    const symcacheKey = `symcaches/${projectId}/${row.debug_id}/${checksum}`
    const r = await db
      .prepare(
        `INSERT INTO debug_files (project_id, checksum, name, debug_id, code_id, arch, kind, file_key, symcache_key, size, debug_info, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, debug_id, checksum) DO UPDATE SET name = excluded.name RETURNING *`,
      )
      .bind(
        projectId,
        checksum,
        row.name,
        row.debug_id,
        row.code_id,
        row.arch,
        row.kind,
        fileKey,
        symcacheKey,
        row.size,
        row.debug_info,
        now,
      )
      .first<DebugFileRow>()
    stored.push(r!)
  }
  return stored
}

/** Parts one after the other as one stream of known length, for a request's body or an R2 put: never copied into one
 *  buffer (a Blob copies its parts). A write that fails is the reader's to report */
function concatenated(parts: Uint8Array[]) {
  const { readable, writable } = new FixedLengthStream(parts.reduce((n, p) => n + p.length, 0))
  const writer = writable.getWriter()
  ;(async () => {
    for (const part of parts) await writer.write(part)
    await writer.close()
  })().catch(() => {})
  return readable
}

const tooBig = (name: string, what: string, size: number, max: number) =>
  `${name} is too big to read crash reports with. ${what} is ${mb(size)} MB and crashyard can hold ${max / 1024 / 1024} MB.`

/** A big pair's SourceMapCache, made by the builder from the minified file then its map, sent afresh on each try */
async function builtSourceMapCache(build: Build, name: string, minified: Uint8Array, map: Uint8Array) {
  const answer = await ask(
    build,
    `/sourcemapcache?minified=${minified.length}`,
    () => concatenated([minified, map]),
    minified.length + map.length,
  )
  const length = Number(answer.headers.get('x-length'))
  if (length > MAX_SOURCEMAP_CACHE) {
    await answer.body?.cancel()
    throw new Error(tooBig(name, 'Its lookup table', length, MAX_SOURCEMAP_CACHE))
  }
  const cache = new Uint8Array(await answer.arrayBuffer())
  if (!length || cache.length !== length) throw new Error('the SymCache builder sent no SourceMapCache')
  return cache
}

type Manifest = {
  files?: Record<string, { url?: string; type?: string; headers?: Record<string, string> }>
  release?: string
  dist?: string
}

/** Stores an artifact bundle: a SourceMapCache for each minified file with its map, indexed by debug id and URL.
 * A pair past SOURCEMAP_WORKER goes to the builder, when there's one. Returns the debug ids in it */
export async function storeBundle(
  env: { DB: D1Database; FILES: R2Bucket },
  symbolic: () => Promise<Symbolic>,
  build: Build | undefined,
  projectIds: number[],
  checksum: string,
  release: string | undefined,
  dist: string | undefined,
  file: Uint8Array,
  now: number,
): Promise<string[]> {
  // The zip's directory gives each file's size: only the manifest is unzipped now, and each pair later on its own, so
  // a bundle's files are never all held at once
  const sizes = new Map<string, number>()
  const manifestJson = unzipSync(file, {
    filter: (f) => {
      sizes.set(f.name, f.originalSize)
      return f.name === 'manifest.json'
    },
  })['manifest.json']
  if (!manifestJson) throw new Error('not an artifact bundle: no manifest.json')
  const manifest = JSON.parse(strFromU8(manifestJson)) as Manifest
  const files = Object.entries(manifest.files ?? {}).map(([path, f]) => {
    const headers = Object.fromEntries(Object.entries(f.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
    return {
      path,
      url: f.url ?? null,
      type: f.type ?? 'unknown',
      debugId: headers['debug-id']?.toLowerCase(),
      sourcemap: headers.sourcemap,
    }
  })
  const maps = files.filter((f) => f.type === 'source_map')
  // A minified file's map: the one with its debug id, or the one its `sourcemap` header names (beside it)
  const pairs = files
    .filter((f) => f.type === 'minified_source')
    .map((min) => {
      const byId = min.debugId ? maps.find((m) => m.debugId === min.debugId) : undefined
      const mapUrl =
        min.sourcemap && min.url ? `~${new URL(min.sourcemap, `http://x${min.url.slice(1)}`).pathname}` : undefined
      const byUrl = mapUrl ? maps.find((m) => m.url === mapUrl) : undefined
      return { min, map: byId ?? byUrl }
    })
    .filter(
      (p): p is { min: (typeof files)[number]; map: (typeof files)[number] } =>
        !!p.map && sizes.has(p.min.path) && sizes.has(p.map.path),
    )
    .map((p) => ({ ...p, size: sizes.get(p.min.path)! + sizes.get(p.map.path)! }))
  const name = (p: (typeof pairs)[number]) => p.min.url ?? p.min.path
  const huge = pairs.find((p) => p.size > MAX_SOURCEMAP_PAIR)
  if (huge) throw new Error(tooBig(name(huge), 'With its source map it', huge.size, MAX_SOURCEMAP_PAIR))
  const big = pairs.find((p) => p.size > SOURCEMAP_WORKER)
  if (big && !build)
    throw new Error(
      `${name(big)} and its source map are ${mb(big.size)} MB together. crashyard processes up to ${SOURCEMAP_WORKER / 1024 / 1024} MB of them itself, and bigger ones need the SymCache builder. See docs/deploying.md.`,
    )
  const unzip = (p: (typeof pairs)[number]) => {
    const entries = unzipSync(file, { filter: (f) => f.name === p.min.path || f.name === p.map.path })
    return [entries[p.min.path], entries[p.map.path]] as const
  }
  // Each cache is held until the put, as the packed object's length must be known before it starts
  const built: Uint8Array[] = []
  // The builder's first, so the Wasm module's memory isn't held while a big pair is
  for (const [i, p] of pairs.entries())
    if (p.size > SOURCEMAP_WORKER) built[i] = await builtSourceMapCache(build!, name(p), ...unzip(p))
  if (pairs.some((p) => p.size <= SOURCEMAP_WORKER)) {
    const s = await symbolic()
    for (const [i, p] of pairs.entries()) if (p.size <= SOURCEMAP_WORKER) built[i] = s.sourcemapcache(...unzip(p))
  }
  // Every file's SourceMapCache packed into one object, each read back by its range: one put a cache would queue
  // behind the Worker's six connections, and a server build's two hundred of them held an upload half a minute
  const cacheKey = `smcaches/${checksum}`
  let offset = 0
  const caches = pairs.map((p, i) => {
    offset += built[i].length
    return { ...p, offset: offset - built[i].length, length: built[i].length }
  })
  const fileKey = `bundles/${checksum}`
  await Promise.all([env.FILES.put(fileKey, file), caches.length && env.FILES.put(cacheKey, concatenated(built))])
  for (const projectId of projectIds) {
    const bundle = await env.DB.prepare(
      `INSERT INTO artifact_bundles (project_id, checksum, release, dist, file_key, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, checksum) DO UPDATE SET release = COALESCE(excluded.release, release) RETURNING id`,
    )
      .bind(
        projectId,
        checksum,
        release ?? manifest.release ?? null,
        dist ?? manifest.dist ?? null,
        fileKey,
        file.length,
        now,
      )
      .first<{ id: number }>()
    const statements = caches.map((c) =>
      env.DB.prepare(
        `INSERT OR REPLACE INTO artifact_files (bundle_id, project_id, debug_id, type, path, url, cache_key, cache_offset, cache_length)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        bundle!.id,
        projectId,
        c.min.debugId ?? '',
        'minified_source',
        c.min.path,
        c.min.url,
        cacheKey,
        c.offset,
        c.length,
      ),
    )
    if (statements.length) await env.DB.batch(statements)
  }
  return [...new Set(caches.map((c) => c.min.debugId).filter((d): d is string => !!d))]
}
