import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { memoryR2, sqliteD1 } from '../../test/fakes'
import { normalizeEvent } from '../ingest/event'
import { type Loaded, type Symbolic, symbolic } from './symcache'
import { debugFilesFor, symbolicate } from './symbolicate'

describe('the file a debug id symbolicates with', () => {
  it('is one with debug info over a newer, larger symbol table, then the larger among files of unknown kind', async () => {
    const db = sqliteD1()
    db.sqlite.exec(`
      INSERT INTO projects (id, slug, name, public_key, created_at) VALUES (1, 'a', 'a', 'ka', 0);
      INSERT INTO debug_files (project_id, checksum, name, debug_id, kind, file_key, size, debug_info, created_at) VALUES
        (1, 'dsym', 'App', 'a', 'macho', 'dsym', 120, 1, 1),
        (1, 'exe', 'App', 'a', 'macho', 'exe', 200, 0, 2),
        (1, 'old-exe', 'App', 'b', 'macho', 'old-exe', 70, NULL, 1),
        (1, 'old-dsym', 'App', 'b', 'macho', 'old-dsym', 120, NULL, 1),
        -- A target whose code didn't change: its executable sent again by a later build, its dSYM not
        (1, 'watch-dsym', 'Watch', 'c', 'macho', 'watch-dsym', 120, NULL, 1),
        (1, 'watch-exe', 'Watch', 'c', 'macho', 'watch-exe', 70, NULL, 1),
        (1, 'watch-exe-2', 'Watch', 'c', 'macho', 'watch-exe-2', 70, NULL, 2);
    `)
    const files = await debugFilesFor(db, 1, ['a', 'b', 'c'])
    expect(files.get('a')?.file_key).toBe('dsym')
    expect(files.get('b')?.file_key).toBe('old-dsym')
    expect(files.get('c')?.file_key).toBe('watch-dsym')
  })
})

// A JavaScript event with a frame at each [url, line, column], 1-based as SDKs send them
const jsEvent = (frames: [string, number, number][], images: { code_file: string; debug_id: string }[] = []) =>
  normalizeEvent(
    {
      platform: 'javascript',
      exception: {
        values: [
          {
            type: 'TypeError',
            value: 'x',
            stacktrace: {
              frames: frames.map(([url, lineno, colno]) => ({ filename: url, abs_path: url, lineno, colno })),
            },
          },
        ],
      },
      debug_meta: { images: images.map((i) => ({ type: 'sourcemap', ...i })) },
    },
    Date.now(),
  )

const bundleRows = (env: { DB: ReturnType<typeof sqliteD1> }, project: number, files: [string, number, number][]) =>
  env.DB.sqlite.exec(`
    INSERT INTO projects (id, slug, name, public_key, created_at) VALUES (${project}, 'p${project}', 'p', 'k${project}', 0);
    INSERT INTO artifact_bundles (id, project_id, checksum, file_key, size, created_at)
      VALUES (${project}, ${project}, 'sum', 'bundles/sum', 1, 0);
    INSERT INTO artifact_files (bundle_id, project_id, debug_id, type, path, url, cache_key, cache_offset, cache_length)
      VALUES ${files
        .map(
          ([url, offset, length]) =>
            `(${project}, ${project}, 'id${url}', 'minified_source', '${url}', '${url}', 'smcaches/${project}', ${offset}, ${length})`,
        )
        .join(', ')};
  `)

describe('JavaScript frames', () => {
  it('map through the SourceMapCache loaded in place from its range, every frame of a file in one lookup', async () => {
    const module = await WebAssembly.compile(readFileSync('src/symbols/symcache.wasm'))
    const minified = readFileSync('test/fixtures/web/app.min.js')
    const cache = (await symbolic(module)).sourcemapcache(minified, readFileSync('test/fixtures/web/app.min.js.map'))
    const env = { DB: sqliteD1(), FILES: memoryR2() }
    // Packed behind another file's cache, as a bundle's are
    await env.FILES.put('smcaches/2', new Uint8Array([...new Uint8Array(7), ...cache]))
    bundleRows(env, 2, [['~/assets/app.min.js', 7, cache.length]])
    const s = await symbolic(module)
    const lookups = vi.spyOn(s, 'sourcemapLookup')
    const url = 'https://notes.example.com/assets/app.min.js'
    const text = minified.toString()
    const event = await jsEvent([
      [url, 1, text.indexOf('return o(n)') + 1],
      [url, 1, text.indexOf('t.content.blocks') + 1],
    ])
    await symbolicate(env, async () => s, 2, event)

    expect(lookups).toHaveBeenCalledTimes(1)
    expect(event.exceptions[0].frames).toMatchObject([
      { filename: 'app.ts', lineno: 9, function: 'render', symbolicated: true },
      { filename: 'app.ts', lineno: 4, function: 'firstBlock', symbolicated: true },
    ])
    expect(event.exceptions[0].frames[1].context?.line).toContain('note.content!.blocks[0]')
  })

  it('keep their caches within the shared budget, the first loaded freed first', async () => {
    const MB = 1024 * 1024
    const env = { DB: sqliteD1(), FILES: memoryR2() }
    await env.FILES.put('smcaches/3', new Uint8Array(75 * MB))
    bundleRows(env, 3, [
      ['~/a.js', 0, 25 * MB],
      ['~/b.js', 25 * MB, 25 * MB],
      ['~/c.js', 50 * MB, 25 * MB],
    ])
    // The Wasm module, faked: what it loads and frees, never the bytes
    const loaded: number[] = []
    const freed: number[] = []
    const s = {
      load: async (size: number, stream: ReadableStream) => {
        await stream.cancel()
        loaded.push(size)
        return { ptr: loaded.length, len: size }
      },
      free: (cache: Loaded) => void freed.push(cache.ptr),
      sourcemapLookup: (_cache: Loaded, positions: unknown[]) => positions.map(() => null),
    } as unknown as Symbolic
    for (const file of ['a', 'b', 'a', 'c', 'a'])
      await symbolicate(
        env,
        async () => s,
        3,
        await jsEvent(
          [[`https://x.test/${file}.js`, 1, 1]],
          [{ code_file: `https://x.test/${file}.js`, debug_id: `id~/${file}.js` }],
        ),
      )

    // a and b fit in 64 MB and a is read once; c needs room, and a went in first
    expect(loaded).toEqual([25 * MB, 25 * MB, 25 * MB, 25 * MB])
    expect(freed).toEqual([1, 2])
  })
})
