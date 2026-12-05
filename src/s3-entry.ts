/** The adapter for S3 and S3-compatible storage (AWS, Cloudflare R2, MinIO, Backblaze B2…). Needs `@aws-sdk/client-s3`. */
export { S3Store, classifyS3Error } from './s3.js'
export { s3FromEnv, type S3Settings } from './s3config.js'
