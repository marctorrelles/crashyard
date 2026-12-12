# Symbols

Readable stacks: what sentry-cli and the build plugins upload, and mapping each event's frames back to the source
before it's grouped. Sentry's own way, with Sentry's own code (`symbolic`, as WebAssembly: see `symcache/`).

- `symcache.ts`: the glue to `symcache.wasm`, with stubs for the WASI calls it imports. `symbolic(module)` makes an
  instance; its memory only grows, so uploads use a fresh one each (`freshSymbolic`) and lookups share one per
  isolate (`sharedSymbolic`, in `module.ts`, the only file that imports the `.wasm`; tests compile it themselves).
  `load` reads a stream straight into the module's memory (`Loaded`, kept until `free`), and `lookup` reads a loaded
  SymCache, so one is never held twice.
- `builder.ts`: `SymcacheBuilder`, the Durable Object in front of the SymCache builder's container
  (`symcache/Dockerfile`), exported by `src/server.ts` and bound as `SYMCACHE_BUILDER` only where
  `wrangler.local.json` adds the container: it starts it (stopped a minute after its last request), waits for
  `/health`, and passes the request on. Started again on every try while not running: when Cloudflare has no instance
  to place it on ("there is no container instance that can be provided to this Durable Object, try again later") a
  start just doesn't happen, so one start then polling `/health` for 30 s failed whole iOS archives (two real
  app builds); `@cloudflare/containers` retries the same way. That alone still failed two more app archives, so the
  worker tries again too (`ask` in `uploads.ts`): when the Durable Object throws (no instance in its 30 s, a reset)
  or answers 502, 503 or 504, after 2, 5, 10, 20 and 40 s (`BUILD_RETRIES`), about five minutes in all, each try with
  the file read afresh (from R2 for a big one); a refusal (the container's 422) isn't tried again. One for the
  deployment (`idFromName('builder')`), so uploads take turns; 501 when there's no container, as on a dev server
  without `CONTAINERS=1`, so the worker doesn't wait on it.
- `uploads.ts`: chunks (R2 `chunks/<sha1>`, deleted once assembled; an R2 rule drops strays after a day) joined
  into one buffer sized from their heads (the file held once) and checked; files up to 48 MB (`MAX_FILE`, what sentry-cli
  is told as `maxFileSize`: the file, its copy in the Wasm module and the conversion, about three times the file, must
  fit a 128 MB isolate). With the SymCache builder (`builder.ts`), sentry-cli is told `BIG_FILE`, 512 MB, and a debug
  file over `WORKER_FILE`, 16 MB, goes to it (`storeBigDebugFile`): its chunks joined straight into R2 as a multipart
  upload (`assembleInto`, SHA-1 by `node:crypto` as the parts go; R2's parts must be one size but the last, as
  sentry-cli's chunks are), then streamed from R2 to the container twice, `/objects` and each object's `/symcache`,
  the SymCache streamed back to R2 at the length the container sends in `x-length` (a Durable Object drops
  Content-Length); the worker never holds the file. A bundle's zip stays within 48 MB, but what limits it is
  converting: a minified file and its source map make a SourceMapCache in 10 to 14 times the two in Wasm, so a pair
  over `SOURCEMAP_WORKER`, 4 MB together (under 56 MB of Wasm), goes to the builder's `/sourcemapcache`, the minified
  file then its map as one body (`?minified=` its length), and is refused without a builder before anything is
  stored. Measured 2026-12-12 in Node, the Wasm module's memory after one conversion: 1.9 MB took 20 MB, 3.4 MB 45 MB,
  5.6 MB 63 MB, 8.9 MB 118 MB, 9.7 MB 131 MB, Caliu's worker (7.4 MB and a 13 MB map) 207 MB, its `exceededMemory`
  on production; natively 0.5 s, the same 21.6 MB cache byte for byte. A lookup holds a SourceMapCache in the shared module
  (`pinSymcache`, below), so the builder's over `MAX_SOURCEMAP_CACHE`, 32 MB, is refused; a cache is 1.06 to 1.7 times its pair, so a pair over `MAX_SOURCEMAP_PAIR`, 30 MB, is refused
  from the zip's directory, before it's unzipped. `storeBundle` reads the zip's directory for the sizes and unzips the
  manifest, then each pair on its own when it's made (fflate's `filter`), the builder's first so the Wasm module isn't
  held meanwhile. The builder's body and the packed object are the parts streamed one after the other through a
  `FixedLengthStream` (`concatenated`), as a Blob copies its parts. What's left: every cache of a bundle is held until
  the packed object's put, which needs its length up front (two of Caliu's size would be 43 MB, with the zip and one
  pair beside them while the second is made). Putting each as it's made would mean a multipart upload, whose parts
  must all be one size but the last: the caches re-cut into equal parts, not worth it while one big pair a bundle is
  what's seen. A ProGuard mapping becomes a
  ProguardCache (the proguard crate's, read in place as a SymCache is, about 45% of the mapping), stored where a
  SymCache goes: made in the worker up to `PROGUARD_WORKER`, 8 MB (making one takes about 4.4 times the mapping in
  Wasm), past it by the builder's `/proguardcache` (from memory in `storeDebugFile`, from R2 in `storeBigDebugFile`),
  and refused without a builder; a cache over `MAX_PROGUARD_CACHE`, 64 MB, is refused, as a lookup holds it. Measured
  2026-10-29 on a 112 MB R8 mapping: a 48 MB cache in 0.85 s natively, read in 50 MB of Wasm, a lookup in 3 ms
  (building the old `ProguardMapper` took 561 MB and 0.5 s). Measured on a 107 MB arm64 dSYM: the Wasm module grew to 328 MB in Node, the
  native builder made the same 40 MB SymCache in 1.5 s. `uploads.test.ts` (a fake builder: assembled, stored,
  checksum refused, a big mapping's cache stored, one too big to read refused, the builder's error said; a bundle's big
  pair sent to the builder and packed with a small one made in the worker, refused without a builder, a pair too big
  refused before it's unzipped, its cache too big refused; `ask` tried
  again on no instance and a 503, given up after its tries, a refusal not tried again) and `test/big-dsym.e2e.test.ts` (opt-in). A
  debug file becomes a row per object with its
  SymCache (`symcaches/…`); a ProGuard mapping one row (its UUID from sentry-cli) with its ProguardCache; an artifact bundle (zip
  with `manifest.json`) becomes a SourceMapCache per minified file and its map, found by debug id or URL (`~/path`),
  all packed into one object (`smcaches/<checksum>`, each file's `cache_offset`/`cache_length` read back as a range):
  a put each queued behind the Worker's six connections and held a 226-file server bundle's assemble ~34 s. Rows
  from before 0035 have no offset and read their whole `smcaches/<checksum>/<file>`.
- `symbolicate.ts`: on each event, before grouping, every stack: the exceptions', then each thread's, with the same
  caches. A debug id's file (`debugFilesFor`) is one with debug info before a symbol table only (an
  executable sent beside its dSYM shares its debug id), then the larger, then the newest: size tells files from before
  0040 apart, and a target whose code didn't change sends its executable again with each build but its dSYM once (25
  of production project 4's debug ids, 2026-11-04), so the newest is often an executable. Native frames by address within their image (the crashing
  frame as is, the others one byte back: return addresses), inlined calls as frames of their own; Android frames and
  obfuscated exception classes through the mapping's ProguardCache, pinned as SymCaches are (a row without one is
  missing); JavaScript through SourceMapCaches, with context lines. Each image's
  addresses go in one SymCache lookup, each mapping's frames, every stack's and the classes, in one ProGuard call, and
  each SourceMapCache's frames in one lookup. Mapped
  frames are marked `symbolicated` so a second pass leaves them be. Debug files an event lacked go in
  `missingDebugFiles`, shown on the event; the OS's own libraries (`/usr/lib/`, `/System/`, Android's `/system/`,
  `/apex/`…) never do, as no one can upload theirs. Checked against a real sentry-cocoa 9.31 crash on macOS. Which file a debug id or URL names is cached in the isolate for ten
  minutes (48 MB budget); an upload forgets the negative lookups of its project. The caches themselves are kept in the
  shared module's memory (`pinSymcache`, 64 MB for all, first in first out, one alone may be bigger: a 107 MB dSYM's
  is 40 MB): SymCaches, ProguardCaches and SourceMapCaches (a bundle's by its range of the packed object), read there
  straight from R2, never stale as their key names the file's checksum; a lookup pins those it uses until it's done,
  so a load for another event between its awaits can't free them. SourceMapCaches used to be held in the isolate and
  copied into Wasm for each frame: Caliu's worker's 21.6 MB cache cost 16.6 ms of CPU for a 30-frame event in Node
  (2026-12-12). Loaded in place it's 10 ms once an isolate, then 0.35 ms an event, in 23.1 MB of Wasm. Each debug file whose cache a lookup read, and each bundle a
  source map came from, gets `last_used_at` for retention (`pruneUploads`, `src/data/projects.ts`): `markUsed`, one
  `UPDATE` for the rows not noted in a day (the row read carries it, so no extra read), guarded in SQL so two isolates
  don't both write, moved in place so a bundle row remembered for ten minutes isn't written again. Of several rows
  for one debug id (sentry-cli uploads a dSYM's DWARF and its binary's symbol table as two checksums with the same
  debug id and time), the lookup takes the first by `created_at DESC`, an arbitrary one of a tie, and only that row is
  noted: retention keeps an upload's rows together, so the other stays as long. `symbolicate.test.ts`: which file a debug id reads, a JavaScript event's frames
  through a cache loaded from its range in one lookup, caches kept within the budget and freed first in first out.
- `reprocess.ts`: after an upload, the project's events of the last 30 days that named its debug ids (one JSON value,
  a bundle has hundreds; failures logged, as it runs after the answer) are mapped
  again, grouped as ingest groups them (`groupingFor` in `src/ingest/store.ts`: the project's grouping rules, then its
  grouping version, each event's `fingerprint` and `grouping_version` rewritten), and their issues regrouped (the new
  fingerprint, its old one kept in `issue_fingerprints` as `regrouped`, or a merge into the issue that already has
  it). `reprocess.test.ts` keeps a rule's fingerprint.

`test/uploads.e2e.test.ts` runs the real sentry-cli against the dev server with the fixtures in `test/fixtures`
(a tiny dSYM, a minified bundle, a ProGuard mapping).

CPU: making a SymCache takes about 200 ms for a 16 MB dSYM. Workers Free allows 10 ms of CPU a request, so uploads
need Workers Paid; lookups are a few ms.
