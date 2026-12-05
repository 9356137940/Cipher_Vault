# Security Notes

Cipher Vault is a **final-year prototype**, not a certified security product.

## Controls implemented

- AES-256-GCM authenticated encryption with per-package keys wrapped by a master secret from environment variables
- SHA-256 digest + HMAC-SHA-256 over package envelope metadata
- JWT authentication and TOTP MFA (required before redemption)
- Server-side expiry using trusted UTC (`QR_EXPIRED`)
- Haversine geofencing
- One-time redemption with atomic status updates
- Package revocation
- Integrity verification before decryption
- Local-only AI path (no third-party cloud AI)
- Rate limiting on auth/redeem endpoints
- Audit events without plaintext document content

## Hard rules

- Never hard-code production secrets
- Never trust client clocks for expiry
- Never decrypt before policy + integrity checks
- Never put plaintext documents in QR codes or MongoDB
- Never fall back to cloud AI if Ollama is down

## Known limitations

- Master key wrapping uses an application secret (not HSM/KMS)
- Encrypted payloads are stored on local disk for the college prototype
- MFA secret encryption uses the same application-level secret pattern
- Camera QR scanning depends on browser permissions
- Local AI quality depends on available CPU/GPU and the pulled Ollama model
- Admin user management UI is minimal (`role` field only)
