require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const compression = require('compression');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const axios = require('axios');
const FormData = require('form-data');
const sharp = require('sharp');
const { PrismaClient } = require('@prisma/client');
const { OpenAI, toFile } = require('openai');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');

// Initialize Express app
const app = express();
const port = process.env.PORT || 3500;

// Initialize AWS services, OpenAI, and Prisma
const s3 = new S3Client({
  region: process.env.AWS_REGION,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  }
});

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const prisma = new PrismaClient();

// Middleware
app.use(cors());
app.use(helmet());
app.use(morgan('dev'));
app.use(compression());
app.use(express.json());

// AI Model configurations
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Utility function to create temporary file
async function saveBufferToTemp(buffer, extension = '.png') {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drawnaq-'));
  const tempFilePath = path.join(tempDir, `temp${extension}`);
  await fs.writeFile(tempFilePath, buffer);
  return { filePath: tempFilePath, cleanup: async () => {
    try {
      await fs.unlink(tempFilePath);
      await fs.rmdir(tempDir);
    } catch (error) {
      console.error('Error cleaning up temp file:', error);
    }
  }};
}

const AI_MODELS = {
  OPENAI: {
    name: 'openai',
    generatePrompt: async (basePrompt, specifications, style, type) => {
      try {
        console.log('Generating optimized prompt with GPT-4');
        const response = await openai.chat.completions.create({
          model: "gpt-4",
          messages: [
            {
              role: "system",
              content: "You are an expert at creating detailed, descriptive prompts for DALL-E 3 image generation. Your goal is to enhance the given prompt with more details and artistic direction while maintaining the original intent. Focus on adding specific details about composition, lighting, style, mood, and technical aspects that will result in high-quality, professional images."
            },
            {
              role: "user",
              content: `Please create an optimized DALL-E 3 prompt based on the following information:
              Base Description: ${basePrompt}
              Type of Design: ${type}
              Additional Specifications: ${specifications || 'None'}
              Style Elements: ${style || 'None'}
              
              Return ONLY the enhanced prompt text, without any explanations or additional text, make sure the prompt is about generating 1 single image
              Make sure the prompt is not too long, keep it short and concise`
            }
          ],
          temperature: 0.7,
          max_tokens: 500
        });
        
        const enhancedPrompt = response.choices[0].message.content.trim();
        console.log('Generated enhanced prompt:', enhancedPrompt);
        return enhancedPrompt;
      } catch (error) {
        console.error('Error generating enhanced prompt:', error);
        throw new Error('Failed to generate enhanced prompt');
      }
    },
    generateImage: async (prompt, size = '1024x1024', n = 1, maxRetries = 3) => {
      let lastError;
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          console.log(`Generating image with OpenAI DALL-E 3 (Attempt ${attempt}/${maxRetries})`);
          const response = await openai.images.generate({
            model: 'dall-e-3',
            prompt,
            n,
            size,
          });
          
          console.log('OpenAI image generation successful', response);
          return response.data.map(image => image.url);
        } catch (error) {
          lastError = error;
          console.error(`Error generating image (Attempt ${attempt}/${maxRetries}):`, error);
          
          if (attempt < maxRetries) {
            const delay = Math.pow(2, attempt) * 1000;
            console.log(`Retrying in ${delay/1000} seconds...`);
            await sleep(delay);
          }
        }
      }
      
      throw new Error(`Failed to generate image after ${maxRetries} attempts: ${lastError.message}`);
    },
    editImage: async (imageBuffer, prompt, size = '1024x1024', n = 1, maxRetries = 3) => {
      let lastError;
      let tempFile = null;
      
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          console.log(`Editing image with OpenAI DALL-E 3 (Attempt ${attempt}/${maxRetries})`);
          
          // Convert image to RGBA PNG format
          console.log('Converting image to RGBA format');
          const processedImageBuffer = await sharp(imageBuffer)
            .ensureAlpha()
            .png({ 
              quality: 80,
              compressionLevel: 9,
              effort: 10,
              palette: true
            })
            .toBuffer();
          
          // Save to temporary file
          tempFile = await saveBufferToTemp(processedImageBuffer);
          console.log('Image saved to temporary file:', tempFile.filePath);
          
          // Convert to OpenAI-compatible file object
          const file = await toFile(await fs.readFile(tempFile.filePath), 'image.png');
          
          console.log('Calling OpenAI edit image API');
          const response = await openai.images.edit({
            image: file,
            prompt,
            n,
            size,
            model: 'dall-e-2',
          });
          
          console.log('OpenAI image edit successful', response);
          return response.data.map(image => image.url);
        } catch (error) {
          lastError = error;
          console.error(`Error editing image (Attempt ${attempt}/${maxRetries}):`, error);
          
          if (attempt < maxRetries) {
            const delay = 10 * 1000;
            console.log(`Retrying in ${delay/1000} seconds...`);
            await sleep(delay);
          }
        } finally {
          // Cleanup temporary file
          if (tempFile) {
            await tempFile.cleanup();
          }
        }
      }
      
      throw new Error(`Failed to edit image after ${maxRetries} attempts: ${lastError.message}`);
    },
    generateVariation: async (imageBuffer, size = '1024x1024', n = 1, maxRetries = 3) => {
      const validSizes = ['256x256', '512x512', '1024x1024'];
      if (!validSizes.includes(size)) {
        size = '1024x1024';
      }

      let lastError;
      let tempFile = null;
      
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          console.log(`Generating image variation with OpenAI DALL-E 2 (Attempt ${attempt}/${maxRetries})`);
          
          console.log('Processing image for variation');
          const processedImageBuffer = await sharp(imageBuffer)
            .resize(1024, 1024, {
              fit: 'contain',
              background: { r: 255, g: 255, b: 255, alpha: 0 }
            })
            .png({ 
              quality: 80,
              compressionLevel: 9,
              effort: 10,
              palette: true
            })
            .toBuffer();
          
          // Save to temporary file
          tempFile = await saveBufferToTemp(processedImageBuffer);
          console.log('Image saved to temporary file:', tempFile.filePath);
          
          // Convert to OpenAI-compatible file object
          const file = await toFile(await fs.readFile(tempFile.filePath), 'image.png');
          
          console.log('Calling OpenAI variations API');
          const response = await openai.images.createVariation({
            image: file,
            n,
            size,
          });
          
          console.log('OpenAI variation generation successful', response);
          return response.data.map(image => image.url);
        } catch (error) {
          lastError = error;
          console.error(`Error generating variation (Attempt ${attempt}/${maxRetries}):`, error);
          
          if (attempt < maxRetries) {
            const delay = Math.pow(2, attempt) * 1000;
            console.log(`Retrying in ${delay/1000} seconds...`);
            await sleep(delay);
          }
        } finally {
          // Cleanup temporary file
          if (tempFile) {
            await tempFile.cleanup();
          }
        }
      }
      
      throw new Error(`Failed to generate variation after ${maxRetries} attempts: ${lastError.message}`);
    }
  }
};

