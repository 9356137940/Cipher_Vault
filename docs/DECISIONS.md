# Cipher Vault — Architecture Decisions

## AD-001: Binding documentation (missing synopsis)

The original Cipher Vault synopsis was not present in the repository. Implementation treats documents `01`–`11` plus the Master AI-Agent Specification as the binding requirements package. Synopsis-referenced constraints reconstructed from those documents are followed; no additional major features were invented.

## AD-002: Receiver security check order

Architecture §3 originally ordered geofence before expiry. The Automatic QR Expiry addition, End-to-End Workflow §7, and Master Spec supersede that order.

**Authoritative order:**
Authentication → package/token validation → expiry → geofence → one-time/revocation → integrity verification → decryption → local AI.

## AD-003: QR payload contents

SRS wording mentions encoding encrypted payloads into QR codes. Practical QR capacity limits and later specs (reference/token transport, `encryptedPayloadLocation`, backend-authoritative expiry) require a token model.

**Decision:** QR codes encode a signed package reference/token only. The encrypted ciphertext is stored server-side under local encrypted storage for the college prototype (not AWS S3/Firebase). Plaintext is never placed in QR codes or MongoDB.

## AD-004: Integrity mechanism

AES-256-GCM provides authenticated encryption. Separately, HMAC-SHA-256 over package metadata + ciphertext digest provides sender-authentication/integrity for the package envelope.

## AD-005: Product naming

Product name is **Cipher Vault**. The documentation folder name `CryptaShare documents` is historical and retained as-is.

## AD-006: Admin role

SRS marks Admin as a recommended extension. A `role` field (`user` | `admin`) exists on users; admin audit visibility is implemented. Full user-administration UI is deferred as non-synopsis-critical.

## AD-007: Crypto key management

Master encryption key material is derived from `PACKAGE_ENCRYPTION_SECRET` (env). Per-package AES-256 keys and IVs are generated randomly; package keys are wrapped with the master key and stored with ciphertext metadata—never hard-coded.
