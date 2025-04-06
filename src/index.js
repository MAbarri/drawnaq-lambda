const { S3Client } = require('@aws-sdk/client-s3');
const axios = require('axios');
const { PrismaClient } = require('@prisma/client');

// Initialize AWS services
const s3 = new S3Client();
const prisma = new PrismaClient();

// AI Model configurations
const AI_MODELS = {
  OPENAI: {
    name: 'openai',
    generateImage: async (prompt, size = '1024x1024', n = 1) => {
      const response = await axios.post(
        'https://api.openai.com/v1/images/generations',
        {
          model: 'dall-e-3',
          prompt,
          n,
          size,
        },
        {
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
          },
        }
      );
      
      return response.data.data.map(image => image.url);
    }
  },
  // Add more AI models here in the future
};

/**
 * Main Lambda handler function
 */
exports.handler = async (event) => {
  try {
    console.log('Event:', JSON.stringify(event, null, 2));
    
    // Parse the request body
    const body = JSON.parse(event.body);
    const { userId, designTypeId, designSubtypeId, tags, specifications, uploadedFileKey } = body;
    
    if (!userId) {
      return createResponse(400, { error: 'Missing userId parameter' });
    }
    
    // Load user and verify credit balance
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { credits: true }
    });
    
    if (!user) {
      return createResponse(404, { error: 'User not found' });
    }
    
    // Get design type and calculate credit cost
    const designType = await prisma.designType.findUnique({
      where: { id: designTypeId },
      include: { subtypes: true }
    });
    
    if (!designType) {
      return createResponse(404, { error: 'Design type not found' });
    }
    
    // Calculate credit cost
    const creditCost = designType.creditPrice || 1;
    
    // Check if user has enough credits
    const userCredits = user.credits?.balance || 0;
    if (userCredits < creditCost) {
      return createResponse(400, { error: 'Insufficient credits' });
    }
    
    // Get design subtype if provided
    let designSubtype = null;
    if (designSubtypeId) {
      designSubtype = await prisma.designSubType.findUnique({
        where: { id: designSubtypeId }
      });
      
      if (!designSubtype) {
        return createResponse(404, { error: 'Design subtype not found' });
      }
    }
    
    // Get selected tags
    let selectedTags = [];
    if (tags && tags.length > 0) {
      selectedTags = await prisma.designTag.findMany({
        where: { id: { in: tags } }
      });
    }
    
    // Build the prompt
    let prompt = designType.prompt || '';
    
    // Replace placeholders in the prompt
    if (designSubtype) {
      prompt = prompt.replace('{subtype}', designSubtype.title);
    }
    
    // Add specifications if provided
    if (specifications) {
      prompt += ` Additional specifications: ${specifications}`;
    }
    
    // Add tags if provided
    if (selectedTags.length > 0) {
      const tagNames = selectedTags.map(tag => tag.title).join(', ');
      prompt += ` Style elements: ${tagNames}`;
    }
    
    // Download the uploaded file from S3 if provided
    let referenceImageUrl = null;
    if (uploadedFileKey) {
      try {
        // Download the file from S3 using the file key
        const s3Object = await s3.getObject({
          Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
          Key: uploadedFileKey
        }).promise();
        
        // Upload to a temporary location for the AI model to use
        const tempKey = `temp/${userId}/${Date.now()}-reference.jpg`;
        await s3.putObject({
          Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
          Key: tempKey,
          Body: s3Object.Body,
          ContentType: s3Object.ContentType
        }).promise();
        
        // Generate a presigned URL for the AI model to access
        referenceImageUrl = await s3.getSignedUrlPromise('getObject', {
          Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
          Key: tempKey,
          Expires: 3600 // URL expires in 1 hour
        });
      } catch (error) {
        console.error('Error processing reference image:', error);
        // Continue without reference image
      }
    }
    
    // Generate the image using the selected AI model
    const model = AI_MODELS.OPENAI; // Default to OpenAI for now
    const generatedImageUrls = await model.generateImage(prompt);
    
    if (!generatedImageUrls || generatedImageUrls.length === 0) {
      return createResponse(500, { error: 'Failed to generate image' });
    }
    
    // Download the generated image and upload to S3
    const generatedImageUrl = generatedImageUrls[0];
    const imageResponse = await axios.get(generatedImageUrl, { responseType: 'arraybuffer' });
    const imageBuffer = Buffer.from(imageResponse.data);
    
    // Upload to S3
    const s3Key = `users/generations/${userId}/${Date.now()}-generated.png`;
    await s3.putObject({
      Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
      Key: s3Key,
      Body: imageBuffer,
      ContentType: 'image/png'
    }).promise();
    
    // Generate a presigned URL for the generated image
    const finalImageUrl = await s3.getSignedUrlPromise('getObject', {
      Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
      Key: s3Key,
      Expires: 3600 * 24 * 7 // URL expires in 7 days
    });
    
    // Deduct credits from user
    await prisma.user.update({
      where: { id: userId },
      data: {
        credits: {
          update: {
            balance: userCredits - creditCost
          }
        }
      }
    });
    
    // Create a record in the database
    const designGeneration = await prisma.userDesignGeneration.create({
      data: {
        userId,
        designTypeId,
        designSubtypeId,
        prompt,
        imageUrl: s3Key, // Store the S3 key, not the presigned URL
        creditCost,
        status: 'COMPLETED'
      }
    });
    
    // Return the result
    return createResponse(200, {
      success: true,
      designGenerationId: designGeneration.id,
      imageUrl: finalImageUrl,
      imageKey: s3Key, // Also return the S3 key for future reference
      prompt
    });
    
  } catch (error) {
    console.error('Error:', error);
    return createResponse(500, { error: 'Internal server error' });
  }
};

/**
 * Helper function to create API Gateway response
 */
function createResponse(statusCode, body) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Credentials': true,
    },
    body: JSON.stringify(body)
  };
} 