// Main generation endpoint
app.post('/api/generate', async (req, res) => {
  try {
    const { userId, designTypeId, designSubtypeId, tags, specifications, uploadedFileKey } = req.body;
    console.log('Received request:', { userId, designTypeId, designSubtypeId });
    
    if (!userId) {
      return res.status(400).json({ error: 'Missing userId parameter' });
    }
    
    // Load user and verify credit balance
    console.log('Loading user:', userId);
    const user = await prisma.user.findUnique({
      where: { id: userId }
    });
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    console.log('User found:', user);
    
    // Get design type and calculate credit cost
    console.log('Loading design type:', designTypeId);
    const designType = await prisma.designType.findUnique({
      where: { id: designTypeId },
      include: { subtypes: true }
    });
    
    if (!designType) {
      return res.status(404).json({ error: 'Design type not found' });
    }
    
    // Calculate credit cost
    const creditCost = designType.creditPrice || 1;
    console.log('Calculated credit cost:', creditCost);
    
    // Check if user has enough credits
    const userCredits = user.credits || 0;
    console.log('User credits:', userCredits);
    if (userCredits < creditCost) {
      return res.status(400).json({ error: 'Insufficient credits' });
    }
    
    // Get design subtype if provided
    let designSubtype = null;
    if (designSubtypeId) {
      console.log('Loading design subtype:', designSubtypeId);
      designSubtype = await prisma.designSubType.findUnique({
        where: { id: designSubtypeId }
      });
      
      if (!designSubtype) {
        return res.status(404).json({ error: 'Design subtype not found' });
      }
    }
    
    // Get selected tags
    let selectedTags = [];
    if (tags && tags.length > 0) {
      console.log('Loading selected tags:', tags);
      selectedTags = await prisma.designTag.findMany({
        where: { id: { in: tags } }
      });
    }
    
    // Build the prompt
    let basePrompt = designType.prompt || '';
    console.log('Initial prompt:', basePrompt);
    
    // Replace placeholders in the prompt
    if (designSubtype) {
      basePrompt = basePrompt.replace('{subtype}', designSubtype.title);
      console.log('Prompt after subtype replacement:', basePrompt);
    }
    
    // Prepare style elements
    const styleElements = selectedTags.length > 0 
      ? selectedTags.map(tag => tag.title).join(', ')
      : '';
    
    // Generate enhanced prompt using GPT-4
    const model = AI_MODELS.OPENAI;
    console.log('Generating enhanced prompt');
    const enhancedPrompt = await model.generatePrompt(
      basePrompt,
      specifications,
      styleElements,
      designType.title
    );
    console.log('Enhanced prompt:', enhancedPrompt);
    
    let generatedImageUrls;
    
    // Check if we have an uploaded image to edit
    if (uploadedFileKey) {
      try {
        console.log('Processing reference image:', uploadedFileKey);
        const getCommand = new GetObjectCommand({
          Bucket: process.env.AWS_S3_BUCKET_NAME,
          Key: uploadedFileKey
        });
        const s3Object = await s3.send(getCommand);
        
        // Convert stream to buffer
        const chunks = [];
        for await (const chunk of s3Object.Body) {
          chunks.push(chunk);
        }
        const fileBuffer = Buffer.concat(chunks);
        
        // Generate image using the edit API
        console.log('Generating edited image with uploaded image');
        generatedImageUrls = await model.generateVariation(fileBuffer, enhancedPrompt);
      } catch (error) {
        console.error('Error processing reference image:', error);
        return res.status(500).json({ error: 'Failed to process reference image' });
      }
    } else {
      // Generate new image without reference
      console.log('Generating image with enhanced prompt');
      generatedImageUrls = await model.generateImage(enhancedPrompt);
    }
    
    if (!generatedImageUrls || generatedImageUrls.length === 0) {
      return res.status(500).json({ error: 'Failed to generate image' });
    }
    
    // Download the generated image and upload to S3
    const generatedImageUrl = generatedImageUrls[0];
    console.log('Downloading generated image:', generatedImageUrl);
    const imageResponse = await axios.get(generatedImageUrl, { responseType: 'arraybuffer' });
    const imageBuffer = Buffer.from(imageResponse.data);
    
    // Generate thumbnail
    console.log('Generating thumbnail');
    const thumbnailBuffer = await sharp(imageBuffer)
      .resize(300, 300, {
        fit: 'contain',
        background: { r: 255, g: 255, b: 255, alpha: 0 }
      })
      .toBuffer();

    // Calculate file sizes
    const originalSizeInMB = (imageBuffer.length / (1024 * 1024)).toFixed(2);
    const thumbnailSizeInMB = (thumbnailBuffer.length / (1024 * 1024)).toFixed(2);
    console.log('File sizes:', { originalSizeInMB: `${originalSizeInMB}MB`, thumbnailSizeInMB: `${thumbnailSizeInMB}MB` });

    const s3Key = `users/generations/${userId}/${Date.now()}-generated.png`;
    const thumbnailKey = s3Key.replace('.png', '_thumbnail.png');
    
    console.log('Uploading generated image and thumbnail to S3');
    
    // Upload original image
    const putCommand = new PutObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: s3Key,
      Body: imageBuffer,
      ContentType: 'image/png'
    });
    await s3.send(putCommand);
    
    // Upload thumbnail to public bucket
    const putThumbnailCommand = new PutObjectCommand({
      Bucket: 'drawnaq-thumbnails',
      Key: thumbnailKey,
      Body: thumbnailBuffer,
      ContentType: 'image/png'
    });
    await s3.send(putThumbnailCommand);
    
    // Generate signed URL for original image
    const getUrlCommand = new GetObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: s3Key
    });
    
    // Generate direct public URL for thumbnail
    const thumbnailUrl = `https://drawnaq-thumbnails.s3.${process.env.AWS_REGION}.amazonaws.com/${thumbnailKey}`;
    
    // Get signed URL for original image
    const finalImageUrl = await getSignedUrl(s3, getUrlCommand, { expiresIn: 3600 * 24 * 7 });
    
    console.log('Generated URLs:', { finalImageUrl, thumbnailUrl });
    
    // Deduct credits from user
    console.log('Deducting credits:', { userId, creditCost });
    await prisma.user.update({
      where: { id: userId },
      data: {
        credits: userCredits - creditCost
      }
    });
    
    // Create a record in the database
    console.log('Creating design generation record');
    const designGeneration = await prisma.designGeneration.create({
      data: {
        userId,
        designTypeId,
        designSubTypeId: designSubtypeId,
        creditUsed: creditCost,
        resultImage: s3Key,
        status: 'COMPLETED',
        prompt: enhancedPrompt,
        metadata: {
          prompt: enhancedPrompt,
          specifications,
          tags: selectedTags.map(tag => tag.id),
          thumbnailImage: thumbnailKey,
          thumbnailUrl: thumbnailUrl,
          fileSizes: {
            original: parseFloat(originalSizeInMB),
            thumbnail: parseFloat(thumbnailSizeInMB)
          }
        }
      }
    });
    
    console.log('Design generation completed successfully:', designGeneration.id);
    return res.status(200).json({
      success: true,
      designGenerationId: designGeneration.id,
      imageUrl: finalImageUrl,
      thumbnailUrl: thumbnailUrl,
      imageKey: s3Key,
      thumbnailKey: thumbnailKey,
      prompt: enhancedPrompt
    });
    
  } catch (error) {
    console.error('Error:', error);
    return res.status(500).json({ 
      error: error.message || 'Internal server error',
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'healthy' });
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ 
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : undefined,
    stack: process.env.NODE_ENV === 'development' ? err.stack : undefined
  });
});

// Start server
app.listen(port, () => {
  console.log(`Server running on port ${port}`);
}); 