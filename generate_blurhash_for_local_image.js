const fs = require('fs');
const path = require('path');
const { encode } = require('blurhash');
const sharp = require('sharp');
require('dotenv').config();

// Supported image file extensions
const SUPPORTED_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.tiff', '.tif'];

function getImageFilesFromDirectory(directoryPath) {
  if (!fs.existsSync(directoryPath)) {
    throw new Error(`Directory not found: ${directoryPath}`);
  }

  const files = fs.readdirSync(directoryPath);
  const imageFiles = files.filter(file => {
    const ext = path.extname(file).toLowerCase();
    return SUPPORTED_EXTENSIONS.includes(ext);
  });

  return imageFiles;
}

async function getBlurHashFromLocalImage(imagePath) {
  try {
    const image = await sharp(imagePath).raw().ensureAlpha().resize(32, 32, { fit: 'inside' }).toBuffer({ resolveWithObject: true });
    const { data, info } = image;
    return encode(new Uint8ClampedArray(data), info.width, info.height, 4, 4);
  } catch (error) {
    console.error(`Error processing image ${imagePath}:`, error.message);
    return null;
  }
}

async function processLocalImages(imageDirectory, outputFile) {
  const imageNames = getImageFilesFromDirectory(imageDirectory);
  const results = {};
  
  console.log(`Found ${imageNames.length} image files in directory: ${imageDirectory}`);
  console.log('Supported files:', imageNames.join(', '));
  console.log('---');
  
  for (const imageName of imageNames) {
    const imagePath = path.join(imageDirectory, imageName);
    
    console.log(`Processing: ${imageName}`);
    const blurhash = await getBlurHashFromLocalImage(imagePath);
    
    if (blurhash) {
      results[imageName] = { blurhash };
      console.log(`✓ Generated blurhash for ${imageName}: ${blurhash}`);
    } else {
      results[imageName] = { error: 'Failed to generate blurhash' };
      console.log(`✗ Failed to generate blurhash for ${imageName}`);
    }
  }
  
  // Write results to JSON file
  fs.writeFileSync(outputFile, JSON.stringify(results, null, 2));
  console.log(`\nResults saved to: ${outputFile}`);
  
  return results;
}

async function main() {
  // Configuration - update these values as needed
  const imageDirectory = './images_to_hash'; // Directory containing the images
  const outputFile = './blurhash_results.json';
  
  // Create output directory if it doesn't exist
  const outputDir = path.dirname(outputFile);
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }
  
  console.log(`Scanning directory: ${imageDirectory}`);
  console.log(`Output will be saved to: ${outputFile}\n`);
  
  try {
    const results = await processLocalImages(imageDirectory, outputFile);
    
    // Print summary
    const successful = Object.values(results).filter(r => r.blurhash).length;
    const failed = Object.values(results).filter(r => r.error).length;
    
    console.log(`\n=== Summary ===`);
    console.log(`Successfully processed: ${successful} images`);
    console.log(`Failed: ${failed} images`);
    console.log(`Total: ${Object.keys(results).length} images`);
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Script failed:', err);
  process.exit(1);
}); 