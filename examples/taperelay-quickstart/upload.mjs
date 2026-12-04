// The same with the AWS SDK for JavaScript v3 (npm install @aws-sdk/client-s3).
// Usage: SPOOL_ENDPOINT=... SPOOL_ACCESS_KEY=... SPOOL_SECRET_KEY=... SPOOL_BUCKET=... node upload.mjs
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { randomBytes } from 'node:crypto';

const s3 = new S3Client({
  endpoint: process.env.SPOOL_ENDPOINT,
  region: 'us-east-1',
  forcePathStyle: true,
  requestChecksumCalculation: 'WHEN_REQUIRED',
  credentials: { accessKeyId: process.env.SPOOL_ACCESS_KEY, secretAccessKey: process.env.SPOOL_SECRET_KEY },
});
const Bucket = process.env.SPOOL_BUCKET;
const body = randomBytes(1_500_000);
await s3.send(new PutObjectCommand({ Bucket, Key: 'quickstart/js.bin', Body: body }));
const got = await s3.send(new GetObjectCommand({ Bucket, Key: 'quickstart/js.bin' }));
const back = Buffer.from(await got.Body.transformToByteArray());
if (!back.equals(body)) throw new Error('mismatch');
console.log('ok  AWS SDK for JavaScript: 1.5 MB put and get match');
