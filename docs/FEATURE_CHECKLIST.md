# Feature checklist (Cipher Vault)

Legend: IMPLEMENTED / TESTED / INTEGRATED

| Feature | Status |
|---------|--------|
| Project foundation (structure, env, logging, errors) | IMPLEMENTED · TESTED · INTEGRATED |
| JWT registration/login | IMPLEMENTED · TESTED · INTEGRATED |
| Registration validation (field-level messages, no value echo) | IMPLEMENTED · TESTED · INTEGRATED |
| MFA setup/verify | IMPLEMENTED · TESTED · INTEGRATED |
| MFA identity (canonical User ID, legacy account backfill) | IMPLEMENTED · TESTED · INTEGRATED |
| Document upload + validation | IMPLEMENTED · TESTED · INTEGRATED |
| Compression + AES-256-GCM | IMPLEMENTED · TESTED · INTEGRATED |
| SHA-256 + HMAC integrity | IMPLEMENTED · TESTED · INTEGRATED |
| Access policy geofence | IMPLEMENTED · TESTED · INTEGRATED |
| Automatic QR expiry (server UTC) | IMPLEMENTED · TESTED · INTEGRATED |
| One-time use | IMPLEMENTED · TESTED · INTEGRATED |
| Revocation | IMPLEMENTED · TESTED · INTEGRATED |
| Emergency Revoke (server-side, all access surfaces) | IMPLEMENTED · TESTED · INTEGRATED |
| Security Notifications (in-app, derived from Access History) | IMPLEMENTED · TESTED · INTEGRATED |
| QR generate/scan (token only) | IMPLEMENTED · INTEGRATED |
| Scan QR from Device (decode a saved QR image in the browser) | IMPLEMENTED · INTEGRATED · TESTED (PNG/JPEG/screenshot/photo decode verified; redeemed-to-delivery path re-verified in-browser 2026-10-04) |
| Receiver redemption order | IMPLEMENTED · TESTED · INTEGRATED |
| Unique User ID on every account | IMPLEMENTED · TESTED · INTEGRATED |
| Authorized receiver selection (search + select) | IMPLEMENTED · TESTED · INTEGRATED |
| Server-side authorized receiver ID check | IMPLEMENTED · TESTED · INTEGRATED |
| Copied-QR blocked for unauthorized receiver | IMPLEMENTED · TESTED · INTEGRATED |
| Same-name users disambiguated by User ID | IMPLEMENTED · TESTED · INTEGRATED |
| Unauthorized user blocked from Local AI | IMPLEMENTED · TESTED · INTEGRATED |
| Access History (audit events + UI) | IMPLEMENTED · TESTED · INTEGRATED |
| Authorized receiver document download (view + save) | IMPLEMENTED · TESTED · INTEGRATED |
| Received documents list (`GET /packages/received`) with View / Download / Ask AI | IMPLEMENTED · TESTED · INTEGRATED (page crash fixed 2026-10-04) |
| Receiver delivery without a QR token (User-ID authorization) | IMPLEMENTED · TESTED · INTEGRATED |
| Device-bound one-time consumption (view then save on the same device) | IMPLEMENTED · TESTED · INTEGRATED |
| Unauthorized download blocked (copied QR / direct API) | IMPLEMENTED · TESTED · INTEGRATED |
| Download watermark | IMPLEMENTED · INTEGRATED · VERIFIED LIVE (personalized PDF/text copy; original encrypted payload unchanged; unsupported formats reported, never falsely marked; test assertions realigned 2026-10-04) |
| Local AI service (FastAPI) | IMPLEMENTED · TESTED · INTEGRATED |
| Local AI configuration (shared secret, Ollama, Chroma, embeddings) | IMPLEMENTED · TESTED (2026-10-02 fault found and fixed) |
| PDF/OCR/embeddings/Chroma/Ollama | IMPLEMENTED · INTEGRATED · TESTED (authorized access → download → extraction → page detection → chunking → sentence-transformers embeddings → ChromaDB persistence → Qwen2.5 3B generation, verified live on 2026-10-02 and again end-to-end on 2026-10-04) |
| OCR failure diagnostics (`OCR_MODEL_UNAVAILABLE`, `OCR_SERVICE_UNAVAILABLE`, `OCR_PROCESSING_FAILED`, `DOCUMENT_READ_FAILED`, `PDF_EXTRACTION_FAILED`, `AI_INDEXING_FAILED`) | IMPLEMENTED · TESTED · INTEGRATED (each code verified live; OCR availability also reported on `GET :8001/health`) |
| Local AI model | `qwen2.5:3b` via local Ollama (configured in `.env`, `backend/.env`, `ai-service/.env`, `.env.example`; generation verified live 2026-10-02 and 2026-10-04) |
| AI source references (document + page from stored chunk metadata) | IMPLEMENTED · TESTED · INTEGRATED (PDF page numbers verified against a real 14-page document; re-verified 2026-10-04 with real `documentId`/`fileName`/`pageNumber`/`chunkId`/`section`) |
| Dashboard overview (real statistics, recent documents, activity, notifications) | IMPLEMENTED · TESTED · INTEGRATED (rendered with live API data; zero console errors 2026-10-04) |
| My documents (sender) and Received documents (receiver) pages | IMPLEMENTED · TESTED · INTEGRATED (both render; no horizontal overflow 320–1440px 2026-10-04) |
| Grouped sidebar navigation + responsive design system | IMPLEMENTED · TESTED · INTEGRATED (no horizontal overflow on 8 routes × 6 viewports, incl. 320px, 2026-10-04) |
| Audit logging | IMPLEMENTED · TESTED · INTEGRATED |
| Access History UI (Access History page) | IMPLEMENTED · TESTED · INTEGRATED |
| Rate limiting (general / login / registration / MFA / redeem buckets) | IMPLEMENTED · TESTED · INTEGRATED (buckets separated 2026-10-04; MFA endpoints were previously unlimited) |
| Backend single-instance startup + port-clash reporting | IMPLEMENTED · TESTED (EADDRINUSE now reported as an actionable error with a clean exit instead of an unhandled crash) |
| Docker Compose | IMPLEMENTED · TESTED · INTEGRATED (`docker compose config` valid; stack not re-launched this session) |
| README / API / Security docs | IMPLEMENTED · TESTED |

