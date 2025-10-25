# Generation ID Reference Feature

## Overview
This feature allows users to use a previously generated image (identified by its generation ID) as a reference for creating new images. This enables users to build upon their previous generations and create variations or improvements.

## How it Works

### API Changes
The `/api/generate` endpoint now accepts an optional `generationId` parameter:

```json
{
  "userId": "user123",
  "designTypeId": "type456",
  "designSubtypeId": "subtype789",
  "tags": ["tag1", "tag2"],
  "specifications": "Custom specifications",
  "generationId": "gen123"  // NEW: Reference to a previous generation
}
```

### Database Schema Changes
Added new fields to the `DesignGeneration` model:
- `referenceGenerationId`: String? - ID of the generation used as reference
- `referenceGeneration`: DesignGeneration? - Relation to the reference generation
- `referencedBy`: DesignGeneration[] - Generations that use this one as reference

### Validation
The system validates that:
1. The reference generation exists
2. The reference generation belongs to the same user
3. The reference generation is completed (status: 'COMPLETED')

### Processing Flow
1. When a `generationId` is provided, the system fetches the reference generation
2. Downloads the reference image from S3
3. Uses the reference image as input to the AI model for editing
4. Generates a new image based on the reference

## Usage Examples

### Frontend Integration
```javascript
// Use a previous generation as reference
const response = await fetch('/api/generate', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    userId: 'user123',
    designTypeId: 'type456',
    specifications: 'Make it more colorful',
    generationId: 'gen_abc123'  // Reference to previous generation
  })
});
```

### Error Handling
The API returns appropriate error messages:
- `404`: Reference generation not found
- `403`: You can only use your own generations as reference
- `400`: Reference generation must be completed

## Benefits
1. **Iterative Design**: Users can build upon previous generations
2. **Consistency**: Maintain visual consistency across related designs
3. **Experimentation**: Try different variations of successful designs
4. **User Experience**: Seamless workflow for design iteration

## Implementation Notes
- The feature is backward compatible - existing API calls without `generationId` work unchanged
- Reference generation takes priority over uploaded images when both are provided
- The system maintains the same credit cost structure regardless of reference type
