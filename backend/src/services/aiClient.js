const config = require('../config');
const { AppError, ERROR_CODES } = require('../utils/errors');
const { recordAudit } = require('./auditService');
const AiSession = require('../models/AiSession');
const AiMessage = require('../models/AiSessionMessage');

async function callAi(pathname, body, actorId, packageId) {
  const url = `${config.ai.baseUrl}${pathname}`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AI-Service-Secret': config.ai.sharedSecret,
      },
      body: JSON.stringify(body),
    });
  } catch {
    await recordAudit({
      packageId,
      actorId,
      eventType: 'AI_SERVICE_UNAVAILABLE',
      success: false,
      reason: ERROR_CODES.AI_SERVICE_UNAVAILABLE,
    });
    throw new AppError('Local AI service is unavailable', {
      statusCode: 503,
      errorCode: ERROR_CODES.AI_SERVICE_UNAVAILABLE,
    });
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data.detail && typeof data.detail === 'object' ? data.detail : data;
    const code = detail.errorCode || data.errorCode || ERROR_CODES.AI_SERVICE_UNAVAILABLE;
    const message = detail.message || data.message || 'Local AI request failed';
    await recordAudit({
      packageId,
      actorId,
      eventType: 'AI_PROCESSING_FAILED',
      success: false,
      reason: code,
    });
    throw new AppError(message, {
      statusCode: response.status >= 400 ? response.status : 502,
      errorCode: code,
    });
  }
  return data;
}

/**
 * Source references are built by the local AI service from the metadata stored
 * with each retrieved chunk. Only presentation fields survive here: no storage
 * path, key or raw chunk text is ever forwarded to the client.
 */
function sanitizeSources(sources) {
  if (!Array.isArray(sources)) return [];
  return sources
    .map((source) => ({
      documentId: source.documentId || null,
      fileName: source.fileName || null,
      pageNumber: Number.isFinite(source.pageNumber) ? source.pageNumber : null,
      chunkId: source.chunkId || null,
      section: source.section || null,
      sourceKind: source.sourceKind || null,
    }))
    .filter((source) => source.fileName || source.pageNumber);
}

async function indexDocument({ packageId, receiverId, filename, mimeType, contentBase64 }) {
  const collectionName = `pkg_${packageId}_${receiverId}`;
  let session = await AiSession.findOne({ packageId, receiverId });
  if (!session) {
    session = await AiSession.create({
      packageId,
      receiverId,
      collectionName,
      status: 'indexing',
    });
  } else {
    session.status = 'indexing';
    session.collectionName = collectionName;
    await session.save();
  }

  try {
    const result = await callAi(
      '/internal/index',
      {
        collection_name: collectionName,
        filename,
        mime_type: mimeType,
        content_base64: contentBase64,
        document_id: String(packageId),
      },
      receiverId,
      packageId
    );
    session.status = 'ready';
    session.lastUsedAt = new Date();
    // Recorded only after the AI service confirms the index was stored.
    session.indexedWith = {
      documentType: result.document_type || null,
      usedOcr: Boolean(result.used_ocr),
      ocrPages: Array.isArray(result.ocr_pages) ? result.ocr_pages : [],
      chunkCount: Number(result.chunk_count) || 0,
      pageCount: Number(result.page_count) || 0,
      ocrConfidence:
        typeof result.ocr_confidence === 'number' ? result.ocr_confidence : null,
    };
    await session.save();
    await recordAudit({
      packageId,
      actorId: receiverId,
      eventType: 'AI_INDEXED',
      success: true,
      metadata: {
        chunkCount: session.indexedWith.chunkCount,
        pageCount: session.indexedWith.pageCount,
        usedOcr: session.indexedWith.usedOcr,
      },
    });
    return session;
  } catch (err) {
    session.status = 'failed';
    await session.save();
    throw err;
  }
}

async function chat({ packageId, receiverId, question }) {
  const session = await AiSession.findOne({ packageId, receiverId });
  if (!session || session.status !== 'ready') {
    // A document that failed to index must not be reported as an outage: the
    // AI service is fine, this specific document has no usable index.
    throw new AppError(
      session ? 'This document could not be indexed for AI, so it cannot be asked yet' : 'Document is not indexed for AI yet',
      {
        statusCode: 400,
        errorCode: ERROR_CODES.DOCUMENT_NOT_INDEXED,
      }
    );
  }

  const data = await callAi(
    '/internal/chat',
    { collection_name: session.collectionName, question },
    receiverId,
    packageId
  );

  const message = await AiMessage.create({
    sessionId: session._id,
    question,
    answer: data.answer,
  });
  const sources = sanitizeSources(data.sources);
  session.lastUsedAt = new Date();
  await session.save();
  await recordAudit({
    packageId,
    actorId: receiverId,
    eventType: 'AI_CHAT',
    success: true,
    // Metadata only: page numbers and chunk ids, never document plaintext.
    metadata: {
      questionLength: String(question || '').length,
      sourceCount: sources.length,
      pages: sources.map((source) => source.pageNumber).filter(Boolean),
    },
  });
  return {
    answer: data.answer,
    grounded: Boolean(data.grounded),
    sources,
    messageId: message.id,
  };
}

async function summarize({ packageId, receiverId }) {
  const session = await AiSession.findOne({ packageId, receiverId });
  if (!session || session.status !== 'ready') {
    throw new AppError(
      session ? 'This document could not be indexed for AI, so it cannot be summarized' : 'Document is not indexed for AI yet',
      {
        statusCode: 400,
        errorCode: ERROR_CODES.DOCUMENT_NOT_INDEXED,
      }
    );
  }

  const data = await callAi(
    '/internal/summary',
    { collection_name: session.collectionName },
    receiverId,
    packageId
  );

  await recordAudit({
    packageId,
    actorId: receiverId,
    eventType: 'AI_SUMMARY',
    success: true,
    metadata: { sourceCount: sanitizeSources(data.sources).length },
  });
  return { summary: data.summary, sources: sanitizeSources(data.sources) };
}

module.exports = { indexDocument, chat, summarize };
