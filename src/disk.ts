import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rmdir, stat, unlink, lstat } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { collect, type ByteStore, type GetBytesResult, type GetResult, type Listed, type PutCondition, type PutResult } from './store.js'

/**
 * How the name of a file still being written ends. Such a file is never a document: it is not
 * listed, and no key may end this way, so a document can never be mistaken for one.
 */
const TEMP = '.docstore-tmp'
/** Files that operating systems put in folders by themselves: never documents. */
const FOREIGN = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
const PAGE = 1000
/** How many files a listing reads at once: enough to be quick, few enough not to run out of file handles. */
const READS = 16

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code
/** "There is no such document": no file, a file where a folder was expected, a folder where a file was, a name no file can have. */
const absent = (err: unknown) => ['ENOENT', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG'].includes(codeOf(err) ?? '')

/** Like S3: the same content always has the same etag. */
const etagOf = (bytes: Buffer) => `"${createHash('md5').update(bytes).digest('hex')}"`

function refuse(key: string, why: string): never {
  throw new Error(`DiskStore: key ${JSON.stringify(key)} refused: ${why}`)
}

/** A backslash is a path separator on Windows, and a NUL ends a file name early: neither belongs in a key. */
function checkCharacters(key: string) {
  if (/[\\\0]/.test(key)) refuse(key, 'it contains a backslash or a NUL')
}

/** The parts of a path between slashes, refused if any of them could lead out of the root folder. */
function segments(key: string, path: string) {
  const parts = path.split('/')
  for (const part of parts) {
    if (part === '') refuse(key, 'it is absolute or has an empty part (a//b)')
    if (part === '.' || part === '..') refuse(key, 'it has a . or .. part')
  }
  return parts
}

/** Make what was written to a folder (a new or renamed file) last through a power cut. Not possible on every system, so only tried. */
async function syncFolder(folder: string) {
  try {
    const handle = await open(folder, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch {
    // Windows cannot open a folder, and the folder may just have been removed (see `delete`).
  }
}

/**
 * Documents as files in a folder: the key `users/ana/profile.json` is the file
 * `<root>/users/ana/profile.json`, holding exactly the body, as UTF-8. For a project with ONE
 * server process and no bucket.
 *
 * One process only. A conditional write is "read the file, compare its version, replace it", and a
 * file system has no way to do those three as one step. Inside one process they are made one step
 * by letting only one write or delete of a key run at a time (`inTurn`). A second process writing
 * the same folder has its own queue and knows nothing of this one's: both could read version 1 and
 * both replace it, and one change would be lost without either being told. So never point two
 * servers (or a server and a script) at one folder; use a bucket for that.
 *
 * What does hold, whatever happens:
 * - A document is never half written. The body goes to a temporary file in the same folder, is
 *   flushed to the disk, and is then renamed over the document, which the file system does as one
 *   step: a reader, or a crash, finds the old document or the new one. A crash can leave the
 *   temporary file behind; it is ignored from then on (never listed, never in the way of a write).
 * - No key reaches outside the root folder: keys that are absolute or have `..` in them are refused.
 *
 * Limits that a bucket does not have:
 * - A key cannot be both a document and a folder: with `a` stored, writing `a/b` throws (and the other way round).
 * - Where the file system ignores case (macOS, Windows), `A.json` and `a.json` are one file, but
 *   they are two keys here, so writes to the two are not kept apart. Do not use keys that differ only in case.
 * - The etag is a hash of the content and is not kept anywhere, so a conditional read and a listing
 *   read each file in full. Fine for the small JSON documents this is for.
 * - Links inside the folder are not followed by a listing, but a read or write through a folder
 *   that is a link goes where the link points. Do not put links in the folder.
 */
export class DiskStore implements ByteStore {
  private root: string
  /** The root with a separator after it: what the path of every document starts with. */
  private within: string
  /** Per key, the last write or delete waiting or running. An entry is removed when nothing waits behind it. */
  private queues = new Map<string, Promise<void>>()

  constructor(root: string) {
    if (!root) throw new Error('DiskStore: give the folder to keep the documents in')
    this.root = resolve(root)
    this.within = this.root.endsWith(sep) ? this.root : this.root + sep
  }

  private path(key: string) {
    if (key === '') refuse(key, 'it is empty')
    if (key.endsWith('/')) refuse(key, 'it ends with a slash, which names a folder')
    if (key.endsWith(TEMP)) refuse(key, `names ending in ${TEMP} are files still being written`)
    checkCharacters(key)
    const file = join(this.root, ...segments(key, key))
    // Nothing above lets a key out of the root; this is the check that it is so.
    if (!file.startsWith(this.within)) refuse(key, 'it leads outside the folder')
    return file
  }

  /** Run `work` after every earlier write or delete of this key has finished, so that "compare, then replace" is one step. */
  private async inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.queues.get(key)
    let done!: () => void
    const mine = new Promise<void>((r) => (done = r))
    this.queues.set(key, mine)
    await before
    try {
      return await work()
    } finally {
      // Nobody queued behind this one: forget the key, or the map would grow with every key ever written.
      if (this.queues.get(key) === mine) this.queues.delete(key)
      done()
    }
  }

  private async read(file: string) {
    try {
      const bytes = await readFile(file)
      return { bytes, etag: etagOf(bytes) }
    } catch (err) {
      if (absent(err)) return null
      throw err
    }
  }

  /** Reads do not wait their turn: a rename replaces the file in one step, so a read sees a whole document, old or new. */
  async getBytes(key: string, ifNoneMatch?: string): Promise<GetBytesResult> {
    const found = await this.read(this.path(key))
    if (!found) return { status: 'missing' }
    if (ifNoneMatch && ifNoneMatch === found.etag) return { status: 'not-modified' }
    return { status: 'ok', body: found.bytes, etag: found.etag }
  }

  async get(key: string, ifNoneMatch?: string): Promise<GetResult> {
    const found = await this.getBytes(key, ifNoneMatch)
    return found.status === 'ok' ? { ...found, body: Buffer.from(found.body).toString('utf8') } : found
  }

  put(key: string, body: string, condition: PutCondition = {}): Promise<PutResult> {
    return this.putBytes(key, Buffer.from(body, 'utf8'), condition)
  }

  async putBytes(key: string, body: Uint8Array, condition: PutCondition = {}): Promise<PutResult> {
    const file = this.path(key)
    const bytes = Buffer.from(body)
    return this.inTurn(key, async () => {
      if (condition.ifNoneMatch === '*' || condition.ifMatch) {
        const current = await this.read(file)
        if (condition.ifNoneMatch === '*' && current) return { ok: false, reason: 'conflict' }
        if (condition.ifMatch && current?.etag !== condition.ifMatch) return { ok: false, reason: 'conflict' }
      }
      await this.write(file, bytes)
      return { ok: true, etag: etagOf(bytes) }
    })
  }

  private async write(file: string, bytes: Buffer) {
    const folder = dirname(file)
    for (let attempt = 0; ; attempt++) {
      let made: string | undefined
      let handle
      const temp = join(folder, `.${randomBytes(9).toString('hex')}${TEMP}`)
      try {
        made = await mkdir(folder, { recursive: true })
        handle = await open(temp, 'wx')
      } catch (err) {
        // A delete of the last other document in this folder removed the folder just after it was
        // made here (see `delete`). Make it again; once the temporary file is in it, it stays.
        // macOS says EINVAL, not ENOENT, for a file made in a folder that is just being removed.
        if ((codeOf(err) === 'ENOENT' || codeOf(err) === 'EINVAL') && attempt < 20) continue
        throw err
      }
      try {
        try {
          await handle.writeFile(bytes)
          // On the disk before it gets the document's name: after a power cut the name must not lead to an empty file.
          await handle.sync()
        } finally {
          await handle.close()
        }
        await rename(temp, file)
      } catch (err) {
        await unlink(temp).catch(() => {})
        throw err
      }
      // The new name, and any folders made for it, are entries in their parent folders: flush those too.
      await syncFolder(folder)
      if (made)
        for (let above = folder; above !== dirname(made) && dirname(above) !== above; ) {
          above = dirname(above)
          await syncFolder(above)
        }
      return
    }
  }

  /**
   * Removes the file, then every folder this left empty (never the root), so folders of deleted
   * documents do not pile up. A write to another key may be making a file in such a folder at the
   * same moment: if its file is there first, removing the folder fails and is left at that; if the
   * folder goes first, the write makes it again (see `write`).
   */
  async delete(key: string) {
    const file = this.path(key)
    await this.inTurn(key, async () => {
      try {
        await unlink(file)
      } catch (err) {
        if (absent(err)) return
        // A folder of that name (the error for it differs per system): there is no such document.
        if ((await stat(file).catch(() => null))?.isDirectory()) return
        throw err
      }
      let folder = dirname(file)
      for (; folder !== this.root && folder.startsWith(this.within); folder = dirname(folder)) {
        try {
          await rmdir(folder)
        } catch {
          break // Not empty (or already gone): it, and so everything above it, stays.
        }
      }
      await syncFolder(folder)
    })
  }

  list(prefix: string) {
    return collect(this.listPages(prefix))
  }

  /**
   * In order of key. The keys are all found first (names only), then each page's files are read for
   * their etags, so what is held at once is the names plus one page. A document deleted meanwhile is left out.
   */
  async *listPages(prefix: string) {
    const keys = await this.keys(prefix)
    for (let i = 0; i < keys.length; i += PAGE) {
      const page: Listed[] = []
      const wanted = keys.slice(i, i + PAGE)
      for (let j = 0; j < wanted.length; j += READS) {
        const some = await Promise.all(wanted.slice(j, j + READS).map((key) => this.listed(key)))
        for (const one of some) if (one) page.push(one)
      }
      if (page.length) yield page
    }
  }

  private async listed(key: string): Promise<Listed | null> {
    const file = join(this.root, ...key.split('/'))
    try {
      const [about, bytes] = await Promise.all([stat(file), readFile(file)])
      return { key, etag: etagOf(bytes), modified: Math.floor(about.mtimeMs) }
    } catch (err) {
      if (absent(err)) return null
      throw err
    }
  }

  /**
   * Every key starting with `prefix`, sorted. The prefix is text, not a folder: `users/an` finds
   * `users/ana/x.json`. Only the folder the prefix names (`users/`) is walked, not the whole root.
   */
  private async keys(prefix: string) {
    const cut = prefix.lastIndexOf('/') + 1
    const under = prefix.slice(0, cut)
    // The folder part must be as safe as a key; the rest only has to match the start of a name.
    checkCharacters(prefix)
    const parts = under ? segments(prefix, under.slice(0, -1)) : []
    const keys: string[] = []
    const walk = async (folder: string, under: string, start: string) => {
      let entries
      try {
        entries = await readdir(folder, { withFileTypes: true })
      } catch (err) {
        if (absent(err)) return
        throw err
      }
      for (const entry of entries) {
        if (!entry.name.startsWith(start)) continue
        if (entry.isDirectory()) await walk(join(folder, entry.name), `${under}${entry.name}/`, '')
        // Not what a file manager leaves behind (.DS_Store and the like), nor this store's own temporary files.
        else if (entry.isFile() && !entry.name.endsWith(TEMP) && !FOREIGN.has(entry.name)) keys.push(under + entry.name)
      }
    }
    // A link is never followed: not below (a link is neither a folder nor a file to `readdir`), and not here.
    let at = this.root
    for (const part of parts) {
      at = join(at, part)
      const found = await lstat(at).catch((err) => (absent(err) ? null : Promise.reject(err)))
      if (!found?.isDirectory()) return []
    }
    await walk(at, under, prefix.slice(cut))
    return keys.sort()
  }
}
