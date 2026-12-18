import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Config } from '../config/config.js';
import type { StoragePort } from '../ports/ports.js';

export class S3Storage implements StoragePort {
  private s3: S3Client;
  private bucket: string;
  constructor(cfg: Config) {
    this.bucket = cfg.s3.bucket;
    this.s3 = new S3Client({
      region: cfg.s3.region, endpoint: cfg.s3.endpoint, forcePathStyle: !!cfg.s3.endpoint, // R2/MinIO need path style
      credentials: cfg.s3.accessKey ? { accessKeyId: cfg.s3.accessKey, secretAccessKey: cfg.s3.secretKey } : undefined,
      maxAttempts: 3,
    });
  }
  async head(key: string) {
    try {
      const r = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: Number(r.ContentLength ?? 0) };
    } catch (e: any) {
      if (e?.$metadata?.httpStatusCode === 404 || e?.name === 'NotFound') return null;
      throw e;
    }
  }
  signedGetUrl(key: string, ttlSec: number): Promise<string> {
    return getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: ttlSec });
  }
  async delete(key: string): Promise<void> { await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })); }
  async download(key: string, destPath: string): Promise<void> {
    const r = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    await pipeline(r.Body as Readable, createWriteStream(destPath));
  }
  async upload(srcPath: string, key: string, contentType: string): Promise<void> {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: createReadStream(srcPath), ContentType: contentType }));
  }
  async ping(): Promise<void> { await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket })); }
}
