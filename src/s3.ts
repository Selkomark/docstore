import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3'
import { collect, type ByteStore, type GetBytesResult, type GetResult, type PutCondition, type PutResult } from './store.js'

type S3Error = { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } }
const status = (err: unknown) => (err as S3Error).$metadata?.httpStatusCode
const code = (err: unknown) => (err as S3Error).name ?? (err as S3Error).Code

/** Providers report the same situations with different status codes and names. */
export function classifyS3Error(err: unknown): 'not-modified' | 'missing' | 'conflict' | null {
  const s = status(err)
  const c = code(err)
  if (s === 304 || c === 'NotModified') return 'not-modified'
  if (s === 404 || c === 'NoSuchKey' || c === 'NotFound') return 'missing'
  // 412: the version changed. 409: another conditional write to the same key won the race.
  if (s === 412 || s === 409 || c === 'PreconditionFailed' || c === 'ConditionalRequestConflict') return 'conflict'
  return null
}

export class S3Store implements ByteStore {
  private s3: S3Client
  constructor(
    private bucket: string,
    config: S3ClientConfig = {},
    private prefix = '',
  ) {
    this.s3 = new S3Client(config)
  }

  async getBytes(key: string, ifNoneMatch?: string): Promise<GetBytesResult> {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.prefix + key, IfNoneMatch: ifNoneMatch }))
      return { status: 'ok', body: await res.Body!.transformToByteArray(), etag: res.ETag! }
    } catch (err) {
      const kind = classifyS3Error(err)
      if (kind === 'not-modified') return { status: 'not-modified' }
      if (kind === 'missing') return { status: 'missing' }
      throw err
    }
  }

  async get(key: string, ifNoneMatch?: string): Promise<GetResult> {
    const found = await this.getBytes(key, ifNoneMatch)
    return found.status === 'ok' ? { ...found, body: Buffer.from(found.body).toString('utf8') } : found
  }

  put(key: string, body: string, condition: PutCondition = {}): Promise<PutResult> {
    return this.send(key, body, 'application/json', condition)
  }

  putBytes(key: string, body: Uint8Array, condition: PutCondition = {}): Promise<PutResult> {
    return this.send(key, body, 'application/octet-stream', condition)
  }

  private async send(key: string, body: string | Uint8Array, type: string, condition: PutCondition): Promise<PutResult> {
    try {
      const res = await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.prefix + key,
          Body: body,
          ContentType: type,
          IfMatch: condition.ifMatch,
          IfNoneMatch: condition.ifNoneMatch,
        }),
      )
      return { ok: true, etag: res.ETag! }
    } catch (err) {
      const kind = classifyS3Error(err)
      // AWS answers 404 to If-Match on an object deleted since it was read: the version changed too.
      if (kind === 'conflict' || (kind === 'missing' && condition.ifMatch)) return { ok: false, reason: 'conflict' }
      throw err
    }
  }

  async delete(key: string) {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.prefix + key }))
  }

  list(prefix: string) {
    return collect(this.listPages(prefix))
  }

  async *listPages(prefix: string) {
    let token: string | undefined
    do {
      const res = await this.s3.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: this.prefix + prefix, ContinuationToken: token }),
      )
      // No date means "unknown": treat it as new, so nothing is removed for being old.
      yield (res.Contents ?? []).map((o) => ({ key: o.Key!.slice(this.prefix.length), etag: o.ETag!, modified: o.LastModified?.getTime() ?? Date.now() }))
      token = res.IsTruncated ? res.NextContinuationToken : undefined
    } while (token)
  }
}