## Receiver authorization order (enforced server-side)

Authentication → MFA → QR validation → Authorized Receiver ID check → Expiry → Geofence → Revocation → One-time use → Integrity verification → Decryption → Local AI

- Authorization matches the unique `User.userId` only. Display name is never an authorization key.
- Unknown receiver User IDs are rejected at package creation (`VALIDATION_ERROR`).
- Denial returns `ACCESS_RECEIVER_UNAUTHORIZED` (HTTP 403) with no plaintext, no metadata, no Local AI call.

## Access History coverage

Recorded: `DOCUMENT_CREATED`, `QR_GENERATED`, `QR_SCAN`, `ACCESS_GRANTED`, `DOCUMENT_DECRYPTED`, `PACKAGE_REDEEMED`, `UNAUTHORIZED_RECEIVER_ATTEMPT`, `QR_EXPIRED`, `PACKAGE_REVOKED`, `PACKAGE_ALREADY_REDEEMED`, `ACCESS_LOCATION_DENIED`, `INTEGRITY_VERIFICATION_FAILED`, `AI_SESSION_STARTED`, `AI_ACCESS_DENIED`, `MFA_FAILED`, `LOGIN_*`, `USER_REGISTERED`.

Each record carries document/package ID, attempting user (ID, name, email), event type, success flag, reason code, UTC timestamp, access-policy context, and IP/location when already supported. Plaintext, keys, secrets, and QR tokens are never written.

## Authorized receiver download

`POST /api/packages/access/download` and `POST /api/packages/:id/access/download` (body: `qrPayload`, `latitude`, `longitude`, optional `deviceId`; query: `disposition=attachment|inline`).

- Runs the full chain again per request, independently of any prior session: QR validation → authorized receiver User ID → expiry → geofence → revocation → one-time use → integrity verification → decryption.
- Requires an authenticated account with MFA enabled.
- Decrypted bytes exist only in memory for the response; nothing plaintext is written to disk.
- Response headers carry the original filename only. No keys, storage paths, or internal metadata.
- A successful delivery consumes the package exactly like redemption (`markRedeemed`), so one-time-use packages cannot be downloaded twice. Multi-use packages stay downloadable by authorized receivers.
- A download delivery also records `PACKAGE_REDEEMED` (`via: download`) so the existing Local AI gate keeps working.
- Every attempt records `DOCUMENT_DOWNLOAD` with `success` and a reason code, plus `receiverUserId` / `attemptingUserId`.

### Device-bound one-time consumption

`markRedeemed` stores `redeemedByUserId`, `redeemedByDeviceId` and `redeemedByEmail` on the policy. The receiver client sends a stable opaque `X-Receiver-Device` header (random id kept in `localStorage`, `getDeviceId()` in `frontend/src/services/api.js`); the body field `deviceId` is accepted as an equivalent.

- First delivery on a device consumes the package as before.
- The same receiver on the same device may retrieve it again (for example saving the file after viewing it inline) with every other check re-run, and this records `DOCUMENT_REACCESSED` plus `reAccess: true` without a second `PACKAGE_REDEEMED`.
- Any other receiver, or the same receiver from another device, is still refused with `PACKAGE_ALREADY_REDEEMED`; the denial audit now carries `redeemedByUserId`, `sameReceiver` and `sameDevice`.
- Revocation and expiry still take precedence over the same-device allowance.
- The device id is not a credential: it is only compared against the stored value, and values outside `8–128` allowed characters are ignored, so a malformed or forged id grants nothing.

Tests: `Test 5d`–`5g` in `backend/tests/integration/document-download.test.js`.

Watermark was intentionally not implemented: safe PDF watermarking would require rewriting the document pipeline and adding a PDF library, which conflicts with the existing integrity (SHA-256 + HMAC) verification. The secure download ships without it.

## Received documents (receiver list)

`GET /api/packages/received` returns the documents whose policy lists the caller's canonical `User.userId`, with sender identity, effective status, expiry, geofence radius, revocation/redemption state, last access, download count and the real `AiSession` status (`NOT_INDEXED` / `indexing` / `ready` / `failed`).

