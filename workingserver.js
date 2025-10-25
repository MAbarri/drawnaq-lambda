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
const { AzureOpenAI, toFile } = require('openai');
const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const os = require('os');

// Initialize Express app
const app = express();
const port = process.env.PORT || 3500;

// Initialize AWS services, AzureOpenAI, and Prisma
const prisma = new PrismaClient();

// Load AppConfig from DB at startup
let appConfig = null;
async function loadAppConfig() {
    if (!appConfig) {
        appConfig = await prisma.appConfig.findFirst();
        if (!appConfig) throw new Error('AppConfig not found in database');
    }
    return appConfig;
}

// Helper to get initialized S3 and AzureOpenAI clients using config
let s3 = null;
let openaiText = null;
let openaiImage = null;
async function getClients() {
    const config = await loadAppConfig();
    if (!s3) {
        s3 = new S3Client({
            region: config.awsRegion,
            credentials: {
                accessKeyId: config.awsAccessKeyId,
                secretAccessKey: config.awsSecretAccessKey,
            }
        });
    }
    if (!openaiText || !openaiImage) {
        // ===== TEXT CLIENT (Responses API) =====
        const apiKey = "CgCCNbR2UkUvataw8CIwDwX3CHgIdVRVeCkCyWj3fxdEskeCMAPmJQQJ99BHACHYHv6XJ3w3AAAAACOGVupM";

        const apiVersion = "2024-04-01-preview";
        const endpoint = "https://abarr-meaci5iy-eastus2.cognitiveservices.azure.com";

        const textModelName = "gpt-5-nano";
        const textDeployment = "gpt-5-nano";
        const textModelOptions = { endpoint, apiKey, modelName: textModelName, deployment: textDeployment, apiVersion }

        const imageApiVersion = "2025-04-01-preview";
        const imageEndpoint = "https://abarr-meaci5iy-eastus2.cognitiveservices.azure.com/";
        const imageDeployment = "gpt-image-1";


        openaiText = new AzureOpenAI(textModelOptions);

        // ===== IMAGE CLIENT (Image GPT deployment) =====
        openaiImage = { endpoint: imageEndpoint, deployment: imageDeployment, apiVersion: imageApiVersion, subscriptionKey: apiKey };

        // openai = new AzureOpenAI({
        //   apiKey: config.openaiApiKey,
        // });
    }
    return { s3, openaiText, openaiImage, config };
}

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
    return {
        filePath: tempFilePath, cleanup: async () => {
            try {
                await fs.unlink(tempFilePath);
                await fs.rmdir(tempDir);
            } catch (error) {
                console.error('Error cleaning up temp file:', error);
            }
        }
    };
}

