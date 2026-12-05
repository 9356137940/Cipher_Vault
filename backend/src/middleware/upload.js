const multer = require('multer');
const config = require('../config');
const { AppError, ERROR_CODES } = require('../utils/errors');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.storage.maxUploadBytes, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!config.storage.allowedMimeTypes.includes(file.mimetype)) {
      return cb(
        new AppError('Unsupported file type', {
          statusCode: 400,
          errorCode: ERROR_CODES.UPLOAD_INVALID,
        })
      );
    }
    cb(null, true);
  },
});

module.exports = { upload };
