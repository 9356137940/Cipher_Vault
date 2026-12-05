const mongoose = require('mongoose');

const PACKAGE_STATUS = ['ACTIVE', 'EXPIRED', 'REDEEMED', 'REVOKED', 'INVALID'];

const documentPackageSchema = new mongoose.Schema(
  {
    senderId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    originalName: { type: String, required: true },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true },
    encryptedPayloadLocation: { type: String, required: true },
    wrappedKey: { type: String, required: true },
    iv: { type: String, required: true },
    authTag: { type: String, required: true },
    sha256: { type: String, required: true },
    hmac: { type: String, required: true },
    compressed: { type: Boolean, default: true },
    accessPolicyId: { type: mongoose.Schema.Types.ObjectId, ref: 'AccessPolicy', default: null },
    status: { type: String, enum: PACKAGE_STATUS, default: 'ACTIVE', index: true },
    qrTokenHash: { type: String, required: true, unique: true, index: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model('DocumentPackage', documentPackageSchema);
module.exports.PACKAGE_STATUS = PACKAGE_STATUS;
