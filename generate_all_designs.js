const fs = require('fs').promises;
const path = require('path');
const axios = require('axios');
const { prisma, AI_MODELS, getClients } = require('./server');
const { PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

async function ensureDir(dir) {
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (e) {
    // Directory already exists
  }
}

async function deleteExistingS3Image(s3Key) {
  try {
    const { s3, config } = await getClients();
    await s3.send(new DeleteObjectCommand({
      Bucket: config.s3BucketName,
      Key: s3Key
    }));
    console.log(`Deleted S3 object: ${s3Key}`);
  } catch (error) {
    console.log(`Failed to delete S3 object ${s3Key}:`, error.message);
  }
}

async function extractS3KeyFromUrl(url) {
  if (!url) return null;
  try {
    const urlObj = new URL(url);
    const pathParts = urlObj.pathname.split('/');
    return pathParts.slice(1).join('/'); // Remove leading slash and join
  } catch (error) {
    console.log(`Failed to extract S3 key from URL ${url}:`, error.message);
    return null;
  }
}

async function generateAndUploadImage({
  basePrompt, subtypePrompt, tagPrompts, specifications, fileName, s3Key, updateTagId = null, updateTypeId = null, maxRetries = 3 }) {
  
  let lastError;
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`Generating image (Attempt ${attempt}/${maxRetries})`);
      console.log('Generating prompt...')
      const prompt = await AI_MODELS.OPENAI.generatePrompt(
        basePrompt,
        subtypePrompt,
        tagPrompts,
        specifications
      );
      console.log('Generating image...')
      const result = await AI_MODELS.OPENAI.editImagesWithGPT(null, prompt);
      const imageBuffer = result.buffer;
      const filePath = path.join('output', fileName);
      await fs.writeFile(filePath, imageBuffer);
      
      const { s3, config } = await getClients();
      await s3.send(new PutObjectCommand({
        Bucket: config.s3BucketName,
        Key: s3Key,
        Body: imageBuffer,
        ContentType: 'image/png'
      }));

      const publicUrl = `https://${config.s3BucketName}.s3.${config.awsRegion}.amazonaws.com/${s3Key}`;
      console.log('Saving to database...')
      if (updateTagId) {
        await prisma.designTag.update({
          where: { id: updateTagId },
          data: { featuredImage: publicUrl }
        });
      }
      if (updateTypeId) {
        console.log('Saving designSUBTYPE...:', updateTypeId, publicUrl)
        await prisma.designSubType.update({
          where: { id: updateTypeId },
          data: { featuredImage: publicUrl }
        });
      }
      
      console.log(`Image generated successfully on attempt ${attempt}`);
      return publicUrl;
      
    } catch (error) {
      lastError = error;
      console.error(`Error on attempt ${attempt}:`, error.message);
      
      if (attempt < maxRetries) {
        const delay = Math.pow(2, attempt) * 1000; // Exponential backoff
        console.log(`Retrying in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
  
  throw new Error(`Failed to generate image after ${maxRetries} attempts: ${lastError.message}`);
}

async function main() {
  console.log('Starting design tag regeneration...');
  await ensureDir('output');

  const designTypes = await prisma.designType.findMany();
  const tags = await prisma.designTag.findMany();
  
  console.log(`Processing ${designTypes.length} design types for tags only...`);

  // Only process tags that don't have "/tags/" in their featuredImage (not yet processed)
  for (const type of designTypes) {
    console.log(`Processing type: ${type.title}`);
    
    const typeTags = tags.filter(tag => 
      tag.parentDesignTypeId === type.id && 
      (!tag.featuredImage || !tag.featuredImage.includes('/tags/'))
    );
    
    console.log(`Processing ${typeTags.length} tags for type: ${type.title}`);
    
    for (const [tagIndex, tag] of typeTags.entries()) {
      console.log(`Processing tag ${tagIndex + 1}/${typeTags.length}: ${tag.title || tag.id}`);
      try {
        await generateAndUploadImage({
          basePrompt: type.prompt || '',
          subtypePrompt: '',
          tagPrompts: tag.prompt || '',
          specifications: '',
          fileName: `${type.id}_${tag.id}.png`.replace(/[^a-z0-9_\-\.]/gi, '_'),
          s3Key: `app/tags/${tag.title || tag.id}.png`,
          updateTagId: tag.id
        });
        console.log(`✅ Successfully processed tag: ${tag.title || tag.id}`);
      } catch (error) {
        console.error(`❌ Failed to process tag ${tag.title || tag.id} after all retries:`, error.message);
        console.log(`⏭️  Continuing to next tag...`);
        // Continue to next tag instead of stopping the entire script
      }
    }
  }
  
  await prisma.$disconnect();
  console.log('Design tag regeneration completed');
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});