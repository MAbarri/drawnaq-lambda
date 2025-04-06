# Design Generation Lambda Function

This AWS Lambda function handles the generation of designs using AI models. It's triggered by an API call and performs the following tasks:

1. Verifies the user's credit balance
2. Calculates the credit cost based on the selected design type
3. Processes any uploaded reference images
4. Generates the design using the configured AI model
5. Uploads the generated image to S3
6. Creates a record in the database
7. Deducts credits from the user's balance

## Prerequisites

- AWS Account with Lambda, API Gateway, and S3 access
- PostgreSQL database (for Prisma)
- OpenAI API key (for DALL-E image generation)

## Environment Variables

The following environment variables need to be set in the Lambda function:

```
DATABASE_URL=postgresql://username:password@host:port/database
AWS_S3_BUCKET_NAME=your-bucket-name
OPENAI_API_KEY=your-openai-api-key
```

## Deployment Instructions

1. Install dependencies:
   ```
   npm install
   ```

2. Generate Prisma client:
   ```
   npx prisma generate
   ```

3. Build the deployment package:
   ```
   npm run build
   ```

4. Upload the `function.zip` file to AWS Lambda

5. Configure the Lambda function:
   - Runtime: Node.js 18.x
   - Handler: src/index.handler
   - Memory: 1024 MB (recommended)
   - Timeout: 30 seconds (adjust based on your needs)
   - Environment variables: Set as listed above

6. Set up an API Gateway trigger:
   - Create a new REST API
   - Create a POST method
   - Enable CORS if needed
   - Deploy the API

## API Request Format

The Lambda function expects a JSON payload with the following structure:

```json
{
  "userId": "user-uuid",
  "designTypeId": "design-type-uuid",
  "designSubtypeId": "design-subtype-uuid", // Optional
  "tags": ["tag-uuid-1", "tag-uuid-2"], // Optional
  "specifications": "Additional design specifications", // Optional
  "uploadedFileKey": "users/uploads/user-id/filename.jpg" // Optional, S3 key of the uploaded file
}
```

## API Response Format

The Lambda function returns a JSON response with the following structure:

```json
{
  "success": true,
  "designGenerationId": "generation-uuid",
  "imageUrl": "https://presigned-url-to-generated-image",
  "imageKey": "users/generations/user-id/timestamp-generated.png",
  "prompt": "The prompt used to generate the image"
}
```

## File Handling

The Lambda function works with S3 file keys rather than presigned URLs:

1. When a user uploads a file, the platform should store the S3 key in the database, not the presigned URL
2. When calling this Lambda function, pass the S3 key in the `uploadedFileKey` parameter
3. The Lambda function will use the key to access the file directly from S3
4. The generated image will be stored in S3 with a key in the format `users/generations/{userId}/{timestamp}-generated.png`
5. The response includes both a presigned URL (for immediate use) and the S3 key (for future reference)

## Error Handling

The Lambda function returns appropriate error messages with HTTP status codes:

- 400: Bad Request (missing parameters, insufficient credits)
- 404: Not Found (user, design type, or subtype not found)
- 500: Internal Server Error

## Adding New AI Models

To add support for additional AI models:

1. Add a new entry to the `AI_MODELS` object in `src/index.js`
2. Implement the `generateImage` function for the new model
3. Update the model selection logic in the handler function

## License

ISC 