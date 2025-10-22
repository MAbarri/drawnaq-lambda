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
  basePrompt, subtypePrompt, tagPrompts, specifications, fileName, s3Key, updateTagId = null, updateTypeId = null, updateSubTypeId = null, maxRetries = 3 }) {
  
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
        console.log('Saving designTYPE...:', updateTypeId, publicUrl)
        await prisma.designType.update({
          where: { id: updateTypeId },
          data: { featuredImage: publicUrl }
        });
      }
      if (updateSubTypeId) {
        console.log('Saving designSUBTYPE...:', updateSubTypeId, publicUrl)
        await prisma.designSubType.update({
          where: { id: updateSubTypeId },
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
  console.log('Starting design regeneration for types, subtypes, and tags...');
  await ensureDir('output');

  // Get all design types with isDev = true
  const designTypes = await prisma.designType.findMany({
    where: { isDev: true }
  });
  
  console.log(`Processing ${designTypes.length} design types with isDev=true...`);

  for (const type of designTypes) {
    console.log(`Processing type: ${type.title}`);
    
    // Filter for types with empty featuredImage or containing 'unsplash'
    const shouldProcessType = !type.featuredImage || type.featuredImage.includes('unsplash');
    
    if (shouldProcessType) {
      console.log(`Generating image for type: ${type.title}`);
      try {
        await generateAndUploadImage({
          basePrompt: type.prompt || '',
          subtypePrompt: '',
          tagPrompts: '',
          specifications: '',
          fileName: `${type.id}_type.png`.replace(/[^a-z0-9_\-\.]/gi, '_'),
          s3Key: `app/types/${type.id}_${(type.title || 'type').replace(/[^a-z0-9_\-]/gi, '_')}.png`,
          updateTypeId: type.id
        });
        console.log(`✅ Successfully processed type: ${type.title}`);
      } catch (error) {
        console.error(`❌ Failed to process type ${type.title} after all retries:`, error.message);
      }
    }
    
    // Get subtypes for this type
    const subtypes = await prisma.designSubType.findMany({
      where: { parentDesignTypeId: type.id }
    });
    
    console.log(`Processing ${subtypes.length} subtypes for type: ${type.title}`);
    
    for (const [subtypeIndex, subtype] of subtypes.entries()) {
      const shouldProcessSubtype = !subtype.featuredImage || subtype.featuredImage.includes('unsplash');
      
      if (shouldProcessSubtype) {
        console.log(`Processing subtype ${subtypeIndex + 1}/${subtypes.length}: ${subtype.title || subtype.id}`);
        try {
        await generateAndUploadImage({
          basePrompt: type.prompt || '',
          subtypePrompt: subtype.prompt || '',
          tagPrompts: '',
          specifications: '',
          fileName: `${type.id}_${subtype.id}_subtype.png`.replace(/[^a-z0-9_\-\.]/gi, '_'),
          s3Key: `app/subtypes/${subtype.id}_${(subtype.title || 'subtype').replace(/[^a-z0-9_\-]/gi, '_')}.png`,
          updateSubTypeId: subtype.id
        });
          console.log(`✅ Successfully processed subtype: ${subtype.title || subtype.id}`);
        } catch (error) {
          console.error(`❌ Failed to process subtype ${subtype.title || subtype.id} after all retries:`, error.message);
        }
      }
    }
    
    // Get tags for this type
    const tags = await prisma.designTag.findMany({
      where: { parentDesignTypeId: type.id }
    });
    
    console.log(`Processing ${tags.length} tags for type: ${type.title}`);
    
    for (const [tagIndex, tag] of tags.entries()) {
      const shouldProcessTag = !tag.featuredImage || tag.featuredImage.includes('unsplash');
      
      if (shouldProcessTag) {
        console.log(`Processing tag ${tagIndex + 1}/${tags.length}: ${tag.title || tag.id}`);
        try {
          await generateAndUploadImage({
            basePrompt: type.prompt || '',
            subtypePrompt: '',
            tagPrompts: tag.prompt || '',
            specifications: '',
            fileName: `${type.id}_${tag.id}_tag.png`.replace(/[^a-z0-9_\-\.]/gi, '_'),
            s3Key: `app/tags/${tag.id}_${(tag.title || 'tag').replace(/[^a-z0-9_\-]/gi, '_')}.png`,
            updateTagId: tag.id
          });
          console.log(`✅ Successfully processed tag: ${tag.title || tag.id}`);
        } catch (error) {
          console.error(`❌ Failed to process tag ${tag.title || tag.id} after all retries:`, error.message);
        }
      }
    }
  }
  
  await prisma.$disconnect();
  console.log('Design regeneration completed');
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});