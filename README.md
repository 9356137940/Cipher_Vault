# Cipher Vault

A zero-cloud secure document exchange platform using encrypted QR codes and localized AI intelligence.

## Stack

- **Frontend:** React.js + Chart.js (Vite)
- **Backend:** Node.js + Express.js + MongoDB/Mongoose
- **Local AI:** Python FastAPI + PyMuPDF + EasyOCR + Sentence Transformers + ChromaDB + Ollama (Qwen2.5 3B)
- **Crypto:** AES-256-GCM, SHA-256, HMAC-SHA-256
- **Auth:** JWT + TOTP MFA
- **Deploy:** Docker Compose

## Quick start (development)

### Prerequisites

- Node.js 20+
- Python 3.11+
- MongoDB 6+
- Docker (optional)
- Ollama with `qwen2.5:3b` pulled (for AI features)

### 1. Environment

```bash
cp .env.example .env
# Edit secrets before production use
```

### 2. Backend

```bash
cd backend
npm install
npm run dev
```

### 3. Frontend

```bash
cd frontend
npm install
npm run dev
```

### 4. Local AI service

```bash
cd ai-service
python -m venv .venv
# Windows:
.venv\Scripts\activate
pip install -r requirements.txt
uvicorn app.main:app --host 0.0.0.0 --port 8001 --reload
```

### 5. Ollama

```bash
ollama pull qwen2.5:3b
ollama serve
```

### Docker Compose

```bash
docker compose up --build
```

## Default demo accounts

Created by `npm run seed` in `backend/` (change passwords in real deployments):

| Email | Password | Role |
|-------|----------|------|
| sender@ciphervault.local | CipherVault!Sender1 | user |
| receiver@ciphervault.local | CipherVault!Receiver1 | user |
| admin@ciphervault.local | CipherVault!Admin1 | admin |

## Documentation

- `docs/DECISIONS.md` — architecture decisions
- `docs/API.md` — REST API
- `docs/SECURITY.md` — security notes
- `CryptaShare documents/` — original specifications

## Security order (receiver redemption)

Auth → token validation → **expiry** → geofence → one-time/revocation → integrity → decrypt → local AI

## Tests

```bash
cd backend && npm test
cd ai-service && pytest
```

## License

Academic / final-year project prototype. Not a certified security product.
