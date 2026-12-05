const path = require('path');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-at-least-32-characters-long';
process.env.MFA_ENCRYPTION_SECRET = 'test-mfa-secret-32-characters-long!!';
process.env.PACKAGE_ENCRYPTION_SECRET = 'test-package-master-secret-32chars!!';
process.env.PACKAGE_HMAC_SECRET = 'test-hmac-secret-32-characters-long!';
process.env.QR_TOKEN_SECRET = 'test-qr-token-secret-32-characters!!';
process.env.AI_SERVICE_SHARED_SECRET = 'test-ai-service-shared-secret!!!!!';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/cipher_vault_test';
process.env.ENCRYPTED_STORAGE_PATH = path.join(__dirname, '../storage-test/encrypted');
process.env.UPLOAD_TEMP_PATH = path.join(__dirname, '../storage-test/tmp');

// Every suite drives hundreds of register/login/MFA calls from the same IP, so the
// production throttle would fail the suite for reasons unrelated to what it tests.
// Raised here so any limiter added later is covered without editing each file.
for (const key of [
  'RATE_LIMIT_MAX',
  'AUTH_RATE_LIMIT_MAX',
  'REGISTER_RATE_LIMIT_MAX',
  'MFA_RATE_LIMIT_MAX',
  'REDEEM_RATE_LIMIT_MAX',
]) {
  process.env[key] = '10000';
}
