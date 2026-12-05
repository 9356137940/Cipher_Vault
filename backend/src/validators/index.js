const { body, validationResult } = require('express-validator');
const { AppError, ERROR_CODES } = require('../utils/errors');

function validate(req, _res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    // Field names and messages only — submitted values are never echoed back,
    // so passwords and emails cannot leak through an error response.
    const details = errors.array().map((e) => ({
      path: e.path,
      location: e.location,
      type: e.type,
      msg: e.msg,
    }));
    return next(
      new AppError(detailMessage(details), {
        statusCode: 400,
        errorCode: ERROR_CODES.VALIDATION_ERROR,
        details,
      })
    );
  }
  next();
}

const FIELD_LABELS = {
  name: 'Name',
  email: 'Email',
  password: 'Password',
  confirmPassword: 'Password confirmation',
  code: 'Code',
  latitude: 'Latitude',
  longitude: 'Longitude',
  qrPayload: 'QR payload',
  radiusMeters: 'Radius',
  packageId: 'Package',
  question: 'Question',
};

function detailMessage(details) {
  const parts = [];
  for (const d of details) {
    const label = FIELD_LABELS[d.path] || d.path;
    const text = d.msg && d.msg !== 'Invalid value' ? d.msg : `${label} is invalid`;
    if (!parts.includes(text)) parts.push(text);
  }
  return `Validation failed: ${parts.join('; ')}`;
}

const registerRules = [
  body('name')
    .trim()
    .isString()
    .withMessage('Name must be text')
    .bail()
    .isLength({ min: 2, max: 120 })
    .withMessage('Name must be between 2 and 120 characters'),
  body('email')
    .trim()
    .isEmail()
    .withMessage('Enter a valid email address')
    .bail()
    .normalizeEmail()
    .isLength({ max: 254 })
    .withMessage('Email must be 254 characters or fewer'),
  body('password')
    .isString()
    .withMessage('Password must be text')
    .bail()
    .isLength({ min: 10, max: 128 })
    .withMessage('Password must be between 10 and 128 characters')
    .bail()
    .matches(/[A-Z]/)
    .withMessage('Password must include an uppercase letter')
    .bail()
    .matches(/[a-z]/)
    .withMessage('Password must include a lowercase letter')
    .bail()
    .matches(/[0-9]/)
    .withMessage('Password must include a number'),
  body('confirmPassword')
    .optional({ values: 'null' })
    .isString()
    .withMessage('Password confirmation must be text')
    .bail()
    .custom((value, { req }) => value === req.body.password)
    .withMessage('Passwords do not match'),
  validate,
];

const loginRules = [
  body('email')
    .trim()
    .isEmail()
    .withMessage('Enter a valid email address')
    .bail()
    .normalizeEmail(),
  body('password').isString().isLength({ min: 1, max: 128 }).withMessage('Password is required'),
  validate,
];

const mfaCodeRules = [
  body('code').isString().isLength({ min: 6, max: 8 }).withMessage('Code must be 6 to 8 digits'),
  validate,
];

const accessLocationRules = [
  body('latitude')
    .isFloat({ min: -90, max: 90 })
    .withMessage('Latitude must be a number between -90 and 90')
    .toFloat(),
  body('longitude')
    .isFloat({ min: -180, max: 180 })
    .withMessage('Longitude must be a number between -180 and 180')
    .toFloat(),
  body('qrPayload').isString().isLength({ min: 10 }).withMessage('A QR payload or token is required'),
  validate,
];

/**
 * Location is still mandatory for every delivery; this variant only omits the QR
 * token requirement for the authorized-receiver document list, where the package
 * id in the route is authorized against the caller's User ID instead.
 */
const deliveryLocationRules = [
  body('latitude')
    .isFloat({ min: -90, max: 90 })
    .withMessage('Latitude must be a number between -90 and 90')
    .toFloat(),
  body('longitude')
    .isFloat({ min: -180, max: 180 })
    .withMessage('Longitude must be a number between -180 and 180')
    .toFloat(),
  validate,
];

const chatRules = [
  body('packageId').isMongoId().withMessage('A valid packageId is required'),
  body('question').trim().isLength({ min: 1, max: 2000 }).withMessage('Question must be 1 to 2000 characters'),
  validate,
];

module.exports = {
  registerRules,
  loginRules,
  mfaCodeRules,
  accessLocationRules,
  deliveryLocationRules,
  chatRules,
  validate,
};
