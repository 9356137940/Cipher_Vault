const path = require('path');
const dotenv = require('dotenv');

const projectRoot = path.resolve(__dirname, '../..');
dotenv.config({ path: path.join(projectRoot, '.env') });

function required(name, fallback) {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function resolveFromRoot(p) {
  return path.isAbsolute(p) ? p : path.resolve(projectRoot, p);
}

const config = {
  env: process.env.NODE_ENV || 'development',
  port: Number(process.env.BACKEND_PORT || 4000),
  host: process.env.BACKEND_HOST || '0.0.0.0',
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:5173',
  mongoUri: required('MONGODB_URI', 'mongodb://127.0.0.1:27017/cipher_vault'),
  jwt: {
    secret: required('JWT_SECRET', 'dev-only-jwt-secret-change-me-32chars'),
    expiresIn: process.env.JWT_EXPIRES_IN || '1h',
    mfaTempExpiresIn: process.env.JWT_MFA_TEMP_EXPIRES_IN || '10m',
  },
  bcryptRounds: Number(process.env.BCRYPT_ROUNDS || 12),
  mfa: {
    issuer: process.env.MFA_ISSUER || 'CipherVault',
    encryptionSecret: required('MFA_ENCRYPTION_SECRET', 'dev-only-mfa-secret-32-characters!!'),
  },
  crypto: {
    packageSecret: required('PACKAGE_ENCRYPTION_SECRET', 'dev-only-package-master-secret-32+'),
    hmacSecret: required('PACKAGE_HMAC_SECRET', 'dev-only-hmac-secret-32-characters!!'),
    qrTokenSecret: required('QR_TOKEN_SECRET', 'dev-only-qr-token-secret-32-characters!'),
  },
  storage: {
    encryptedPath: resolveFromRoot(process.env.ENCRYPTED_STORAGE_PATH || './storage/encrypted'),
    tempPath: resolveFromRoot(process.env.UPLOAD_TEMP_PATH || './storage/tmp'),
    maxUploadBytes: Number(process.env.MAX_UPLOAD_BYTES || 10 * 1024 * 1024),
    allowedMimeTypes: (process.env.ALLOWED_MIME_TYPES ||
      'application/pdf,image/png,image/jpeg,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ).split(',').map((s) => s.trim()),
  },
  rateLimit: {
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000),
    max: Number(process.env.RATE_LIMIT_MAX || 100),
    // Sign-in attempts get their own bucket so that creating accounts (which the
    // sender/receiver/outlier flows do constantly) can never consume the
    // brute-force budget for password guessing.
    // The login bucket has its own window/max override so a busy development
    // machine can be tuned without editing code and without ever disabling it.
    authMax: Number(process.env.LOGIN_RATE_LIMIT_MAX || process.env.AUTH_RATE_LIMIT_MAX || 20),
    authWindowMs: Number(
      process.env.LOGIN_RATE_LIMIT_WINDOW || process.env.RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000
    ),
    registerMax: Number(process.env.REGISTER_RATE_LIMIT_MAX || 20),
    // TOTP codes are only 6 digits, so guessing them is cheap; these endpoints
    // used to be unlimited.
    mfaMax: Number(process.env.MFA_RATE_LIMIT_MAX || 10),
    redeemMax: Number(process.env.REDEEM_RATE_LIMIT_MAX || 30),
  },
  ai: {
    baseUrl: process.env.AI_SERVICE_URL || 'http://127.0.0.1:8001',
    sharedSecret: required('AI_SERVICE_SHARED_SECRET', 'dev-only-ai-service-shared-secret!!'),
  },
  logLevel: process.env.LOG_LEVEL || 'info',
  projectRoot,
};

module.exports = config;
