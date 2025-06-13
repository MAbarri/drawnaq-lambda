const { PrismaClient } = require('@prisma/client');
const { S3Client, GetObjectCommand, PutObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');
const sharp = require('sharp');
require('dotenv').config();

// Load config from DB (reuse logic from server.js)
const prisma = new PrismaClient();

async function loadAppConfig() {
  console.log('Loading app config...');
  const appConfig = await prisma.appConfig.findFirst();
  if (!appConfig) throw new Error('AppConfig not found in database');
  console.log('App config loaded successfully');
  return appConfig;
}

async function getS3Client() {
  console.log('Initializing S3 client...');
  const config = await loadAppConfig();
  const client = { 
    s3: new S3Client({
      region: config.awsRegion,
      credentials: {
        accessKeyId: config.awsAccessKeyId,
        secretAccessKey: config.awsSecretAccessKey,
      },
    }),
    config
  };
  console.log('S3 client initialized');
  return client;
}

async function getImageBufferFromS3(s3, bucket, key) {
  console.log(`Fetching image from S3: ${key}`);
  const command = new GetObjectCommand({ Bucket: bucket, Key: key });
  const response = await s3.send(command);
  const chunks = [];
  for await (const chunk of response.Body) {
    chunks.push(chunk);
  }
  console.log(`Successfully downloaded image: ${key}`);
  return Buffer.concat(chunks);
}

async function uploadImageToS3(s3, bucket, key, buffer, contentType) {
  console.log(`Uploading processed image to S3: ${key}`);
  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: buffer,
    ContentType: contentType,
  });
  await s3.send(command);
  console.log(`Successfully uploaded image: ${key}`);
}

async function processImage(s3, bucket, key) {
  try {
    console.log(`\nProcessing image: ${key}`);
    const buffer = await getImageBufferFromS3(s3, bucket, key);
    const image = sharp(buffer);
    const metadata = await image.metadata();
    console.log(`Original image size: ${metadata.width}x${metadata.height}, format: ${metadata.format}`);

    // Resize if width is greater than 1200px, else just optimize
    let processed = image;
    if (metadata.width > 1200) {
      console.log('Resizing image to max width of 1200px');
      processed = image.resize(1200);
    }

    // Choose output format based on original
    let outputBuffer;
    let contentType;
    if (metadata.format === 'jpeg' || metadata.format === 'jpg') {
      console.log('Optimizing JPEG image');
      outputBuffer = await processed.jpeg({ quality: 80 }).toBuffer();
      contentType = 'image/jpeg';
    } else if (metadata.format === 'png') {
      console.log('Optimizing PNG image');
      outputBuffer = await processed.png({ quality: 80 }).toBuffer();
      contentType = 'image/png';
    } else {
      console.log(`Unsupported format: ${metadata.format}, using original`);
      outputBuffer = buffer;
      contentType = metadata.format ? `image/${metadata.format}` : 'application/octet-stream';
    }

    await uploadImageToS3(s3, bucket, key, outputBuffer, contentType);
    console.log(`✓ Successfully processed and uploaded: ${key}`);
  } catch (err) {
    console.error(`✗ Failed to process ${key}:`, err.message);
  }
}

// Helper to list all image keys under a given prefix, including nested directories
async function listImageKeys(s3, bucket, prefix) {
  console.log(`\nListing images in prefix: ${prefix}`);
  let keys = [];
  let ContinuationToken;
  let page = 1;
  do {
    console.log(`Fetching page ${page} of results...`);
    const command = new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      ContinuationToken,
    });
    const response = await s3.send(command);
    if (response.Contents) {
      const newKeys = response.Contents
        .map(obj => obj.Key)
        .filter(key => /\.(jpe?g|png)$/i.test(key));
      keys.push(...newKeys);
      console.log(`Found ${newKeys.length} images on page ${page}`);
    }
    ContinuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    page++;
  } while (ContinuationToken);
  console.log(`Total images found: ${keys.length}`);
  return keys;
}

async function main() {
  console.log('Starting image compression and reupload process...');
  const { s3, config } = await getS3Client();
  const parentPrefix = 'app/'; // <-- set your parent directory here

  const keys = await listImageKeys(s3, config.s3BucketName, parentPrefix);
  console.log(`\nProcessing ${keys.length} images...`);

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    console.log(`\nProcessing image ${i + 1}/${keys.length}`);
    await processImage(s3, config.s3BucketName, key);
  }
  
  console.log('\nAll images processed successfully!');
  await prisma.$disconnect();
}

main().catch(err => {
  console.error('Script failed:', err);
  process.exit(1);
}); 