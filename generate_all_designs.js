const fs = require('fs').promises;
const path = require('path');
const axios = require('axios');
const { prisma, AI_MODELS, getClients } = require('./server');
const { PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

async function ensureDir(dir) {
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (e) {
    // Directory already exists
  }
}

async function generateAndUploadImage({
  basePrompt, subtypePrompt, tagPrompts, specifications, fileName, s3Key, updateTagId = null, updateTypeId = null }) {
    console.log('Prompt...')
  const prompt = await AI_MODELS.OPENAI.generatePrompt(
    basePrompt,
    subtypePrompt,
    tagPrompts,
    specifications
  );
  console.log('image...')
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
  console.log('saving designTag...')
  if (updateTagId) {
    await prisma.designTag.update({
      where: { id: updateTagId },
      data: { featuredImage: publicUrl }
    });
  }
  if (updateTypeId) {
    console.log('saving designSUBTYPE...:', updateTypeId, publicUrl)
    await prisma.designSubType.update({
      where: { id: updateTypeId },
      data: { featuredImage: publicUrl }
    });
  }
  return publicUrl;
}

async function main() {
  console.log('Starting design generation...');
  await ensureDir('output');

  const designTypes = await prisma.designType.findMany();
  const subtypes = await prisma.designSubType.findMany();
  const tags = await prisma.designTag.findMany();
  
  console.log(`Processing ${designTypes.length} design types...`);

  for (const type of designTypes) {
    console.log(`Processing type: ${type.title}`);
    
    const typeSubtypes = subtypes.filter(st => st.parentDesignTypeId === type.id && (!st.featuredImage || st.featuredImage == "" || !st.featuredImage.includes("https://drawnaq.s3.us-west-2.amazonaws.com")));
    const typeTags = tags.filter(st => st.parentDesignTypeId === type.id && (!st.featuredImage || st.featuredImage == "" || !st.featuredImage.includes("https://drawnaq.s3.us-west-2.amazonaws.com")));
    
    console.log(`Processing ${typeSubtypes.length} subtypes`);
    
    for (const [subtypeIndex, subtype] of typeSubtypes.entries()) {
      console.log('processing subtype N:', subtypeIndex)
      await generateAndUploadImage({
        basePrompt: type.prompt || '',
        subtypePrompt: subtype.prompt || '',
        tagPrompts: '',
        specifications: '',
        fileName: `${type.id}_${subtype.id}.png`.replace(/[^a-z0-9_\-\.]/gi, '_'),
        s3Key: `app/${type.id}_${subtype.id}_${Date.now()}.png`,
        updateTypeId: subtype.id
      });
    }
    console.log(`Processing ${typeTags.length} tags`);
    for (const [tagIndex, tag] of typeTags.entries()) {
      console.log('processing Tag N', tagIndex)
      await generateAndUploadImage({
        basePrompt: type.prompt || '',
        subtypePrompt: '',
        tagPrompts: tag.prompt || '',
        specifications: '',
        fileName: `${type.id}_${tag.id}.png`.replace(/[^a-z0-9_\-\.]/gi, '_'),
        s3Key: `app/${type.id}_${tag.id}_${Date.now()}.png`,
        updateTagId: tag.id
      });
    }
  }
  
  await prisma.$disconnect();
  console.log('Design generation completed');
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});