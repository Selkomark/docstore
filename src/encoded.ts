import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import type { BlobStore, ByteStore, GetResult, PutCondition, PutResult } from './store.js'

/**
 * How an encoded object starts: a NUL, which no JSON text starts with, then "DS", the version of
 * this layout, and what was done to the content. An object that does not start this way is plain
 * text, as every object was before encoding was turned on, so old and new objects live side by side.
 *
 *   00 44 53   magic
 *   01         layout version
 *   flags      bits 0-1: compression (0 none, 1 zstd, 2 gzip). bit 2: encrypted.
 *   if encrypted:  length of the key id (1 byte), the key id, a 12-byte nonce,
 *                  then the content encrypted with AES-256-GCM, then its 16-byte tag
 *   else:          the content
 *
 * The content is the text as UTF-8, compressed first if it is compressed.
 */
const MAGIC = [0x00, 0x44, 0x53]
const LAYOUT = 1
const HEADER = MAGIC.length + 2
const COMPRESSION = { none: 0, zstd: 1, gzip: 2 } as const
const ENCRYPTED = 0b100
const NONCE = 12
const TAG = 16

type Compression = 'zstd' | 'gzip'

export interface Encoding {
  /**
   * Compress what is stored. `zstd` is smaller and faster (needs Node 24: Node 22 does not notice some damaged zstd data); `gzip` works
   * everywhere. `from`: content shorter than this many bytes is not compressed (default 1024);
   * neither is content that compression does not make smaller.
   */
  compress?: Compression | { with: Compression; from?: number }
  /**
   * Encrypt what is stored (AES-256-GCM), so that whoever can read the storage cannot read the
   * content. Object names, sizes and dates stay visible.
   *
   * `key(id, storageKey)` gives the 32-byte key with that id for that object: the same bytes every
   * time. `current` is the id new writes use; an object says which id it was written with, so keys
   * can be replaced over time while old objects stay readable. Give different owners different
   * keys by deriving them from the object's key (`deriveKey`). A lost key means lost data.
   */
  encrypt?: {
    current: string
    key(id: string, storageKey: string): Uint8Array | Promise<Uint8Array>
  }
  /**
   * With `encrypt` on, what to do with an object that is not encrypted. `read` (default): give its
   * content, as for objects written before encryption was turned on. `refuse`: fail, once nothing
   * unencrypted is left, so that nobody who can write to the storage can slip in content of their own.
   */
  unencrypted?: 'read' | 'refuse'
  /**
   * The largest content, in bytes, an object may decompress to (default 256 MB). A small object
   * can be made to unpack to gigabytes; with this, reading one fails instead of taking the memory.
   */
  maxBytes?: number
}

/** An object that cannot be turned back into its content: damaged, changed by someone, or written with a key or layout not known here. */
export class CannotDecode extends Error {
  constructor(
    readonly key: string,
    why: string,
  ) {
    super(`cannot read ${key}: ${why}`)
  }
}

type Unpack = (bytes: Uint8Array, limit: number) => Promise<Buffer>
// Absent in Node before 22.15. Node 22 has it, but gives part of a cut-short object without an error: Node 24 is required.
const zstd = { compress: zlib.zstdCompress as typeof zlib.zstdCompress | undefined, decompress: zlib.zstdDecompress as typeof zlib.zstdDecompress | undefined }
const packers: Record<Compression, { pack?: (b: Uint8Array) => Promise<Buffer>; unpack?: Unpack }> = {
  zstd: {
    // With zstd's own checksum of the content: without it, a damaged object mostly decompresses to different text, unnoticed.
    pack: zstd.compress && ((b) => promisify(zstd.compress!)(b, { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } })),
    // The frame must be whole first: some Node 24 releases decompress a frame missing the end of its
    // checksum without an error, so an object cut short would read as whole.
    unpack:
      zstd.decompress &&
      ((b, limit) => {
        const end = zstdFrameEnd(b)
        if (end !== b.length) return Promise.reject(new Error(end === null ? 'the zstd frame is damaged or cut short' : 'there are bytes after the zstd frame'))
        return promisify(zstd.decompress!)(b, { maxOutputLength: limit })
      }),
  },
  gzip: { pack: (b) => promisify(zlib.gzip)(b), unpack: (b, limit) => promisify(zlib.gunzip)(b, { maxOutputLength: limit }) },
}
/** A key id as it may be shown: it comes from the stored bytes, so from whoever wrote them. */
const shown = (id: string) => JSON.stringify(id.length > 40 ? `${id.slice(0, 40)}…` : id)
const nameOf = (flag: number) => (Object.keys(COMPRESSION) as (keyof typeof COMPRESSION)[]).find((k) => COMPRESSION[k] === flag)