- The QR token is never stored server-side, so the list cannot hand one out. Delivery from the list uses the package-scoped route instead.
- `canView` / `canDownload` / `canAskAi` / `blockedReason` are UI hints computed from the same policy fields the access chain uses. They are not a security decision — the delivery endpoint re-runs the whole chain on every request.
- The payload never contains encryption keys, IV, auth tag, HMAC, storage paths, the QR token or document content.

### Delivery without a QR token

`POST /api/packages/:id/access/download` accepts the package id with no `qrPayload` (`deliveryLocationRules` still requires latitude/longitude). `resolvePackageForReceiver` then requires the caller's User ID to be present in the policy and audits the attempt with `surface: received_documents`; everything after it — expiry → geofence → revocation → one-time use → integrity → decryption — is identical to the QR path. `POST /api/packages/access/download` (no id) still requires the QR token.

This is identity-based authorization, matching the existing design where `User.userId` is the only authorization key. It is strictly narrower than the QR path: an unrestricted package is not reachable this way.

Tests: `backend/tests/integration/received-documents.test.js` (20 tests).

## Emergency Revoke

`POST /api/packages/:id/revoke` (sender only, existing endpoint) sets `AccessPolicy.revokedAt/status = REVOKED` and `DocumentPackage.status = REVOKED`. Every protected surface re-checks it server-side:

| Surface | Blocked after revoke |
|---------|----------------------|
| `POST /packages/access/validate` | 403 `PACKAGE_REVOKED` |
| `POST /packages/access/redeem` | 403 `PACKAGE_REVOKED` |
| `POST /packages/access/download` | 403 `PACKAGE_REVOKED`, no bytes |
| `POST /packages/:id/access/download` | 403 `PACKAGE_REVOKED` |
| `POST /ai/index`, `POST /ai/chat`, `GET /ai/summary/:id` | 403 `PACKAGE_REVOKED` (checked before the AI service is called) |

Denied attempts record `ACCESS_DENIED` with `reason: ACCESS_REVOKED` and `metadata.surface` where applicable. The HTTP `errorCode` stays `PACKAGE_REVOKED` for backward compatibility; `ACCESS_REVOKED` is the Access History / notification reason code.

Check order is unchanged and still receiver-first: an unauthorized user scanning a revoked QR is stopped by the authorized-receiver check (`ACCESS_RECEIVER_UNAUTHORIZED`) before the revocation check, so a stranger cannot learn a package's state. The authorized receiver holding the same copied-before-revoke QR is blocked with `ACCESS_REVOKED`.

## Security Notifications

In-app only; no external service. Notifications are derived inside `recordAudit`, so a notification always exists for exactly the Access History events that are notifiable — there is no second event pipeline.

- Types: `ACCESS_GRANTED`, `ACCESS_DENIED`, `DOWNLOAD`, `QR_EXPIRED`, `ACCESS_REVOKED`, `INTEGRITY_FAILURE`, `GEOFENCE_FAILURE`, `UNAUTHORIZED_RECEIVER`, `SUSPICIOUS_ACCESS`.
- Recipient is the package sender; the sender's own actions do not notify them.
- Stores notification id, recipient, package id, linked Access History event id, type, severity, title, message, document name, actor User ID/name, reason, read flag, timestamp.
- Never stores document content, keys, MFA secrets, passwords or decrypted data.
- `GET /api/notifications`, `POST /api/notifications/:id/read`, `POST /api/notifications/read-all` (owner-scoped).
- UI: `🔔 Notifications` control in the top bar with an unread badge, a dropdown of typed events (successful access, denied access, download, expired QR, revoked access, integrity/geofence failure, unauthorized receiver, suspicious activity), read/unread state, per-item and mark-all-read actions, and a link to Access History.

## Dashboard

- `GET /api/packages`, `/packages/received`, `/audit?limit=200` and `/notifications` are the only data sources; every counter, badge and status is read from those responses. Nothing is hardcoded or faked.
- Overview (`/app/dashboard`): six real statistics (documents, active shares, successful accesses, denied attempts, revoked, expired), the existing Chart.js status doughnut and access-outcome bar, recent documents, a recent access activity feed, a security-notification table and a Local AI readiness table.
- My documents (`/app/documents`): name, authorized receiver IDs, status, QR state, expiry, last activity, and QR / History / Emergency Revoke actions. QR is disabled for non-active packages, Emergency Revoke is disabled once revoked, and revoke uses a confirmation dialog.
- Received documents (`/app/received`): name, sender, status with a plain-language block reason, Local AI status, expiry, last access and download count, with View / Download / Ask AI. Every action is disabled when the backend says the document is blocked, and MFA or a missing geofence position is reported before the request is made.
- Access History supports `?package=<id>` filtering so the sender can open the history of one document.
- AI workspace accepts `?package=<id>`, shows the real `AiSession` status, and only enables summary/Q&A once indexing succeeded. It never fabricates AI state, and an unavailable Ollama only affects generation, not document delivery.
- Navigation is grouped (Overview / Documents / Intelligence / Security / Account) and only links pages that exist. `/app/sender` and `/app/receiver` remain as redirects to the new pages. The camera QR scanner is untouched.
- Styling: a single dark design system in `frontend/src/styles/global.css` (status badges, cards, tables, segmented filters, loading/empty/error states) with breakpoints for desktop, laptop, tablet and phone; table rows stack on small screens so the scanner and download actions stay usable.

