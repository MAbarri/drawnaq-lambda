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
        throw error;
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
    try {
      console.log('Event:', JSON.stringify(event, null, 2));
      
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
        where: { id: userId },
        include: { credits: true }
      });
      
      if (!user) {
        console.error('User not found:', userId);
        return createResponse(404, { error: 'User not found' });
      }
      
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
      const userCredits = user.credits?.balance || 0;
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
          const s3Object = await s3.getObject({
            Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
            Key: uploadedFileKey
          }).promise();
          
          const tempKey = `temp/${userId}/${Date.now()}-reference.jpg`;
          console.log('Uploading reference image to temporary location:', tempKey);
          await s3.putObject({
            Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
            Key: tempKey,
            Body: s3Object.Body,
            ContentType: s3Object.ContentType
          }).promise();
          
          referenceImageUrl = await s3.getSignedUrlPromise('getObject', {
            Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
            Key: tempKey,
            Expires: 3600
          });
          console.log('Generated reference image URL:', referenceImageUrl);
        } catch (error) {
          console.error('Error processing reference image:', error);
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
      await s3.putObject({
        Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
        Key: s3Key,
        Body: imageBuffer,
        ContentType: 'image/png'
      }).promise();
      
      const finalImageUrl = await s3.getSignedUrlPromise('getObject', {
        Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
        Key: s3Key,
        Expires: 3600 * 24 * 7
      });
      console.log('Generated final image URL:', finalImageUrl);
      
      // Deduct credits from user
      console.log('Deducting credits:', { userId, creditCost });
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
      console.log('Creating design generation record');
      const designGeneration = await prisma.userDesignGeneration.create({
        data: {
          userId,
          designTypeId,
          designSubtypeId,
          prompt,
          imageUrl: s3Key,
          creditCost,
          status: 'COMPLETED'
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
      console.error('Error in main handler:', error);
      return createResponse(500, { 
        error: 'Internal server error',
        message: error.message,
        stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
      });
    }
  } catch (outerError) {
    console.error('Outer error caught:', outerError);
    return createResponse(500, { 
      error: 'Critical system error',
      message: outerError.message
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
    console.log('Event:', JSON.stringify(event, null, 2));
    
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
      where: { id: userId },
      include: { credits: true }
    });
    
    if (!user) {
      console.error('User not found:', userId);
      return createResponse(404, { error: 'User not found' });
    }
    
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
    const userCredits = user.credits?.balance || 0;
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
        const s3Object = await s3.getObject({
          Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
          Key: uploadedFileKey
        }).promise();
        
        const tempKey = `temp/${userId}/${Date.now()}-reference.jpg`;
        console.log('Uploading reference image to temporary location:', tempKey);
        await s3.putObject({
          Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
          Key: tempKey,
          Body: s3Object.Body,
          ContentType: s3Object.ContentType
        }).promise();
        
        referenceImageUrl = await s3.getSignedUrlPromise('getObject', {
          Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
          Key: tempKey,
          Expires: 3600
        });
        console.log('Generated reference image URL:', referenceImageUrl);
      } catch (error) {
        console.error('Error processing reference image:', error);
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
    await s3.putObject({
      Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
      Key: s3Key,
      Body: imageBuffer,
      ContentType: 'image/png'
    }).promise();
    
    const finalImageUrl = await s3.getSignedUrlPromise('getObject', {
      Bucket: process.env.NUXT_AWS_S3_BUCKET_NAME,
      Key: s3Key,
      Expires: 3600 * 24 * 7
    });
    console.log('Generated final image URL:', finalImageUrl);
    
    // Deduct credits from user
    console.log('Deducting credits:', { userId, creditCost });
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
    console.log('Creating design generation record');
    const designGeneration = await prisma.userDesignGeneration.create({
      data: {
        userId,
        designTypeId,
        designSubtypeId,
        prompt,
        imageUrl: s3Key,
        creditCost,
        status: 'COMPLETED'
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
    return createResponse(500, { error: 'Internal server error' });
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