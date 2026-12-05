const { v4: uuidv4 } = require('uuid');

function requestIdMiddleware(req, res, next) {
  const requestId = req.headers['x-request-id'] || uuidv4();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
}

function success(res, { message = 'OK', data = null, statusCode = 200, requestId } = {}) {
  return res.status(statusCode).json({
    success: true,
    message,
    data,
    errorCode: null,
    requestId: requestId || null,
  });
}

function fail(res, { message, errorCode, statusCode = 400, requestId, details } = {}) {
  const body = {
    success: false,
    message,
    data: null,
    errorCode,
    requestId: requestId || null,
  };
  if (details && process.env.NODE_ENV !== 'production') {
    body.details = details;
  }
  return res.status(statusCode).json(body);
}

module.exports = { requestIdMiddleware, success, fail };
