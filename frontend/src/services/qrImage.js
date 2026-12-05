import jsQR from 'jsqr';

/**
 * Decoding a QR code from an image already stored on the receiver's device.
 *
 * The image is read and decoded entirely in the browser: only the QR token is
 * ever extracted and sent to the existing validation API. No image bytes are
 * uploaded, and a decoded image grants no access on its own — the backend stays
 * the final authority for receiver authorization, geofence, expiry, revocation,
 * one-time use and integrity.
 */

const SUPPORTED_TYPES = /^image\/(png|jpe?g|gif|webp|bmp|avif|svg\+xml|heic|heif)$/i;

export const INVALID_QR_IMAGE = 'INVALID_QR_IMAGE';

export class QrImageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QrImageError';
    this.errorCode = INVALID_QR_IMAGE;
  }
}

/**
 * Largest edge used for decoding. Phone photos can be 4000px wide, which costs
 * memory and slows detection without improving the result.
 */
const MAX_EDGE = 1600;

function loadBitmap(file) {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(file).catch(() => loadImageElement(file));
  }
  return loadImageElement(file);
}

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new QrImageError('That file could not be read as an image.'));
    };
    image.src = url;
  });
}

/** Decode from raw pixel data. Uses the browser's native detector when present. */
export async function decodeQrFromImageData(imageData) {
  const { data, width, height } = imageData;

  if (typeof BarcodeDetector === 'function') {
    try {
      const detector = new BarcodeDetector({ formats: ['qr_code'] });
      const codes = await detector.detect(imageData);
      const value = codes?.[0]?.rawValue;
      if (value) return value;
    } catch {
      // Fall through to jsQR: unsupported format or no native detector.
    }
  }

  const code = jsQR(data, width, height, { inversionAttempts: 'attemptBoth' });
  return code?.data ? code.data : null;
}

/**
 * Decode the QR code inside a user-selected image file.
 * @returns {Promise<{ payload: string, previewUrl: string, width: number, height: number, detector: string }>}
 * @throws {QrImageError} with errorCode INVALID_QR_IMAGE
 */
export async function decodeQrFromImageFile(file) {
  if (!file) throw new QrImageError('No image was selected.');

  const looksLikeImage = typeof file.type === 'string' ? SUPPORTED_TYPES.test(file.type) : false;
  if (!looksLikeImage && !/\.(png|jpe?g|gif|webp|bmp|avif|heic|heif)$/i.test(file.name || '')) {
    throw new QrImageError('Choose an image file such as PNG, JPEG, WEBP or HEIC.');
  }

  let source;
  try {
    source = await loadBitmap(file);
  } catch (err) {
    if (err instanceof QrImageError) throw err;
    throw new QrImageError('That file could not be read as an image.');
  }

  try {
    const naturalWidth = source.width || 0;
    const naturalHeight = source.height || 0;
    if (!naturalWidth || !naturalHeight) {
      throw new QrImageError('That image has no readable content.');
    }

    const scale = Math.min(1, MAX_EDGE / Math.max(naturalWidth, naturalHeight));
    const width = Math.max(1, Math.round(naturalWidth * scale));
    const height = Math.max(1, Math.round(naturalHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);

    const payload = await decodeQrFromImageData(imageData);
    if (!payload) {
      throw new QrImageError('No QR code found in that image.');
    }

    // Preview is a local object URL of the chosen picture, never uploaded.
    const previewUrl = URL.createObjectURL(file);
    return {
      payload,
      previewUrl,
      width: naturalWidth,
      height: naturalHeight,
      detector: typeof BarcodeDetector === 'function' ? 'BarcodeDetector' : 'jsQR',
    };
  } finally {
    if (typeof source.close === 'function') source.close();
  }
}