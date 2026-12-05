const mongoose = require('mongoose');

const aiSessionSchema = new mongoose.Schema(
  {
    packageId: { type: mongoose.Schema.Types.ObjectId, ref: 'DocumentPackage', required: true, index: true },
    receiverId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    collectionName: { type: String, required: true },
    status: { type: String, enum: ['ready', 'indexing', 'failed'], default: 'indexing' },
    // How the AI service actually read this document, so the UI can state it
    // instead of guessing: text layer, OCR of a scan, or a mixed document.
    indexedWith: {
      documentType: { type: String, default: null },
      usedOcr: { type: Boolean, default: false },
      ocrPages: { type: [Number], default: [] },
      chunkCount: { type: Number, default: 0 },
      pageCount: { type: Number, default: 0 },
      ocrConfidence: { type: Number, default: null },
    },
    lastUsedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

aiSessionSchema.index({ packageId: 1, receiverId: 1 }, { unique: true });

module.exports = mongoose.model('AiSession', aiSessionSchema);
