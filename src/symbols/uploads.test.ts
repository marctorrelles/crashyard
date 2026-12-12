import { createHash } from 'node:crypto'
import { strToU8, zipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { memoryR2, sqliteD1 } from '../../test/fakes'
import type { Symbolic } from './symcache'
import {
  ask,
  type Build,
  BUILD_RETRIES,
  chunkKey,
  chunksSize,
  MAX_PROGUARD_CACHE,
  MAX_SOURCEMAP_CACHE,
  MAX_SOURCEMAP_PAIR,
  SOURCEMAP_WORKER,
  storeBigDebugFile,
  storeBundle,
} from './uploads'

// The Workers runtime's FixedLengthStream, as a plain pass-through
class FixedLengthStream extends TransformStream {
  constructor(_length: number) {
    super()
  }
}

const sha1 = (bytes: Uint8Array) => createHash('sha1').update(bytes).digest('hex')

async function setup(file: Uint8Array) {
  const env = { DB: sqliteD1(), FILES: memoryR2() }
  env.DB.sqlite.exec(
    "INSERT INTO projects (id, slug, name, public_key, created_at) VALUES (1, 'caliu', 'Caliu', 'k', 0)",
  )
  // Three chunks, the last shorter, as sentry-cli cuts them
  const cut = [file.subarray(0, 4), file.subarray(4, 8), file.subarray(8)]
  const chunks = await Promise.all(
    cut.map(async (c) => {
      await env.FILES.put(chunkKey(sha1(c)), c)
      return sha1(c)
    }),
  )
  return { env, chunks, checksum: sha1(file) }
}

const OBJECTS = [
  {
    debugId: 'ABCDEF01-0000-0000-0000-000000000001',
    codeId: 'c1',
    arch: 'arm64',
    fileFormat: 'macho',
    hasDebugInfo: true,
    hasSymbols: true,
  },
  {
    debugId: 'ABCDEF01-0000-0000-0000-000000000002',
    codeId: 'c2',
    arch: 'x86_64',
    fileFormat: 'macho',
    hasDebugInfo: false,
    hasSymbols: false,
  },
]

// The container, faked: it reads what it's sent, as the real one does, and answers by path
function builder(file: Uint8Array) {
  const asked: string[] = []
  const build: Build = async (path, body, size) => {
    asked.push(path)
    const got = new Uint8Array(await new Response(body).arrayBuffer())
    expect(got).toEqual(file)
    expect(size).toBe(file.length)
    if (path === '/objects') return Response.json(OBJECTS)
    if (path === '/proguardcache') {
      const cache = new TextEncoder().encode('proguardcache')
      return new Response(cache, { headers: { 'x-length': String(cache.length) } })
    }
    const cache = new TextEncoder().encode(`symcache of ${new URL(path, 'http://x').searchParams.get('id')}`)
    return new Response(cache, { headers: { 'x-length': String(cache.length) } })
  }
  return { build, asked }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('debug files too big for the worker', () => {
  it('joins the chunks in R2 and stores what the builder made, without holding the file', async () => {
    vi.stubGlobal('FixedLengthStream', FixedLengthStream)
    const file = new TextEncoder().encode('a dSYM, in three chunks')
    const { env, chunks, checksum } = await setup(file)
    expect(await chunksSize(env.FILES, chunks)).toBe(file.length)
    const { build, asked } = builder(file)
    const rows = await storeBigDebugFile(env, build, 1, checksum, 'Caliu', undefined, chunks, file.length, 5)

    expect(asked).toEqual(['/objects', '/symcache?id=ABCDEF01-0000-0000-0000-000000000001'])
    expect(rows).toMatchObject([
      { debug_id: 'abcdef01-0000-0000-0000-000000000001', arch: 'arm64', kind: 'macho', size: file.length },
    ])
    expect(env.FILES.objects.get(`debug-files/1/${checksum}`)!.body).toEqual(file)
    const cache = env.FILES.objects.get(`symcaches/1/abcdef01-0000-0000-0000-000000000001/${checksum}`)!.body
    expect(new TextDecoder().decode(cache)).toBe('symcache of ABCDEF01-0000-0000-0000-000000000001')
  })

  it('refuses chunks that don’t add up, keeping nothing', async () => {
    const file = new TextEncoder().encode('a dSYM, in three chunks')
    const { env, chunks } = await setup(file)
    const wrong = '0'.repeat(40)
    await expect(
      storeBigDebugFile(env, builder(file).build, 1, wrong, 'x', undefined, chunks, file.length, 5),
    ).rejects.toThrow('don’t add up')
    expect(env.FILES.objects.has(`debug-files/1/${wrong}`)).toBe(false)
  })

  it('stores a big ProGuard mapping with the ProguardCache the builder made', async () => {
    vi.stubGlobal('FixedLengthStream', FixedLengthStream)
    const file = new TextEncoder().encode('com.example.Player -> a.a:\n    void play() -> a\n')
    const { env, chunks, checksum } = await setup(file)
    const uuid = '4ca1e3ac-b295-3795-bab3-bc52869ebc57'
    const { build, asked } = builder(file)
    const rows = await storeBigDebugFile(
      env,
      build,
      1,
      checksum,
      `/proguard/${uuid}.txt`,
      undefined,
      chunks,
      file.length,
      5,
    )

    expect(asked).toEqual(['/proguardcache'])
    expect(rows).toMatchObject([
      { debug_id: uuid, kind: 'proguard', symcache_key: `symcaches/1/${uuid}/${checksum}`, size: file.length },
    ])
    const cache = env.FILES.objects.get(`symcaches/1/${uuid}/${checksum}`)!.body
    expect(new TextDecoder().decode(cache)).toBe('proguardcache')
  })

  it('refuses a mapping whose ProguardCache a lookup couldn’t hold, and deletes it', async () => {
    const file = new TextEncoder().encode('com.example.Player -> a.a:\n    void play() -> a\n')
    const { env, chunks, checksum } = await setup(file)
    const build: Build = async () => new Response('x', { headers: { 'x-length': String(MAX_PROGUARD_CACHE + 1) } })
    await expect(
      storeBigDebugFile(env, build, 1, checksum, 'mapping.txt', 'aa-bb', chunks, file.length, 5),
    ).rejects.toThrow('too big to read crash reports with')
    expect(env.FILES.objects.has(`debug-files/1/${checksum}`)).toBe(false)
  })

  it('says what the builder refused', async () => {
    const file = new TextEncoder().encode('not a debug file at all')
    const { env, chunks, checksum } = await setup(file)
    const build: Build = async () => Response.json({ error: 'unknown file format' }, { status: 422 })
    await expect(storeBigDebugFile(env, build, 1, checksum, 'x', undefined, chunks, file.length, 5)).rejects.toThrow(
      'unknown file format',
    )
  })
})

describe('artifact bundles', () => {
  // A bundle as sentry-cli zips it: a small file with its map, and one past what the worker converts itself
  const small = { min: strToU8('small();'), map: strToU8('{"version":3,"mappings":""}') }
  const bigMin = strToU8('x'.repeat(SOURCEMAP_WORKER))
  const bigMap = strToU8('{"version":3,"mappings":"AAAA"}')
  const bundle = (withBig = true) =>
    zipSync({
      'manifest.json': strToU8(
        JSON.stringify({
          files: {
            'files/_/_/small.js': { url: '~/small.js', type: 'minified_source', headers: { 'debug-id': 'AA-1' } },
            'files/_/_/small.js.map': { url: '~/small.js.map', type: 'source_map', headers: { 'debug-id': 'AA-1' } },
            ...(withBig && {
              'files/_/_/index.js': { url: '~/index.js', type: 'minified_source', headers: { 'debug-id': 'BB-2' } },
              'files/_/_/index.js.map': { url: '~/index.js.map', type: 'source_map', headers: { 'debug-id': 'BB-2' } },
            }),
          },
        }),
      ),
      'files/_/_/small.js': small.min,
      'files/_/_/small.js.map': small.map,
      ...(withBig && { 'files/_/_/index.js': bigMin, 'files/_/_/index.js.map': bigMap }),
    })
  // The Wasm module, faked: it names what it was given
  const worker = () => {
    const made: string[] = []
    const symbolic = async () =>
      ({
        sourcemapcache: (min: Uint8Array) => {
          made.push(new TextDecoder().decode(min))
          return strToU8('worker cache')
        },
      }) as unknown as Symbolic
    return { symbolic, made }
  }
  const setupBundle = () => {
    const env = { DB: sqliteD1(), FILES: memoryR2() }
    env.DB.sqlite.exec(
      "INSERT INTO projects (id, slug, name, public_key, created_at) VALUES (1, 'caliu', 'Caliu', 'k', 0)",
    )
    return env
  }
  const rows = (env: ReturnType<typeof setupBundle>) =>
    env.DB.sqlite
      .prepare('SELECT debug_id, url, cache_key, cache_offset, cache_length FROM artifact_files ORDER BY url')
      .all()

  it('sends a big pair to the builder in one body and packs its cache with the rest', async () => {
    vi.stubGlobal('FixedLengthStream', FixedLengthStream)
    const env = setupBundle()
    const { symbolic, made } = worker()
    const asked: string[] = []
    const build: Build = async (path, body, size) => {
      asked.push(path)
      const got = new Uint8Array(await new Response(body).arrayBuffer())
      expect(size).toBe(bigMin.length + bigMap.length)
      expect(got.subarray(0, bigMin.length)).toEqual(bigMin)
      expect(got.subarray(bigMin.length)).toEqual(bigMap)
      const cache = strToU8('builder cache')
      return new Response(cache, { headers: { 'x-length': String(cache.length) } })
    }
    const file = bundle()
    const ids = await storeBundle(env, symbolic, build, [1], 'abc', '1.0', undefined, file, 5)

    expect(asked).toEqual([`/sourcemapcache?minified=${bigMin.length}`])
    expect(made).toEqual(['small();'])
    expect(ids).toEqual(['aa-1', 'bb-2'])
    const packed = env.FILES.objects.get('smcaches/abc')!.body
    expect(new TextDecoder().decode(packed)).toBe('worker cachebuilder cache')
    expect(rows(env)).toEqual([
      { debug_id: 'bb-2', url: '~/index.js', cache_key: 'smcaches/abc', cache_offset: 12, cache_length: 13 },
      { debug_id: 'aa-1', url: '~/small.js', cache_key: 'smcaches/abc', cache_offset: 0, cache_length: 12 },
    ])
    expect(env.FILES.objects.get('bundles/abc')!.body).toEqual(file)
  })

  it('makes small pairs in the worker, without the builder', async () => {
    vi.stubGlobal('FixedLengthStream', FixedLengthStream)
    const env = setupBundle()
    const { symbolic, made } = worker()
    const build: Build = async () => {
      throw new Error('not for a small pair')
    }
    expect(await storeBundle(env, symbolic, build, [1], 'abc', undefined, undefined, bundle(false), 5)).toEqual([
      'aa-1',
    ])
    expect(made).toEqual(['small();'])
    expect(new TextDecoder().decode(env.FILES.objects.get('smcaches/abc')!.body)).toBe('worker cache')
  })

  it('refuses a big pair without the builder, saying what it needs, and keeps nothing', async () => {
    const env = setupBundle()
    const { symbolic, made } = worker()
    await expect(storeBundle(env, symbolic, undefined, [1], 'abc', undefined, undefined, bundle(), 5)).rejects.toThrow(
      '~/index.js and its source map are 4.1 MB together. crashyard processes up to 4 MB of them itself, and bigger ones need the SymCache builder. See docs/deploying.md.',
    )
    expect(made).toEqual([])
    expect(env.FILES.objects.size).toBe(0)
    expect(rows(env)).toEqual([])
  })

  it('refuses a pair too big to look up from the zip’s directory, before unzipping or asking the builder', async () => {
    const env = setupBundle()
    let asked = 0
    const build: Build = async () => {
      asked++
      return new Response('x')
    }
    const huge = zipSync(
      {
        'manifest.json': strToU8(
          JSON.stringify({
            files: {
              'index.js': { url: '~/index.js', type: 'minified_source', headers: { 'debug-id': 'CC-3' } },
              'index.js.map': { url: '~/index.js.map', type: 'source_map', headers: { 'debug-id': 'CC-3' } },
            },
          }),
        ),
        'index.js': new Uint8Array(MAX_SOURCEMAP_PAIR),
        'index.js.map': strToU8('{}'),
      },
      { level: 0 },
    )
    await expect(storeBundle(env, worker().symbolic, build, [1], 'abc', undefined, undefined, huge, 5)).rejects.toThrow(
      '~/index.js is too big to read crash reports with. With its source map it is 30.1 MB and crashyard can hold 30 MB.',
    )
    expect(asked).toBe(0)
    expect(env.FILES.objects.size).toBe(0)
  })

  it('refuses a cache too big for a lookup to hold', async () => {
    vi.stubGlobal('FixedLengthStream', FixedLengthStream)
    const env = setupBundle()
    const build: Build = async () => new Response('x', { headers: { 'x-length': String(MAX_SOURCEMAP_CACHE + 1) } })
    await expect(
      storeBundle(env, worker().symbolic, build, [1], 'abc', undefined, undefined, bundle(), 5),
    ).rejects.toThrow('~/index.js is too big to read crash reports with')
    expect(env.FILES.objects.size).toBe(0)
  })
})

describe('asking the builder', () => {
  const NO_INSTANCE = 'there is no container instance that can be provided to this Durable Object, try again later'
  const body = () => new Blob(['a dSYM']).stream()
  // As many tries as in a deployment, without the waits
  const waits = BUILD_RETRIES.map(() => 0)

  it('tries again while Cloudflare has no container instance, with the file sent whole each time', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const got: string[] = []
    let tries = 0
    const build: Build = async (_path, stream) => {
      got.push(await new Response(stream).text())
      if (++tries === 1) throw new Error(NO_INSTANCE)
      if (tries === 2) return Response.json({ error: 'busy' }, { status: 503 })
      return Response.json([])
    }
    const answer = await ask(build, '/objects', body, 6, waits)
    expect(await answer.json()).toEqual([])
    expect(got).toEqual(['a dSYM', 'a dSYM', 'a dSYM'])
  })

  it('gives up once its tries are spent, with what went wrong', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let tries = 0
    const build: Build = async () => {
      tries++
      throw new Error(NO_INSTANCE)
    }
    await expect(ask(build, '/objects', body, 6, waits)).rejects.toThrow(NO_INSTANCE)
    expect(tries).toBe(BUILD_RETRIES.length + 1)
  })

  it('doesn’t try again when the builder refused the file', async () => {
    let tries = 0
    const build: Build = async () => {
      tries++
      return Response.json({ error: 'unknown file format' }, { status: 422 })
    }
    await expect(ask(build, '/objects', body, 6, waits)).rejects.toThrow('unknown file format')
    expect(tries).toBe(1)
  })
})
