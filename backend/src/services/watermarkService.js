const { PDFDocument, StandardFonts, degrees, rgb } = require('pdf-lib');

const WATERMARK_TITLE = 'CONFIDENTIAL';
const SUFFIX = '_Watermarked';

/**
 * Formats a UTC timestamp the way the audit trail and UI do, so a watermarked copy
 * can be traced back to a single delivery moment.
 */
function formatStamp(date) {
  const d = date instanceof Date ? date : new Date(date);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/**
 * Builds the watermark text from the authenticated account only.
 *
 * Never receives a password, MFA secret, encryption key, QR token or storage path:
 * the caller passes the JWT-authenticated user document, and only its display name,
 * canonical User ID and the server clock are used.
 */
function buildWatermarkPayload({ user, now = new Date(), documentName = null }) {
  const stamp = formatStamp(now);
  const lines = [
    WATERMARK_TITLE,
    `Authorized User: ${user.name || user.email || 'Unknown'}`,
    `User ID: ${user.userId}`,
    `Downloaded: ${stamp}`,
  ];
  if (documentName) lines.push(`Document: ${documentName}`);
  return {
    title: WATERMARK_TITLE,
    lines,
    receiverUserId: user.userId,
    receiverName: user.name || user.email || 'Unknown',
    generatedAt: now.toISOString(),
    stamp,
  };
}

/**
 * Receiver-specific watermarked filename. The original name is preserved and the
 * type is kept; only a suffix is inserted.
 */
function watermarkedFileName(originalName, applied) {
  const base = String(originalName || 'document');
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  return applied ? `${stem}${SUFFIX}${ext}` : base;
}

function isPdf(buffer, mimeType, originalName) {
  return (
    mimeType === 'application/pdf' ||
    String(originalName || '').toLowerCase().endsWith('.pdf') ||
    (buffer.length > 4 && buffer.subarray(0, 5).toString('latin1') === '%PDF-')
  );
}

function isText(buffer, mimeType, originalName) {
  return (
    (typeof mimeType === 'string' && mimeType.startsWith('text/')) ||
    /\.(txt|md|csv|json|log)$/i.test(String(originalName || '')) ||
    // Extension-less payloads that decode cleanly as UTF-8 text.
    (!originalName && !mimeType && !buffer.subarray(0, 8).includes(Buffer.from([0x00])))
  );
}

/**
 * Diagonal repeating watermark plus a footer band on every page. Opacity is kept
 * low enough that the underlying text stays fully readable.
 */
async function applyPdfWatermark(buffer, payload) {
  const pdf = await PDFDocument.load(buffer, { updateMetadata: false });
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const pages = pdf.getPages();

  for (const page of pages) {
    const { width, height } = page.getSize();
    const diagonalText = `${payload.title} · ${payload.receiverUserId}`;

    const size = 34;
    const textWidth = font.widthOfTextAtSize(diagonalText, size);
    const stepX = textWidth + 120;
    const stepY = 150;
    const margin = 40;

    for (let y = -height; y < height * 2; y += stepY) {
      for (let x = -width; x < width * 2; x += stepX) {
        page.drawText(diagonalText, {
          x,
          y,
          size,
          font,
          color: rgb(0.85, 0.15, 0.25),
          opacity: 0.13,
          rotate: degrees(35),
        });
      }
    }

    // Top-left confidential block.
    const blockX = margin;
    let blockY = height - margin - 14;
    for (const line of payload.lines) {
      page.drawText(line, {
        x: blockX,
        y: blockY,
        size: line === payload.title ? 13 : 10,
        font: line === payload.title ? bold : font,
        color: rgb(0.6, 0.1, 0.18),
        opacity: line === payload.title ? 0.75 : 0.6,
      });
      blockY -= line === payload.title ? 16 : 13;
    }

    // Footer band with the delivery identity.
    page.drawRectangle({
      x: 0,
      y: 0,
      width,
      height: 26,
      color: rgb(0.75, 0.1, 0.2),
      opacity: 0.85,
    });
    page.drawText(
      `${payload.title} — ${payload.receiverName} (${payload.receiverUserId}) — ${payload.stamp}`,
      { x: margin, y: 9, size: 9, font, color: rgb(1, 1, 1), opacity: 1 }
    );
  }

  return Buffer.from(await pdf.save());
}

/**
 * Text documents get a real content watermark: a header banner above the original
 * body and a matching footer, so the mark is part of the bytes, not a filename.
 */
function applyTextWatermark(buffer, payload) {
  const body = buffer.toString('utf8');
  const rule = '='.repeat(72);
  const header = [
    rule,
    ...payload.lines.map((l) => (l === payload.title ? ` ${l} ` : ` ${l}`)),
    rule,
    '',
  ].join('\n');
  const footer = [
    '',
    rule,
    ` ${payload.title} copy issued to ${payload.receiverName} (${payload.receiverUserId}) at ${payload.stamp}.`,
    ' Unauthorised use is prohibited.',
    rule,
    '',
  ].join('\n');
  return Buffer.from(`${header}${body}${footer}`, 'utf8');
}

/**
 * Formats that cannot be watermarked safely without a native image/office stack are
 * reported explicitly instead of being silently passed off as watermarked.
 */
function unsupportedFormatHint(mimeType, originalName) {
  const mime = String(mimeType || '').toLowerCase();
  const name = String(originalName || '').toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|bmp|webp|tiff?)$/.test(name)) return 'image';
  if (mime.includes('officedocument') || /\.(docx?|xlsx?|pptx?)$/.test(name)) return 'office';
  if (/\.pdf$/i.test(name)) return 'pdf';
  return 'unsupported';
}

/**
 * Produces the watermarked copy for an already-authorized, already-decrypted buffer.
 *
 * The input buffer is never mutated: PDF output is a new document and text output
 * is a new buffer, so the stored encrypted original and its integrity metadata are
 * untouched.
 */
async function applyWatermark(buffer, { mimeType, originalName, payload }) {
  if (isPdf(buffer, mimeType, originalName)) {
    try {
      const out = await applyPdfWatermark(buffer, payload);
      return {
        buffer: out,
        applied: true,
        format: 'pdf',
        reason: null,
        filename: watermarkedFileName(originalName, true),
        mimeType: mimeType || 'application/pdf',
      };
    } catch (err) {
      // A PDF that pdf-lib cannot parse is reported, never silently delivered as
      // if it had been watermarked.
      return {
        buffer,
        applied: false,
        format: 'pdf',
        reason: `PDF_WATERMARK_FAILED: ${err.message}`,
        filename: watermarkedFileName(originalName, false),
        mimeType: mimeType || 'application/pdf',
      };
    }
  }

  if (isText(buffer, mimeType, originalName)) {
    return {
      buffer: applyTextWatermark(buffer, payload),
      applied: true,
      format: 'text',
      reason: null,
      filename: watermarkedFileName(originalName, true),
      mimeType: mimeType || 'text/plain',
    };
  }

  return {
    buffer,
    applied: false,
    format: unsupportedFormatHint(mimeType, originalName),
    reason: `WATERMARK_UNSUPPORTED_FORMAT: ${mimeType || 'unknown'} cannot be watermarked safely`,
    filename: watermarkedFileName(originalName, false),
    mimeType,
  };
}

module.exports = {
  WATERMARK_TITLE,
  buildWatermarkPayload,
  applyWatermark,
  watermarkedFileName,
  formatStamp,
};