const AI_MODELS = {
    OPENAI: {
        name: 'openai',
        generatePrompt: async (basePrompt, subtypePrompt, tagPrompts, specifications) => {
            try {
                const { openaiText, config } = await getClients();
                const systemPrompt = config.systemPrompt;
                let userPrompt = config.userPrompt;
                userPrompt = userPrompt
                    .replace('{basePrompt}', basePrompt)
                    .replace('{subtypePrompt}', subtypePrompt)
                    .replace('{tagPrompts}', tagPrompts)
                    .replace('{specifications}', specifications || 'None');
                const response = await openaiText.chat.completions.create({
                    model: "gpt-5-nano",
                    messages: [
                        { role: "system", content: systemPrompt },
                        { role: "user", content: userPrompt }
                    ]
                });
                const enhancedPrompt = response.choices[0].message.content.trim();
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
                    const { openaiImage } = await getClients();
                    const response = await openaiImage.images.generate({
                        model: 'dall-e-3',
                        prompt,
                        n,
                        size,
                    });
                    return response.data.map(image => image.url);
                } catch (error) {
                    lastError = error;
                    if (attempt < maxRetries) {
                        const delay = Math.pow(2, attempt) * 1000;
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
                    const { openaiImage } = await getClients();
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

                    // Convert to AzureOpenAI-compatible file object
                    const file = await toFile(await fs.readFile(tempFile.filePath), 'image.png');

                    console.log('Calling AzureOpenAI edit image API');
                    const response = await openaiImage.images.edit({
                        image: file,
                        prompt,
                        n,
                        size,
                        model: 'dall-e-2',
                    });

                    console.log('AzureOpenAI image edit successful', response);
                    return response.data.map(image => image.url);
                } catch (error) {
                    lastError = error;
                    if (attempt < maxRetries) {
                        const delay = 10 * 1000;
                        await sleep(delay);
                    }
                } finally {
                    if (tempFile) {
                        await tempFile.cleanup();
                    }
                }
            }
            throw new Error(`Failed to edit image after ${maxRetries} attempts: ${lastError.message}`);
        },
        editImagesWithGPT: async (imageBuffers, prompt, maxRetries = 3) => {
            let lastError;
            let tempFiles = [];

            for (let attempt = 1; attempt <= maxRetries; attempt++) {
                try {
                    const { s3, config, openaiImage } = await getClients();
                    console.log(`Editing images with GPT-Image-1 (Attempt ${attempt}/${maxRetries})`);
                    console.log('prompt', prompt);

                    // Azure OpenAI configuration from getClients
                    const { endpoint, deployment, apiVersion, subscriptionKey } = openaiImage;

                    let response;

                    if (!imageBuffers) {
                        // Image generation
                        console.log('Calling Azure OpenAI GPT-Image-1 Generation API');

                        const generationsPath = `openai/deployments/${deployment}/images/generations`;
                        const params = `?api-version=${apiVersion}`;
                        const generationsUrl = `${endpoint}${generationsPath}${params}`;

                        const generationBody = {
                            prompt,
                            n: 1,
                            size: "1024x1024",
                            quality: "medium",
                            output_format: "png"
                        };

                        console.log('generationsUrl', generationsUrl)
                        console.log('generationBody', generationBody)
                        console.log('subscriptionKey', subscriptionKey)
                        console.log('headers', {
                            'Api-Key': subscriptionKey,
                            'Content-Type': 'application/json'
                        })
                        response = await axios.post(generationsUrl, generationBody, {
                            headers: {
                                'Api-Key': subscriptionKey,
                                'Content-Type': 'application/json'
                            }
                        });

                        console.log('Azure OpenAI GPT-Image-1 generation successful');
                    } else {
                        // Image editing
                        console.log('Calling Azure OpenAI GPT-Image-1 Edit API');

                        const editsPath = `openai/deployments/${deployment}/images/edits`;
                        const params = `?api-version=${apiVersion}`;
                        const editsUrl = `${endpoint}${editsPath}${params}`;

                        // Convert buffer to temporary file
                        const tempFile = await saveBufferToTemp(imageBuffers[0]);
                        tempFiles.push(tempFile);

                        const FormData = require('form-data');
                        const formData = new FormData();
                        formData.append("prompt", prompt);
                        formData.append("n", "1");
                        formData.append("size", "1024x1024");
                        formData.append("quality", "medium");
                        formData.append("image", fsSync.createReadStream(tempFile.filePath), "image.png");


                        console.log('editsUrl', editsUrl)
                        console.log('formData', formData)
                        console.log('subscriptionKey', subscriptionKey)
                        console.log('headers', {
                            'Api-Key': subscriptionKey,
                            ...formData.getHeaders()
                        })

                        response = await axios.post(editsUrl, formData, {
                            headers: {
                                'Api-Key': subscriptionKey,
                                ...formData.getHeaders()
                            }
                        });

                        console.log('Azure OpenAI GPT-Image-1 edit successful');
                    }

                    // Convert base64 to buffer
                    const imageBuffer = Buffer.from(response.data.data[0].b64_json, 'base64');

                    // Save the buffer to a temporary file
                    const resultTempFile = await saveBufferToTemp(imageBuffer);

                    // Get URL for the result (using S3)
                    const s3Key = `temp/gpt-image-1/${Date.now()}.png`;
                    const putCommand = new PutObjectCommand({
                        Bucket: config.s3BucketName,
                        Key: s3Key,
                        Body: imageBuffer,
                        ContentType: 'image/png'
                    });
                    await s3.send(putCommand);

                    // Get a signed URL
                    const getCommand = new GetObjectCommand({
                        Bucket: config.s3BucketName,
                        Key: s3Key
                    });
                    const url = await getSignedUrl(s3, getCommand, { expiresIn: 3600 });

                    await resultTempFile.cleanup();

                    return {
                        buffer: imageBuffer,
                        url
                    };

                } catch (error) {
                    console.error('Azure OpenAI API Error:', error.response?.data || error.message);
                    lastError = error;
                    if (attempt < maxRetries) {
                        const delay = Math.pow(2, attempt) * 1000;
                        await sleep(delay);
                    }
                } finally {
                    for (const tempFile of tempFiles) {
                        await tempFile.cleanup();
                    }
                    tempFiles = [];
                }
            }

            throw new Error(`Failed to edit images after ${maxRetries} attempts: ${lastError.message}`);
        }
    }
};

