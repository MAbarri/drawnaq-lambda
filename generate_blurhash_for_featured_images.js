const { PrismaClient } = require('@prisma/client');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { decode, encode } = require('blurhash');
const sharp = require('sharp');
require('dotenv').config();

// Load config from DB (reuse logic from server.js)
const prisma = new PrismaClient();

async function loadAppConfig() {
  const appConfig = await prisma.appConfig.findFirst();
  if (!appConfig) throw new Error('AppConfig not found in database');
  return appConfig;
}

async function getS3Client() {
  const config = await loadAppConfig();
  return new S3Client({
    region: config.awsRegion,
    credentials: {
      accessKeyId: config.awsAccessKeyId,
      secretAccessKey: config.awsSecretAccessKey,
    },
  });
}

async function getImageBufferFromS3(s3, bucket, key) {
  const command = new GetObjectCommand({ Bucket: bucket, Key: key });
  const response = await s3.send(command);
  const chunks = [];
  for await (const chunk of response.Body) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function getBlurHashFromImageBuffer(buffer) {
  const image = await sharp(buffer).raw().ensureAlpha().resize(32, 32, { fit: 'inside' }).toBuffer({ resolveWithObject: true });
  const { data, info } = image;
  return encode(new Uint8ClampedArray(data), info.width, info.height, 4, 4);
}

async function processModel(modelName) {
  const s3 = await getS3Client();
  const config = await loadAppConfig();
  const Model = prisma[modelName];
  // Load all records
  const records = await Model.findMany();
  // Filter in JS
  const filtered = records.filter(record => {
    const hasFeatured = record.featuredImage && record.featuredImage !== '';
    const needsBlur = record.bluredFeatured === null || record.bluredFeatured === '';
    return hasFeatured && needsBlur;
  });
  for (const record of filtered) {
    try {
      const key = record.featuredImage.replace(/^https:\/\/[^/]+\//, '');
      const buffer = await getImageBufferFromS3(s3, config.s3BucketName, key);
      const blurhash = await getBlurHashFromImageBuffer(buffer);
      await Model.update({
        where: { id: record.id },
        data: { bluredFeatured: blurhash },
      });
      console.log(`[${modelName}] Updated ${record.id} with blurhash.`);
    } catch (err) {
      console.error(`[${modelName}] Failed for ${record.id}:`, err.message);
    }
  }
}

async function main() {
  const models = ['designType', 'designSubType', 'designTag', 'plan'];
  for (const model of models) {
    await processModel(model);
  }
  await prisma.$disconnect();
}

main().catch(err => {
  console.error('Script failed:', err);
  process.exit(1);
}); 