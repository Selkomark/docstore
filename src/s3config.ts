import type { S3ClientConfig } from '@aws-sdk/client-s3'

export interface S3Settings {
  bucket: string
  prefix: string
  client: S3ClientConfig
  /** Human-readable summary for the startup log (no secrets). */
  describe: string
}

type Env = Record<string, string | undefined>

const yes = (v: string | undefined) => v === '1' || v?.toLowerCase() === 'true'
const no = (v: string | undefined) => v === '0' || v?.toLowerCase() === 'false'

/**
 * S3 settings from the environment, for any S3-compatible provider: AWS, Sevalla and
 * Cloudflare R2, MinIO, Backblaze B2, Wasabi, DigitalOcean Spaces, Hetzner, Scaleway…
 *
 *   S3_BUCKET            bucket name (required)
 *   S3_ENDPOINT          provider endpoint; leave unset for AWS
 *   S3_REGION            region; defaults to AWS_REGION, then "auto" with an endpoint
 *                        (R2/Sevalla) or "eu-north-1" on AWS
 *   S3_ACCESS_KEY_ID     keys; fall back to the AWS_* variables and the usual AWS
 *   S3_SECRET_ACCESS_KEY  credential chain (roles, profiles)
 *   S3_FORCE_PATH_STYLE  "bucket in the path" URLs; on by default with an endpoint
 *   S3_CHECKSUMS         "when_required" (default with an endpoint) or "when_supported"
 *   S3_PREFIX            optional key prefix, e.g. "staging/"
 */
export function s3FromEnv(env: Env): S3Settings | null {
  const bucket = env.S3_BUCKET?.trim()
  if (!bucket) return null
  const endpoint = env.S3_ENDPOINT?.trim() || undefined
  const region = env.S3_REGION || env.AWS_REGION || (endpoint ? 'auto' : 'eu-north-1')
  const accessKeyId = env.S3_ACCESS_KEY_ID
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY
  if (!!accessKeyId !== !!secretAccessKey) throw new Error('Set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither')

  // Newer AWS SDKs add CRC checksums to every upload; not every provider accepts them.
  const checksums = env.S3_CHECKSUMS ?? (endpoint ? 'when_required' : 'when_supported')
  if (checksums !== 'when_required' && checksums !== 'when_supported')
    throw new Error('S3_CHECKSUMS must be "when_required" or "when_supported"')

  const forcePathStyle = endpoint ? !no(env.S3_FORCE_PATH_STYLE) : yes(env.S3_FORCE_PATH_STYLE)

  return {
    bucket,
    prefix: env.S3_PREFIX ?? '',
    client: {
      region,
      ...(endpoint ? { endpoint } : {}),
      forcePathStyle,
      requestChecksumCalculation: checksums === 'when_required' ? 'WHEN_REQUIRED' : 'WHEN_SUPPORTED',
      responseChecksumValidation: checksums === 'when_required' ? 'WHEN_REQUIRED' : 'WHEN_SUPPORTED',
      ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
    },
    describe: `bucket "${bucket}" at ${endpoint ? new URL(endpoint).host : 'AWS'} (region ${region})`,
  }
}
