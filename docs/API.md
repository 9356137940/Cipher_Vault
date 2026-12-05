# Cipher Vault API

Base URL: `http://localhost:4000/api`

All responses follow:

```json
{ "success": true, "message": "...", "data": {}, "errorCode": null, "requestId": "..." }
```

## Auth

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/auth/register` | — | Register user |
| POST | `/auth/login` | — | Login (may return MFA pending token) |
| POST | `/auth/mfa/setup` | JWT | Start MFA enrollment |
| POST | `/auth/mfa/verify` | JWT | Confirm MFA enrollment |
| POST | `/auth/mfa/login-verify` | MFA temp JWT | Complete MFA login |
| GET | `/auth/me` | JWT | Current user |

## Packages

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/packages` | JWT | Upload + encrypt + policy + QR |
| GET | `/packages` | JWT | Sender package list |
| GET | `/packages/:id/status` | JWT | Package status |
| POST | `/packages/:id/qr` | JWT | Regenerate QR (ACTIVE only) |
| POST | `/packages/:id/revoke` | JWT | Revoke package |
| POST | `/packages/access/validate` | JWT | Validate access policy |
| POST | `/packages/access/redeem` | JWT + MFA enabled | Redeem & decrypt |
| POST | `/packages/:id/access/validate` | JWT | Spec-aligned validate |
| POST | `/packages/:id/access/redeem` | JWT + MFA | Spec-aligned redeem |

### Create package fields (multipart)

- `document` (file)
- `latitude`, `longitude`, `radiusMeters`
- `expiryPreset`: `15m` | `1h` | `6h` | `24h` **or** `customExpiresAt` (ISO UTC)
- `oneTimeUse`: `true`/`false`

### Redeem / validate body

```json
{ "qrPayload": "{\"v\":1,\"t\":\"...\"}", "latitude": 19.076, "longitude": 72.8777 }
```

## Audit

| Method | Path | Auth |
|--------|------|------|
| GET | `/audit` | JWT |
| GET | `/audit/admin` | JWT admin |

## Local AI

| Method | Path | Auth | Notes |
|--------|------|------|-------|
| POST | `/ai/index` | JWT | Requires prior successful redemption |
| POST | `/ai/chat` | JWT | `{ packageId, question }` |
| GET | `/ai/summary/:packageId` | JWT | Local summary |

## Error codes

`AUTH_INVALID_CREDENTIALS`, `MFA_FAILED`, `MFA_REQUIRED`, `QR_INVALID`, `QR_EXPIRED`, `ACCESS_LOCATION_DENIED`, `PACKAGE_ALREADY_REDEEMED`, `PACKAGE_REVOKED`, `INTEGRITY_VERIFICATION_FAILED`, `DOCUMENT_DECRYPTION_FAILED`, `AI_SERVICE_UNAVAILABLE`