// Background job processing function
async function processGenerationJob(jobId) {
    try {
        // Get the job details
        const job = await prisma.designGeneration.findUnique({
            where: { id: jobId },
            include: {
                user: true,
                designType: true,
                designSubType: true,
                tags: true,
                userUpload: true,
                referenceGeneration: true
            }
        });

        if (!job) {
            throw new Error('Job not found');
        }

        // Update status to processing
        await prisma.designGeneration.update({
            where: { id: jobId },
            data: { status: 'PROCESSING' }
        });

        // Build the prompt
        let basePrompt = job.designType.prompt || '';

        let subtypePrompt = job.designSubType.prompt || '';

        let tagPrompts = job.tags.map(tag => tag.prompt || '').join('.\n');


        // Prepare style elements
        const styleElements = job.tags.length > 0
            ? job.tags.map(tag => tag.title).join(', ')
            : '';

        // Generate enhanced prompt using GPT-4
        const model = AI_MODELS.OPENAI;
        console.log('Generating enhanced prompt');
        const enhancedPrompt = await model.generatePrompt(
            basePrompt,
            subtypePrompt,
            tagPrompts,
            job.metadata.specifications
        );

        // Update job with the enhanced prompt
        await prisma.designGeneration.update({
            where: { id: jobId },
            data: {
                prompt: enhancedPrompt,
                metadata: {
                    ...job.metadata,
                    prompt: enhancedPrompt
                }
            }
        });

        let generatedImageUrls;
        console.log('job', job)
        // Check if we have a reference generation to use
        if (job.referenceGenerationId) {
            try {
                console.log('Processing reference generation:', job.referenceGenerationId);
                const referenceGeneration = await prisma.designGeneration.findUnique({
                    where: { id: job.referenceGenerationId }
                });

                if (!referenceGeneration || referenceGeneration.status !== 'COMPLETED') {
                    throw new Error('Reference generation not found or not completed');
                }

                // Download the reference image from S3
                const { s3, config } = await getClients();
                const getCommand = new GetObjectCommand({
                    Bucket: config.s3BucketName,
                    Key: referenceGeneration.resultImage
                });
                const s3Object = await s3.send(getCommand);
                
                // Convert stream to buffer
                const chunks = [];
                for await (const chunk of s3Object.Body) {
                    chunks.push(chunk);
                }
                const fileBuffer = Buffer.concat(chunks);
                
                // Generate image using the reference
                console.log('Editing images with GPT-Image-1 using reference generation');
                const result = await model.editImagesWithGPT([fileBuffer], enhancedPrompt);
                generatedImageUrls = [result.url];
            } catch (error) {
                console.error('Error processing reference generation:', error);
                await prisma.designGeneration.update({
                    where: { id: jobId },
                    data: {
                        status: 'FAILED',
                        metadata: {
                            ...job.metadata,
                            error: error.message
                        }
                    }
                });
                return;
            }
        } else if (job.userUploadId) {
            try {
                console.log('Processing reference image from upload:', job.userUpload.fileUrl);
                const { s3, config } = await getClients();
                const getCommand = new GetObjectCommand({
                    Bucket: config.s3BucketName,
                    Key: job.userUpload.fileUrl
                });
                const s3Object = await s3.send(getCommand);
                // Convert stream to buffer
                const chunks = [];
                for await (const chunk of s3Object.Body) {
                    chunks.push(chunk);
                }
                const fileBuffer = Buffer.concat(chunks);
                // Generate image using the new editImagesWithGPT function
                console.log('Editing images with GPT-Image-1');
                const result = await model.editImagesWithGPT([fileBuffer], enhancedPrompt);
                generatedImageUrls = [result.url];
            } catch (error) {
                console.error('Error processing reference image:', error);
                await prisma.designGeneration.update({
                    where: { id: jobId },
                    data: {
                        status: 'FAILED',
                        metadata: {
                            ...job.metadata,
                            error: error.message
                        }
                    }
                });
                return;
            }
        } else {
            // Generate new image without reference
            console.log('Generating image with enhanced prompt');
            generatedImageUrls = await model.generateImage(enhancedPrompt);
        }

        if (!generatedImageUrls || generatedImageUrls.length === 0) {
            throw new Error('Failed to generate image');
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
        const { s3, config } = await getClients();
        const s3Key = `users/generations/${job.userId}/${Date.now()}-generated.png`;
        const thumbnailKey = s3Key.replace('.png', '_thumbnail.png');
        // Upload original image
        const putCommand = new PutObjectCommand({
            Bucket: config.s3BucketName,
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
            Bucket: config.s3BucketName,
            Key: s3Key
        });
        // Generate direct public URL for thumbnail
        const thumbnailUrl = `https://drawnaq-thumbnails.s3.${config.awsRegion}.amazonaws.com/${thumbnailKey}`;
        // Get signed URL for original image
        const finalImageUrl = await getSignedUrl(s3, getUrlCommand, { expiresIn: 3600 * 24 * 7 });
        // Update the job with success status and results
        await prisma.designGeneration.update({
            where: { id: jobId },
            data: {
                status: 'COMPLETED',
                resultImage: s3Key,
                metadata: {
                    ...job.metadata,
                    thumbnailImage: thumbnailKey,
                    thumbnailUrl: thumbnailUrl,
                    fileSizes: {
                        original: parseFloat(originalSizeInMB),
                        thumbnail: parseFloat(thumbnailSizeInMB)
                    }
                }
            }
        });

    } catch (error) {
        console.error('Error processing job:', error);
        // Update job with error status
        await prisma.designGeneration.update({
            where: { id: jobId },
            data: {
                status: 'FAILED',
                metadata: {
                    ...job.metadata,
                    error: error.message
                }
            }
        });
    }
}

// Job status check endpoint
app.get('/api/jobs/:jobId', async (req, res) => {
    try {
        const { jobId } = req.params;

        const job = await prisma.designGeneration.findUnique({
            where: { id: jobId }
        });

        if (!job) {
            return res.status(404).json({ error: 'Job not found' });
        }

        // If job is completed, include the URLs
        if (job.status === 'COMPLETED') {
            const { s3, config } = await getClients();
            const getUrlCommand = new GetObjectCommand({
                Bucket: config.s3BucketName,
                Key: job.resultImage
            });
            const imageUrl = await getSignedUrl(s3, getUrlCommand, { expiresIn: 3600 * 24 * 7 });

            return res.json({
                status: job.status,
                imageUrl,
                thumbnailUrl: job.metadata.thumbnailUrl,
                imageKey: job.resultImage,
                thumbnailKey: job.metadata.thumbnailImage,
                prompt: job.prompt
            });
        }

        // For other statuses, just return the status and any error
        return res.json({
            status: job.status,
            error: job.metadata?.error
        });

    } catch (error) {
        console.error('Error checking job status:', error);
        return res.status(500).json({ error: 'Failed to check job status' });
    }
});

// Modified generation endpoint to start a job
app.post('/api/generate', async (req, res) => {
    try {
        const { userId, designTypeId, designSubtypeId, tags, specifications, uploadId, generationId } = req.body;
        console.log('Received request:', { userId, designTypeId, designSubtypeId, tags, specifications, uploadId, generationId });

        if (!userId) {
            return res.status(400).json({ error: 'Missing userId parameter' });
        }

        // Load user and verify credit balance
        const user = await prisma.user.findUnique({
            where: { id: userId }
        });

        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        // Get design type, subtype, and tags to calculate credit cost
        const [designType, designSubType, selectedTags] = await Promise.all([
            prisma.designType.findUnique({
                where: { id: designTypeId }
            }),
            designSubtypeId ? prisma.designSubType.findUnique({
                where: { id: designSubtypeId }
            }) : null,
            tags && tags.length > 0 ? prisma.designTag.findMany({
                where: { id: { in: tags } }
            }) : []
        ]);

        if (!designType) {
            return res.status(404).json({ error: 'Design type not found' });
        }

        // Validate generationId if provided
        if (generationId) {
            const referenceGeneration = await prisma.designGeneration.findUnique({
                where: { id: generationId },
                include: { user: true }
            });

            if (!referenceGeneration) {
                return res.status(404).json({ error: 'Reference generation not found' });
            }

            // Check if the generation belongs to the same user
            if (referenceGeneration.userId !== userId) {
                return res.status(403).json({ error: 'You can only use your own generations as reference' });
            }

            // Check if the generation is completed
            if (referenceGeneration.status !== 'COMPLETED') {
                return res.status(400).json({ error: 'Reference generation must be completed' });
            }
        }

        // Calculate credit cost and check balance
        let creditCost = designType.creditPrice || 1;

        // Add subtype cost if provided
        if (designSubType) {
            creditCost += designSubType.creditPrice || 1;
        }

        // Add tag costs if provided
        for (const tag of selectedTags) {
            creditCost += tag.creditPrice || 1;
        }

        const userCredits = user.credits || 0;
        if (userCredits < creditCost) {
            return res.status(400).json({ error: 'Insufficient credits' });
        }

        // Deduct credits from user
        await prisma.user.update({
            where: { id: userId },
            data: {
                credits: userCredits - creditCost
            }
        });

        // Create initial job record
        const job = await prisma.designGeneration.create({
            data: {
                userId,
                designTypeId,
                designSubTypeId: designSubtypeId,
                creditUsed: creditCost,
                creditCost: creditCost,
                status: 'PENDING',
                resultImage: 'pending',
                prompt: 'Generating prompt...',
                tags: tags && tags.length > 0 ? { connect: tags.map(id => ({ id })) } : undefined,
                metadata: {
                    specifications,
                },
                ...(uploadId && {
                    userUploadId: uploadId,
                }),
                ...(generationId && {
                    referenceGenerationId: generationId,
                })
            }
        });

        // Start the background processing
        processGenerationJob(job.id).catch(error => {
            console.error('Error in background job:', error);
        });

        // Return immediately with the job ID
        return res.status(202).json({
            success: true,
            message: 'Generation job started',
            jobId: job.id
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

// DEVELOPMENT SERVER
if (require.main === module) {
    app.listen(port, () => {
        console.log(`Server running on port ${port}`);
    });
}
// PRODUCTION SERVER
// if (require.main === module) {
//     app.listen(port, '0.0.0.0', () => {
//         console.log(`Server running on port ${port}`);
//     });
// }

module.exports = {
    prisma,
    AI_MODELS,
    getClients,
    loadAppConfig
}; 