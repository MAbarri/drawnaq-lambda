const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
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
      try {
        console.log('Generating image with OpenAI DALL-E 3');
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
        
        console.log('OpenAI image generation successful');
        return response.data.data.map(image => image.url);
      } catch (error) {
        console.error('Error generating image with OpenAI:', error);
        throw new Error('Failed to generate image with OpenAI');
      }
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
    
    // Test database connection
    try {
      await prisma.$connect();
      console.log('Database connection successful');
    } catch (error) {
      console.error('Database connection failed:', error);
      return createResponse(500, { error: 'Database connection failed' });
    }
    
    // Parse the request body
    const body = JSON.parse(event.body);
    const { userId, designTypeId, designSubtypeId, tags, specifications, uploadedFileKey } = body;
    console.log('Parsed request body:', { userId, designTypeId, designSubtypeId });
    
    if (!userId) {
      console.error('Missing userId parameter');
      return createResponse(400, { error: 'Missing userId parameter' });
    }
    
    // Load user and verify credit balance
    console.log('Loading user:', userId);
    const user = await prisma.user.findUnique({
      where: { id: userId }
    });
    
    if (!user) {
      console.error('User not found:', userId);
      return createResponse(404, { error: 'User not found' });
    }
    console.log('User found:', user);
    
    // Get design type and calculate credit cost
    console.log('Loading design type:', designTypeId);
    const designType = await prisma.designType.findUnique({
      where: { id: designTypeId },
      include: { subtypes: true }
    });
    
    if (!designType) {
      console.error('Design type not found:', designTypeId);
      return createResponse(404, { error: 'Design type not found' });
    }
    
    // Calculate credit cost
    const creditCost = designType.creditPrice || 1;
    console.log('Calculated credit cost:', creditCost);
    
    // Check if user has enough credits
    const userCredits = user.credits || 0;
    console.log('User credits:', userCredits);
    if (userCredits < creditCost) {
      console.error('Insufficient credits:', { userCredits, creditCost });
      return createResponse(400, { error: 'Insufficient credits' });
    }
    
    // Get design subtype if provided
    let designSubtype = null;
    if (designSubtypeId) {
      console.log('Loading design subtype:', designSubtypeId);
      designSubtype = await prisma.designSubType.findUnique({
        where: { id: designSubtypeId }
      });
      
      if (!designSubtype) {
        console.error('Design subtype not found:', designSubtypeId);
        return createResponse(404, { error: 'Design subtype not found' });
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
    let prompt = designType.prompt || '';
    console.log('Initial prompt:', prompt);
    
    // Replace placeholders in the prompt
    if (designSubtype) {
      prompt = prompt.replace('{subtype}', designSubtype.title);
      console.log('Prompt after subtype replacement:', prompt);
    }
    
    // Add specifications if provided
    if (specifications) {
      prompt += ` Additional specifications: ${specifications}`;
      console.log('Prompt after adding specifications:', prompt);
    }
    
    // Add tags if provided
    if (selectedTags.length > 0) {
      const tagNames = selectedTags.map(tag => tag.title).join(', ');
      prompt += ` Style elements: ${tagNames}`;
      console.log('Prompt after adding tags:', prompt);
    }
    
    // Download the uploaded file from S3 if provided
    let referenceImageUrl = null;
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
        
        const tempKey = `temp/${userId}/${Date.now()}-reference.jpg`;
        console.log('Uploading reference image to temporary location:', tempKey);
        const putCommand = new PutObjectCommand({
          Bucket: process.env.AWS_S3_BUCKET_NAME,
          Key: tempKey,
          Body: fileBuffer,
          ContentType: s3Object.ContentType
        });
        await s3.send(putCommand);
        
        const getUrlCommand = new GetObjectCommand({
          Bucket: process.env.AWS_S3_BUCKET_NAME,
          Key: tempKey
        });
        referenceImageUrl = await getSignedUrl(s3, getUrlCommand, { expiresIn: 3600 });
        console.log('Generated reference image URL:', referenceImageUrl);
      } catch (error) {
        console.error('Error processing reference image:', error);
        throw new Error('Failed to process reference image');
      }
    }
    
    // Generate the image using the selected AI model
    const model = AI_MODELS.OPENAI;
    console.log('Generating image with prompt:', prompt);
    const generatedImageUrls = await model.generateImage(prompt);
    
    if (!generatedImageUrls || generatedImageUrls.length === 0) {
      console.error('Failed to generate image');
      return createResponse(500, { error: 'Failed to generate image' });
    }
    
    // Download the generated image and upload to S3
    const generatedImageUrl = generatedImageUrls[0];
    console.log('Downloading generated image:', generatedImageUrl);
    const imageResponse = await axios.get(generatedImageUrl, { responseType: 'arraybuffer' });
    const imageBuffer = Buffer.from(imageResponse.data);
    
    const s3Key = `users/generations/${userId}/${Date.now()}-generated.png`;
    console.log('Uploading generated image to S3:', s3Key);
    const putCommand = new PutObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: s3Key,
      Body: imageBuffer,
      ContentType: 'image/png'
    });
    await s3.send(putCommand);
    
    const getUrlCommand = new GetObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: s3Key
    });
    const finalImageUrl = await getSignedUrl(s3, getUrlCommand, { expiresIn: 3600 * 24 * 7 });
    console.log('Generated final image URL:', finalImageUrl);
    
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
        prompt: prompt,
        metadata: {
          prompt,
          specifications,
          tags: selectedTags.map(tag => tag.id)
        }
      }
    });
    
    console.log('Design generation completed successfully:', designGeneration.id);
    return createResponse(200, {
      success: true,
      designGenerationId: designGeneration.id,
      imageUrl: finalImageUrl,
      imageKey: s3Key,
      prompt
    });
    
  } catch (error) {
    console.error('Error:', error);
    return createResponse(500, { 
      error: error.message || 'Internal server error',
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
};

/**
 * Helper function to create API Gateway response
 */
function createResponse(statusCode, body) {
  console.log('Creating response:', { statusCode, body });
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