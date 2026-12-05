const logger = require('../utils/logger');
const { AppError, ERROR_CODES } = require('../utils/errors');
const { fail } = require('../utils/response');

function notFoundHandler(req, res) {
  return fail(res, {
    message: 'Resource not found',
    errorCode: ERROR_CODES.NOT_FOUND,
    statusCode: 404,
    requestId: req.requestId,
  });
}

function errorHandler(err, req, res, _next) {
  const requestId = req.requestId;

  if (err instanceof AppError) {
    logger.warn('Operational error', {
      requestId,
      errorCode: err.errorCode,
      message: err.message,
      path: req.path,
    });
    return fail(res, {
      message: err.message,
      errorCode: err.errorCode,
      statusCode: err.statusCode,
      requestId,
      details: err.details,
    });
  }

  if (err.name === 'ValidationError') {
    // Surface which field failed without echoing the submitted value.
    const details = Object.values(err.errors || {}).map((e) => ({
      path: e.path,
      location: 'body',
      type: e.kind || 'invalid',
      msg: `${e.path} did not pass server-side validation`,
    }));
    return fail(res, {
      message: details.length
        ? `Validation failed: ${details.map((d) => d.msg).join('; ')}`
        : 'Validation failed',
      errorCode: ERROR_CODES.VALIDATION_ERROR,
      statusCode: 400,
      requestId,
      details,
    });
  }

  if (err.name === 'MulterError') {
    return fail(res, {
      message: 'Upload failed',
      errorCode: ERROR_CODES.UPLOAD_INVALID,
      statusCode: 400,
      requestId,
    });
  }

  logger.error('Unhandled error', {
    requestId,
    message: err.message,
    stack: process.env.NODE_ENV === 'production' ? undefined : err.stack,
  });

  return fail(res, {
    message: 'An unexpected error occurred',
    errorCode: ERROR_CODES.INTERNAL_ERROR,
    statusCode: 500,
    requestId,
  });
}

module.exports = { notFoundHandler, errorHandler };