const isEncoded = (bytes: Uint8Array) => bytes.length >= HEADER && MAGIC.every((b, i) => bytes[i] === b)

/**
 * A 32-byte key made from a master key and a text (HKDF with SHA-256): the same inputs always
 * give the same key, and one derived key says nothing about another or about the master. For
 * giving every owner their own key from one secret: `deriveKey(master, 'teams/t_42')`.
 */
export function deriveKey(master: Uint8Array, info: string): Uint8Array {
  if (master.length < 32) throw new Error('the master key must be at least 32 bytes')
  return new Uint8Array(hkdfSync('sha256', master, new Uint8Array(0), `docstore:${info}`, 32))
}

/** What is authenticated together with the content: the header, the key id and the object's own name. */
const bound = (header: Uint8Array, storageKey: string) => Buffer.concat([header, Buffer.from(storageKey, 'utf8')])

/**
 * A text store on top of a byte store, with the content compressed and/or encrypted on its way in
 * and turned back on its way out. Everything above it (the cache, `Documents`, the app) sees text
 * as before; versions are the inner store's, of the bytes as stored.
 *
 * - Objects that are not encoded are read as plain text, so encoding can be turned on for a store
 *   that already has data; each object is encoded the next time it is written.
 * - Content that ends up neither compressed nor encrypted is stored as plain text, exactly as
 *   without this store.
 * - An encrypted object is tied to its name: moved or copied to another key, it does not decrypt.
 */
export function encodedStore(inner: ByteStore, encoding: Encoding): BlobStore {
  const compress = typeof encoding.compress === 'string' ? { with: encoding.compress } : encoding.compress
  const from = compress?.from ?? 1024
  const encrypt = encoding.encrypt
  const limit = encoding.maxBytes ?? 256 * 1024 * 1024
  if (compress && !packers[compress.with]?.pack) throw new Error(`this Node cannot compress with ${compress.with}`)
  if (encrypt && (!encrypt.current || Buffer.byteLength(encrypt.current) > 255)) throw new Error('the id of the current key must be 1 to 255 bytes')

  const keyFor = async (id: string, storageKey: string) => {
    const key = await encrypt!.key(id, storageKey)
    if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error(`the key ${shown(id)} must be 32 bytes`)
    return key
  }

  async function encode(storageKey: string, text: string): Promise<Uint8Array | null> {
    let content: Uint8Array = Buffer.from(text, 'utf8')
    let flags: number = COMPRESSION.none
    if (compress && content.length >= from) {
      const packed = await packers[compress.with].pack!(content)
      if (packed.length < content.length) {
        content = packed
        flags = COMPRESSION[compress.with]
      }
    }
    // Plain text that could be taken for an encoded object is wrapped, so it never is.
    if (!encrypt && flags === COMPRESSION.none && !isEncoded(content)) return null
    if (!encrypt) return Buffer.concat([Buffer.from([...MAGIC, LAYOUT, flags]), content])
    const id = Buffer.from(encrypt.current, 'utf8')
    const header = Buffer.from([...MAGIC, LAYOUT, flags | ENCRYPTED, id.length, ...id])
    const nonce = randomBytes(NONCE)
    const cipher = createCipheriv('aes-256-gcm', await keyFor(encrypt.current, storageKey), nonce)
    cipher.setAAD(bound(header, storageKey))
    return Buffer.concat([header, nonce, cipher.update(content), cipher.final(), cipher.getAuthTag()])
  }

  async function decode(storageKey: string, bytes: Uint8Array): Promise<string> {
    const fail = (why: string) => new CannotDecode(storageKey, why)
    if (!isEncoded(bytes)) {
      if (encrypt && encoding.unencrypted === 'refuse') throw fail('it is not encrypted')
      return Buffer.from(bytes).toString('utf8')
    }
    if (bytes[3] !== LAYOUT) throw fail(`it was written in layout ${bytes[3]}, which this version does not know`)
    const flags = bytes[4]
    if (flags & ~0b111) throw fail('it has settings this version does not know')
    let content: Uint8Array
    if (flags & ENCRYPTED) {
      if (!encrypt) throw fail('it is encrypted, and no keys are configured')
      const idLength = bytes[HEADER]
      const start = HEADER + 1 + idLength
      if (idLength === undefined || bytes.length < start + NONCE + TAG) throw fail('it is cut short')
      const header = bytes.subarray(0, start)
      const id = Buffer.from(bytes.subarray(HEADER + 1, start)).toString('utf8')
      // Outside the try: a key that cannot be fetched just now is not a damaged object.
      const key = await keyFor(id, storageKey)
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(start, start + NONCE))
        decipher.setAAD(bound(header, storageKey))
        decipher.setAuthTag(bytes.subarray(bytes.length - TAG))
        content = Buffer.concat([decipher.update(bytes.subarray(start + NONCE, bytes.length - TAG)), decipher.final()])
      } catch (err) {
        throw fail(`it does not decrypt with key ${shown(id)} (${(err as Error).message})`)
      }
    } else {
      if (encrypt && encoding.unencrypted === 'refuse') throw fail('it is not encrypted')
      content = bytes.subarray(HEADER)
    }
    const packed = nameOf(flags & 0b11)
    if (!packed) throw fail('it is compressed in a way this version does not know')
    if (packed !== 'none') {
      const unpack = packers[packed].unpack
      if (!unpack) throw fail(`this Node cannot decompress ${packed}`)
      try {
        content = await unpack(content, limit)
        // Only content that compression made smaller is stored compressed, so never nothing. (Node 22
        // gives nothing, without an error, for some damaged zstd objects.)
        if (!content.length) throw new Error('nothing came out')
      } catch (err) {
        throw fail(`it does not decompress (${(err as Error).message})`)
      }
    }
    return Buffer.from(content).toString('utf8')
  }

  return {
    async get(key: string, ifNoneMatch?: string): Promise<GetResult> {
      const found = await inner.getBytes(key, ifNoneMatch)
      return found.status === 'ok' ? { status: 'ok', body: await decode(key, found.body), etag: found.etag } : found
    },
    async put(key: string, body: string, condition?: PutCondition): Promise<PutResult> {
      const bytes = await encode(key, body)
      return bytes ? inner.putBytes(key, bytes, condition) : inner.put(key, body, condition)
    },
    delete: (key) => inner.delete(key),
    list: (prefix) => inner.list(prefix),
    listPages: (prefix) => inner.listPages(prefix),
  }
}

