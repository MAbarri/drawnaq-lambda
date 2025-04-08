// AWS SDK is available in Lambda environment
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { Readable } = require('stream');
const sharp = require('sharp');
const { PrismaClient } = require('@prisma/client');

// Initialize AWS services
const s3 = new S3Client();
const prisma = new PrismaClient({
  // Optimize Prisma for Lambda
  log: ['error'],
  errorFormat: 'minimal'
});

// Helper function to create form data without external dependency
function createFormData(data) {
  const boundary = `----WebKitFormBoundary${Math.random().toString(36).substring(2)}`;
  const chunks = [];
  
  Object.entries(data).forEach(([key, value]) => {
    if (Buffer.isBuffer(value)) {
      // Handle file buffer
      chunks.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"; filename="image.png"\r\nContent-Type: image/png\r\n\r\n`)
      );
      chunks.push(value);
      chunks.push(Buffer.from('\r\n'));
    } else {
      // Handle text fields
      chunks.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`)
      );
    }
  });
  
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  
  return {
    buffer: Buffer.concat(chunks),
    boundary
  };
}

// AI Model configurations
const AI_MODELS = {
  OPENAI: {
    name: 'openai',
    generatePrompt: async (basePrompt, specifications, style, type) => {
      try {
        console.log('Generating optimized prompt with GPT-4');
        const response = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
          },
          body: JSON.stringify({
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
                
                Return ONLY the enhanced prompt text, without any explanations or additional text, make sure the prompt is about generating 1 single image`
              }
            ],
            temperature: 0.7,
            max_tokens: 500
          })
        });
        
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error?.message || 'Failed to generate prompt');
        }
        
        const enhancedPrompt = data.choices[0].message.content.trim();
        console.log('Generated enhanced prompt:', enhancedPrompt);
        return enhancedPrompt;
      } catch (error) {
        console.error('Error generating enhanced prompt:', error);
        throw new Error('Failed to generate enhanced prompt');
      }
    },
    generateImage: async (prompt, size = '1024x1024', n = 1) => {
      try {
        console.log('Generating image with OpenAI DALL-E 3');
        const response = await fetch('https://api.openai.com/v1/images/generations', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
          },
          body: JSON.stringify({
            model: 'dall-e-3',
            prompt,
            n,
            size,
          })
        });
        
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error?.message || 'Failed to generate image');
        }
        
        console.log('OpenAI image generation successful');
        return data.data.map(image => image.url);
      } catch (error) {
        console.error('Error generating image with OpenAI:', error);
        throw new Error('Failed to generate image with OpenAI');
      }
    },
    editImage: async (imageBuffer, prompt, size = '1024x1024', n = 1) => {
      try {
        console.log('Editing image with OpenAI DALL-E 2');
        
        // Convert image to RGBA PNG format
        console.log('Converting image to RGBA format');
        const processedImageBuffer = await sharp(imageBuffer)
          .ensureAlpha()
          .toFormat('png', { force: true })
          .toBuffer();
        
        console.log('Image converted successfully');
        
        // Create form data using our custom function
        const { buffer, boundary } = createFormData({
          image: processedImageBuffer,
          prompt,
          n: n.toString(),
          size,
          model: 'dall-e-2'
        });
        
        const response = await fetch('https://api.openai.com/v1/images/edits', {
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
          },
          body: buffer
        });
        
        const data = await response.json();
        if (!response.ok) {
          console.error('OpenAI API error:', data.error);
          throw new Error(data.error?.message || 'Failed to edit image');
        }
        
        console.log('OpenAI image edit successful');
        return data.data.map(image => image.url);
      } catch (error) {
        console.error('Error editing image with OpenAI:', error);
        throw new Error('Failed to edit image with OpenAI');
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
        generatedImageUrls = await model.editImage(fileBuffer, enhancedPrompt);
      } catch (error) {
        console.error('Error processing reference image:', error);
        throw new Error('Failed to process reference image');
      }
    } else {
      // Generate new image without reference
      console.log('Generating image with enhanced prompt');
      generatedImageUrls = await model.generateImage(enhancedPrompt);
    }
    
    if (!generatedImageUrls || generatedImageUrls.length === 0) {
      console.error('Failed to generate image');
      return createResponse(500, { error: 'Failed to generate image' });
    }
    
    // Download the generated image and upload to S3
    const generatedImageUrl = generatedImageUrls[0];
    console.log('Downloading generated image:', generatedImageUrl);
    const imageResponse = await fetch(generatedImageUrl);
    const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());
    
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
        prompt: enhancedPrompt,
        metadata: {
          prompt: enhancedPrompt,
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
      prompt: enhancedPrompt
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