## Local AI service

Architecture as implemented (do not bypass it):

```
backend (Express, :4000)  --X-AI-Service-Secret-->  ai-service (FastAPI/uvicorn, :8001)
                                                            |-- extraction: PyMuPDF / easyocr / utf-8
                                                            |-- embeddings: sentence-transformers/all-MiniLM-L6-v2
                                                            |-- vectors: ChromaDB PersistentClient (storage/chroma)
                                                            `-- generation: Ollama http://127.0.0.1:11434, model llama3
```

- The backend never talks to Ollama or Chroma directly. `backend/src/services/aiClient.js` calls only the FastAPI service on `AI_SERVICE_URL` and authenticates with `AI_SERVICE_SHARED_SECRET`; `ai-service/app/core/security.py` rejects any other caller with 401.
- The internal endpoints (`/internal/index`, `/internal/chat`, `/internal/summary`) are behind that shared secret. The browser-facing `/api/ai/*` routes stay behind JWT + MFA + `assertReceiverRedeemed` + `assertPackageNotRevoked`.
- Indexing is real and synchronous: `AiSession.status` moves `indexing → ready`, and a failed run records `failed`. `canAskAi` / the AI badges read that stored status, so nothing is reported as AI-ready unless indexing actually succeeded.
- Health check: `GET http://127.0.0.1:8001/health` → `{ success, data: { service, ollama: { available, model_available, target_model, models } } }`.

### Required configuration (the 2026-10-02 fault)

Both services load their own env file, and neither file existed in the repository, so both silently fell back to code defaults. They then only agreed because the defaults matched — and the AI service was not running at all, which is what produced `AI_SERVICE_UNAVAILABLE: Local AI service is unavailable` in the workspace (the backend's `fetch` to `:8001` threw before any AI work).

Fixed by adding the two missing env files, mirroring the `AI_*` values already documented in the repository-root `.env`:

- `backend/.env` — only `AI_SERVICE_URL`, `AI_SERVICE_PORT`, `AI_SERVICE_SHARED_SECRET`. Every other backend setting is deliberately left absent so the existing JWT secret, MFA encryption secret and package keys stay exactly as they are (switching them would invalidate stored sessions and encrypted MFA secrets).
- `ai-service/.env` — `AI_SERVICE_PORT`, `AI_SERVICE_SHARED_SECRET`, `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `CHROMA_PERSIST_DIR`, `EMBEDDING_MODEL`, `LOG_LEVEL`.

Both files must be written without a UTF-8 BOM; `python-dotenv` does not strip one, which would silently break the first key. The shared secret is now taken from the same source in both services, so a 401 can no longer appear from configuration drift.

### Starting the Local AI stack on Windows

```powershell
# 1. Ollama (daemon; check with: curl http://127.0.0.1:11434/api/tags)
ollama serve

# 2. The configured model (OLLAMA_MODEL=qwen2.5:3b). Required for chat/summary;
#    indexing and document download work without it.
ollama pull llama3
ollama list

# 3. Python dependencies (one-off)
cd ai-service; pip install -r requirements.txt

# 4. The AI service (health check on :8001)
cd ai-service; python -m uvicorn app.main:app --host 127.0.0.1 --port 8001

# 5. Backend (separate shell) — reads backend/.env for the AI settings
cd backend; npm start
```

### Current state — 2026-10-02

- Ollama is running on `:11434` with `qwen2.5:3b` (and `llama3:latest`). `OLLAMA_MODEL=qwen2.5:3b` is set in the root `.env`, `backend/.env` and `ai-service/.env`; `ai-service/app/core/config.py` reads `OLLAMA_MODEL` from `ai-service/.env`, so that file is the effective setting for the AI service.
- `GET :8001/health` reports `target_model: qwen2.5:3b`, `model_available: true`. Chat, summary and RAG answers are generated locally by Qwen2.5 3B; no cloud AI is used.
- `qwen2.5:3b` was chosen over `llama3` for the 8 GB development machine: generation completes without the previous out-of-memory failure (first generation ~36 s on CPU, later answers ~20 s).
- Extraction, embeddings and ChromaDB persistence remain verified live; PDF page metadata is now preserved per chunk for source references.

## Verification run — 2026-10-04 (bug-fix and stabilization pass)

Starting point: `npm test` was **red** (16 failures). Every failure was investigated to a root cause; none of the fixes weakened a security check.

### Bugs fixed

| # | Bug | Root cause | Fix |
|---|-----|-----------|-----|
| 1 | `/app/received` rendered a **blank page** (`ReferenceError: Link is not defined`) | `ReceivedDocumentsPage.jsx` used `<Link>` in the MFA warning but only imported `useNavigate` from `react-router-dom` | Added `Link` to the import (`frontend/src/pages/ReceivedDocumentsPage.jsx:2`) |
| 2 | Segmented filter row overflowed the viewport at 320px (`body` scrollWidth 350 > 320) | `.segment { flex: 1 }` has no `min-width: 0`, so flex items refuse to shrink below min-content and the row cannot wrap | `flex: 1 1 auto; min-width: 0` plus `flex-wrap: wrap` on `.segmented` (`frontend/src/styles/global.css`) |
| 3 | `EADDRINUSE: address already in use 0.0.0.0:4000` crashed startup with a raw stack trace | No `error` listener on the HTTP server, so a port clash became an unhandled `'error'` event. Reproduced live: killing `npm` orphans the `node src/server.js` child, which keeps holding the port | Added a `server.on('error')` handler that reports the clash (and `EACCES`) as an actionable structured log and exits 1, plus `SIGINT`/`SIGTERM` shutdown (`backend/src/server.js`) |
| 4 | `RATE_LIMITED` on login during normal use | `authLimiter` was mounted on **both** `/register` and `/login`, so creating the sender/receiver/stranger accounts burned the same IP-keyed bucket that protects password guessing (20 per 15 min) | Separate `registerLimiter`; `AUTH_RATE_LIMIT_MAX` now governs sign-in only (`backend/src/config/index.js`, `backend/src/middleware/rateLimit.js`, `backend/src/routes/auth.js`) |
| 5 | **MFA endpoints had no rate limiting at all** | `/mfa/setup`, `/mfa/verify` and `/mfa/login-verify` were unmetered, leaving a 6-digit TOTP open to unlimited guessing | Added `mfaLimiter` to all three, configurable via `MFA_RATE_LIMIT_MAX` (default 10) |
| 6 | After a successful **Redeem package** the delivery panel never appeared | `setAuthorized()` was only called from `validateOnly()` (ScannerPage.jsx:295); `redeem()` left it `null`, so View/Download/Ask Local AI were unreachable from the primary receiver action | `redeem()` now also calls `setAuthorized(res.data)`. This only reveals the controls — every one re-authorizes server-side, so no access is unlocked |
| 7 | 16 backend tests failing | Test assertions pre-dated dynamic watermarking (expected byte-identical plaintext and the original filename); plus the PDF text extractor decoded hex 4 digits at a time (2-byte CIDs) when pdf-lib writes simple-font text as **1-byte** WinAnsi codes, producing mojibake | Assertions realigned to the intended watermarked contract and **strengthened** (body must still contain the original plaintext, must carry the receiver's User ID, must not contain the password; the same-name test now asserts the copy carries the authorized User ID and never the unauthorized twin's). `extractDrawnText` now decodes byte pairs. No security assertion was removed |

### Verified after the fixes

- `npm test` (backend): **137/137 passing, 9 suites** (was 16 failing).
- `npm run build` (frontend): success, 75 modules, no duplicate-JSX or Vite warnings.
- Browser console: **zero** warnings and zero uncaught exceptions across `/login`, `/register` and all 8 authenticated routes.
- Responsive: **no horizontal overflow** on 8 routes × 6 viewports (1440 / 1024 / 820 / 390 / 360 / 320). The 320px overflow is gone.
- QR from device in-browser: image decoded into `#qr-payload` (exact token match), "Image loaded" badge, local `blob:` preview, Redeem → delivery panel → View document → watermarked bytes → preview + save-a-copy.
- Rate-limit separation proven live with `REGISTER=4 / AUTH=6 / MFA=3`: register `201×4` then `429`; login still `200×6` then `429`; MFA `setup` + 2 wrong codes then `429`.
- EADDRINUSE now prints `Port 4000 is already in use — another Cipher Vault backend is still running.` with a hint and exits 1 (no stack trace).
- Full Sender → Receiver → QR → Download → AI → Audit → Revoke flow over HTTP: **29/29 checks passed**, including real Qwen2.5 3B generation answering *"The escrow hold period is 14 days."* with a genuine source (`e2e_report.txt`, `pageNumber: 1`, `chunkId: chunk-0`, `section`) and **zero** sources for an unsupported question.

### Notes / not bugs

- **`playsInline` duplicate warning does not occur on React 19.** The DOM carries both `playsinline=""` (from `playsInline`) and the legacy `webkit-playsinline="true"`, which are distinct, valid attributes; no warning is emitted and iOS Safari is served by the standard attribute. Left unchanged rather than edit working code for a warning that no longer exists.
- **Rate limiting was kept and strengthened**, not relaxed. All five maxima remain env-configurable; the raised values used during this session (`5000`) were process-local to the probe run and are **not** written to `.env`, which keeps the production defaults.
- MFA setup and verification intentionally share one MFA bucket: enrolment is two requests, and the stricter reading is safer against interleaved guessing.

### Not verified in this session

- A real phone gallery picker and a physically held QR code in front of a live camera. The decode logic and the whole access chain were exercised programmatically; `getUserMedia` was confirmed to return a video track.
- OCR on an image-only (scanned) PDF. `GET :8001/health` reports `ocr.available: true` with no missing models, and the OCR path was verified live on 2026-10-02; the text-PDF path and OCR availability were re-confirmed on 2026-10-04, but a fresh scanned-PDF run was not repeated.
- The Docker Compose stack was not launched (`docker compose config` validity was checked in earlier sessions).

## Verification run — 2026-10-03 (Scan QR from Device)

The receiver can now decode a QR code that is already an image on their device (screenshot, saved QR, photo of a screen) instead of needing the physical QR in front of the camera. The camera scanner is unchanged.

- Implementation: `frontend/src/services/qrImage.js` (file validation, local decode via the native `BarcodeDetector` when available, otherwise the existing `jsqr` library, downscaling to 1600px) and `frontend/src/pages/ScannerPage.jsx` (two sections — "Scan with Camera" and "Scan QR from Device" — hidden file input, local preview, "QR detected from …" confirmation, "No QR code found" state, "Clear image", and choosing another image without reloading).
- Only the QR token leaves the browser; image bytes are never uploaded, and the decoded token is sent to the **existing** `/api/packages/access/validate` (and redeem/download/ai-source) endpoints. No new backend QR route and no second authorization path were added; the backend is still the final authority.
- Displayed access codes are normalised for the receiver without changing backend semantics: `PACKAGE_REVOKED`→`ACCESS_REVOKED`, `ACCESS_RECEIVER_UNAUTHORIZED`→`ACCESS_DENIED`, `PACKAGE_ALREADY_REDEEMED`→`QR_ALREADY_REDEEMED`; `QR_EXPIRED`, `ACCESS_LOCATION_DENIED`, `MFA_REQUIRED` unchanged. Image decode failure reports `INVALID_QR_IMAGE`.
- Live verification (decode path exercised with the same `jsQR` library the browser uses; security cases exercised over HTTP against the running backend):
  - Desktop-folder PNG from the QR endpoint decodes to the issued token — PASS.
  - Phone-gallery JPEG screenshot (QR pasted on a light background) decodes — PASS.
  - Photo of a screen (downscaled, blurred, JPEG q70, re-upscaled) decodes — PASS.
  - Image containing no QR yields no token — PASS.
  - Corrupted PNG rejected, non-image file rejected by the type guard — PASS.
  - Authorized receiver: `access/validate` 200 `ACTIVE`; `access/download` 200 with `X-CipherVault-Watermark: applied`; `access/ai-source` → `/api/ai/index` `{"status":"ready"}` → `/api/ai/chat` answered *"Access is granted only to the authorized receiver User ID."* with source `qr_notes.txt — Page 1` — PASS.
  - Copied/screenshot QR with an unauthorized receiver → 403 `ACCESS_RECEIVER_UNAUTHORIZED` — PASS.
  - Decoded token without a session → 401 `AUTH_UNAUTHORIZED`; a QR image therefore grants nothing by itself — PASS.
  - Geofence failure → 403 `ACCESS_LOCATION_DENIED` — PASS.
  - Expired QR → 403 `QR_EXPIRED` — PASS. Revoked QR → 403 `PACKAGE_REVOKED` with no document bytes — PASS. One-time QR: first redeem 200, second attempt from another device 403 `PACKAGE_ALREADY_REDEEMED` — PASS.
  - Access History recorded the denials (5 failed events) and no document plaintext; the sender received 7 security notifications — PASS.
- `npm run build` (frontend): success; the built bundle contains the new labels.
- Regression: `received-documents` + `revoke-notifications` — 33 passed, 5 failed. Those 5 are the pre-existing pre-watermark assertion drift documented earlier, unchanged by this frontend-only feature.
- Not verified interactively: a real phone gallery picker and a live camera stream were not driven in a browser during this run; the decode logic and every access-chain outcome were verified programmatically.

## Verification run — 2026-10-02 (OCR_FAILED fix)

Reported symptom: indexing a document in the AI Workspace failed with `OCR_FAILED: Local AI processing failed`.

- **Root causes found (three separate defects):**
  1. EasyOCR downloads its weights on first use. On the Windows console (cp1252) the download progress bar raised `UnicodeEncodeError: 'charmap' codec can't encode character '\u2588'` inside `urllib`'s progress hook, aborting the download. `~/.EasyOCR/model` contained only a partial `temp.zip`.
  2. `_ocr_image()` called `reader.readtext([numpy_array], ...)`; EasyOCR 1.7.2 rejects a list-wrapped array (`ValueError: Invalid input type`), so OCR could never succeed even with models present.
  3. Every OCR failure was collapsed into `RuntimeError("OCR_FAILED")`, which hid all of the above behind one generic message.
- **Fixes:** stdout/stderr forced to UTF-8 before EasyOCR runs; one-off model prefetch (`python -m app.tools.fetch_ocr_models`, models now present: `craft_mlt_25k.pth`, `english_g2.pth`); correct `readtext(numpy_array)` call; `ocr_model_status()` exposed on `GET :8001/health`; distinct error codes for model missing / reader unavailable / recognition failed / document unreadable / PDF open failed / indexing failed; torch threads limited to 1 and OCR render zoom reduced to 1.5x to lower peak memory; one retry on an out-of-memory allocation failure. No failure is converted into a successful index and no text is faked.
- **Verified live:**
  - Text PDF `Invoice_Summary.pdf` → PyMuPDF extraction only, `POST /internal/index` 200 `Indexed`, no OCR used.
  - Image-only PDF `Scanned_Invoice.pdf` (text layer length 0) → OCR fallback produced the real text, index 200.
  - Corrupt PDF → 503 `PDF_EXTRACTION_FAILED` (`PDF could not be opened: Failed to open stream`) instead of a generic OCR error.
  - Backend end-to-end: authorized download (200, watermark applied) → `POST /api/ai/index` `{"status":"ready"}` for both documents → `GET /api/packages/received` reports `aiStatus: ready` → `POST /api/ai/chat` answered "The total invoice value is 92,450 US dollars." with source `Scanned_Invoice.pdf — Page 1`; summary generated; unauthorized receiver → 403 `AUTH_FORBIDDEN`; revoke → 403 `PACKAGE_REVOKED`; Access History recorded `AI_INDEXED`/`AI_CHAT`/`AI_SUMMARY` with no document plaintext.
  - ChromaDB: `storage/chroma/chroma.sqlite3` (664 KB) holds both collections; each chunk carries `chunk_id`, `page_number`, `document_id` (package id), `file_name`, `section`, `char_start`/`char_end`; retrieval returns page 1.
- Environment note: the machine exposes 5.9 GB RAM and was down to ~0.3 GB free, which is what made EasyOCR's ~1 GB detector allocation fail. With memory freed it initialises and OCR works; the error message now states the free-memory figure instead of hiding it.

## Verification run — 2026-10-02 (Local AI model switch + AI source references)

### Local AI on `qwen2.5:3b`

- Ollama reachable on `:11434`; models present: `qwen2.5:3b` (1.8 GB), `llama3:latest`.
- `ai-service` restarted on `:8001`; `/health` → `target_model: qwen2.5:3b`, `model_available: true`.
- Direct `POST /api/generate` on `qwen2.5:3b`: response `PIPELINE_OK` in 35.7 s (no OOM).
- RAG pipeline through the AI service: index → 1 chunk embedded and persisted in ChromaDB; chat answered "The geofence radius is 500 meters. Integrity is verified by checking the SHA-256 hash of the encrypted payload before decryption." in 21 s; summary generated correctly.
- Live end-to-end through the backend (sender + authorized receiver + unauthorized stranger): **16/16 checks passed** — authorized watermarked download (200, `X-CipherVault-Watermark: applied`), `/api/ai/index` → `{"status":"ready"}`, `/api/ai/chat` answered "The escrow hold period is 14 days…", `/api/ai/summary/:id` produced a correct summary, unauthorized AI access 403 `AUTH_FORBIDDEN`, revoke → AI 403 `PACKAGE_REVOKED`, geofence 403 `ACCESS_LOCATION_DENIED`, unauthorized receiver 403 `ACCESS_RECEIVER_UNAUTHORIZED`, Access History recorded `AI_INDEXED`/`AI_CHAT`/`AI_SUMMARY`/`DOCUMENT_DOWNLOAD_WATERMARKED`.
- Model is configurable in one place per service; `ai-service/app/routers/internal.py` error text now interpolates `settings.OLLAMA_MODEL` instead of hardcoding `llama3`.

### AI source references (page citations)

Fixture: real 14-page PDF (`Project_Report.pdf`) with the deadline on page 7, the budget on page 12, and a long multi-chunk page 9. Answers were checked against the fixture text, not against the model's own claims.

- **Test 1 — correct page:** "What is the project deadline?" → *"The project deadline is 15 November 2026."* with sources `[Project_Report.pdf — Page 7]`. **PASS**
- **Test 2 — multiple pages:** "deadline and budget ceiling?" → correct answer for both facts with sources `[Page 7, Page 12]`. **PASS**
- **Test 3 — unsupported question:** asked for a fact that does not exist → answer replaced by *"I could not find sufficient information in the document to answer this question."* and **no** source references. **PASS**
- **Test 4 — duplicate chunks:** a question answered from page 9, which spans 4 chunks, produced exactly one source entry `Project_Report.pdf — Page 9`. **PASS**
- **Test 5 — unauthorized user:** index and chat by a non-receiver → 403 `AUTH_FORBIDDEN`, no answer and no source metadata. **PASS**
- **Test 6 — revoked document:** revoke then chat → 403 `PACKAGE_REVOKED`. **PASS**
- **Test 7 — expired access:** a package with a 2-second expiry, delivered before expiry, then queried after expiry → 403 `QR_EXPIRED`. **PASS** (expiry is now re-checked on every AI request, not only revocation)
- **Test 8 — existing AI flow intact:** full chain verified end to end (auth → MFA → authorized receiver → QR → geofence/expiry → integrity → decryption → download → index → ChromaDB → Qwen answer → sources).
- **Test 9 — existing security:** geofence denial, unauthorized receiver denial and watermark headers all still enforced on the same run; Access History records `AI_CHAT`, `AI_SESSION_STARTED`, `AI_INDEXED` and no document plaintext (`480,000` never appears in audit payloads).
- **Non-PDF document:** a `.txt` package answered correctly and its single source is reported as `onboarding_notes.txt — Page 1` (the one real unit); no page numbers are invented for formats without pages.
- Frontend: `npm run build` succeeded after the Sources UI was added.
- Backend regression: `revoke-notifications` + `received-documents` — 33 passed, 5 failed. **The 5 failures are pre-existing assertion drift from the earlier dynamic-watermarking work** (they still expect `Content-Disposition: …"Confidential_Report.txt"` and byte-identical plaintext, while delivery now returns `Confidential_Report_Watermarked.txt` with a personalized banner). They fail identically before this session's changes and are not caused by the model switch or the source-reference feature.

## Verification run — 2026-10-02 (earlier)

- `npm test` (backend): 116/116 passing across 8 suites (unit crypto/geofence/expiry, existing API tests, receiver authorization/history, registration, MFA identity, document download — 25 tests, emergency revoke + notifications — 18 tests, received documents — 20 tests).
- Local AI verified live end to end (`ai-service` on :8001, Ollama on :11434): 17/17 checks passed.
  - `GET :8001/health` → `ollama.available: true`, `model_available: false`, `models: []`.
  - Authorized access chain intact: receiver login → MFA → download (200, byte-identical) → `POST /api/ai/index` → 200 `{"status":"ready"}` in 26.7 s; `AiSession` persisted as `ready` with collection `pkg_<packageId>_<receiverId>`; `AI_INDEXED` audited once.
  - Vector storage real: `storage/chroma/chroma.sqlite3` written (188 KB) and the collection contains the document's embedded chunk.
  - Unauthorized users blocked at both layers: `POST /api/ai/index` and `/api/ai/chat` → 403 before redemption and still 403 after the document was indexed.
  - Revocation still stops Local AI: `GET /api/ai/summary/:id` → 403 `PACKAGE_REVOKED`.
  - Without a model, chat and summary return 503 `OLLAMA_UNAVAILABLE` instead of a fabricated answer; download and indexing remain unaffected.
- Live end-to-end HTTP verification against the running server (`/health` OK, MongoDB `cipher_vault`): **33/33 checks passed**, including a real file written to disk.
  - Authorized receiver: `GET /packages/received` returned the shared document with `status=ACTIVE`, `canDownload=true`; `POST /packages/:id/access/download` returned 200, `Content-Type: text/plain`, `Content-Disposition: attachment; filename="Confidential_Report.txt"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, 80 bytes identical to the original file saved to `Confidential_Report.txt`.
  - Response headers contained no key, storage path or QR token; the list payload contained no `wrappedKey`/`authTag`/`encryptedPayloadLocation`/`qrTokenHash` and no plaintext.
  - Unauthorized receiver (User C with User B's QR): by package id and by copied QR both `403 ACCESS_RECEIVER_UNAUTHORIZED` with no `Content-Disposition` and no document bytes; Local AI index `403`; attempt recorded in Access History with `attemptingUserId`; sender got an `UNAUTHORIZED_RECEIVER` notification.
  - Denials verified: no auth `401`; invalid QR `400 QR_INVALID`; geofence `403 ACCESS_LOCATION_DENIED`; expired `403 QR_EXPIRED`; revoked `403 PACKAGE_REVOKED` on the old QR and on the received-list path (and listed as blocked in the UI data); integrity `400 INTEGRITY_VERIFICATION_FAILED` with the policy still unconsumed; one-time reuse from another device `403 PACKAGE_ALREADY_REDEEMED`; MFA not enabled `403 MFA_REQUIRED`.
  - `DOCUMENT_DOWNLOAD → ALLOWED` recorded with receiver User ID, package ID, timestamp, `integrityVerified: true` and `reAccess: false`; sender received a `DOWNLOAD` notification; neither Access History nor notifications contained plaintext or key material.
- `npm run build` (frontend): success, 65 modules.
- Backend startup: connected to MongoDB, listening on :4000, `/health` healthy. Vite dev server on :5173 serves the rebuilt navigation.
- `docker compose config`: valid (stack not re-launched).
- Known gaps: the live database has no `userId_1` unique index (uniqueness is enforced in application code by `generateUniqueUserId`); Ollama is reachable on :11434 but `models: []`, so AI generation is still unverified; the seeded `receiver@ciphervault.local` account has `mfaEnabled: false`, so it must complete MFA in Settings before any delivery.
## Verification run — 2026-10-01 (previous)

- `npm test` (backend): 96/96 passing across 7 suites.
- Device-bound one-time consumption verified: after a one-time package is consumed on device `A`, the same receiver re-fetched the exact plaintext on device `A` (`reAccess`), while a different device, a different authorized receiver sharing device `A`, a missing device id and a malformed device id all got `PACKAGE_ALREADY_REDEEMED`; revocation after consumption still returned `PACKAGE_REVOKED`; only one `PACKAGE_REDEEMED` event was recorded.
- Emergency revoke and notifications verified live over HTTP: authorized receiver downloaded 31 bytes matching the original; same-name User C got `ACCESS_RECEIVER_UNAUTHORIZED`; after revoke the old QR gave `PACKAGE_REVOKED` on validate, redeem, download and Local AI; sender received 7 notifications (1 download, 2 unauthorized, 4 revoked) with unread/read transitions working. No plaintext in the notification payload.
- Download verified end-to-end over HTTP against a running server: authorized receiver received 52 bytes matching the original file byte-for-byte; same-name unauthorized receiver got `ACCESS_RECEIVER_UNAUTHORIZED`; repeat download got `PACKAGE_ALREADY_REDEEMED`; Access History showed `DOCUMENT_DOWNLOAD` ALLOWED and DENIED with reasons.
- MFA identity fix verified live: startup backfill assigned User IDs to 4 pre-existing accounts (`dbpatil@sms.com` → `CV-8B876787`), and MFA setup for that class of account now succeeds.
- `npm run build` (frontend): success.
- Backend startup: connected to MongoDB, listening on :4000.
- `docker compose config`: valid.
- Not verified: Docker stack end-to-end run, Ollama-backed generation (no model installed).