/**
 * Writes every object under a prefix again through a store, so that each is stored the way that
 * store encodes today: compressed after compression is turned on, with the current key after a
 * key is replaced, plain after everything is turned off (what code from before `encodedStore`
 * needs before it can run again). Safe while servers are writing: an object that changed
 * meanwhile is left as its writer stored it. Objects already stored as they would be are left.
 */
export async function storeAgain(store: BlobStore, prefix = ''): Promise<{ written: number; changedMeanwhile: number }> {
  const done = { written: 0, changedMeanwhile: 0 }
  for await (const page of store.listPages(prefix)) {
    for (const { key } of page) {
      const found = await store.get(key)
      if (found.status !== 'ok') continue
      const put = await store.put(key, found.body, { ifMatch: found.etag })
      if (put.ok) done.written++
      else done.changedMeanwhile++
    }
  }
  return done
}

/**
 * Where a single zstd frame that starts at the first byte ends, from its header and block headers
 * (RFC 8878, section 3.1.1), or null if it is not one or is cut short. Reads no content.
 */
export function zstdFrameEnd(b: Uint8Array): number | null {
  if (b.length < 6 || b[0] !== 0x28 || b[1] !== 0xb5 || b[2] !== 0x2f || b[3] !== 0xfd) return null
  const fhd = b[4]
  if (fhd & 0b1000) return null // reserved bit
  const singleSegment = (fhd >> 5) & 1
  const checksum = (fhd >> 2) & 1
  const dictIdSize = [0, 1, 2, 4][fhd & 0b11]
  const contentSizeSize = [singleSegment ? 1 : 0, 2, 4, 8][fhd >> 6]
  let at = 5 + (singleSegment ? 0 : 1) + dictIdSize + contentSizeSize
  for (;;) {
    if (at + 3 > b.length) return null
    const header = b[at] | (b[at + 1] << 8) | (b[at + 2] << 16)
    const type = (header >> 1) & 0b11
    if (type === 3) return null // reserved block type
    at += 3 + (type === 1 ? 1 : header >>> 3)
    if (at > b.length) return null
    if (header & 1) break // the last block
  }
  at += checksum ? 4 : 0
  return at > b.length ? null : at
}
