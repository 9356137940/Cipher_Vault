import logging

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from app.routers.internal import router as internal_router

from app.core.config import get_settings
from app.services.extraction import ocr_model_status
from app.services.ollama_client import check_ollama_status

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("cipher-vault-ai")

app = FastAPI(title="Cipher Vault Local AI", version="1.0.0")
app.include_router(internal_router)


@app.get("/health")
async def health():
    settings = get_settings()
    ollama_info = await check_ollama_status()
    return {
        "success": True,
        "message": "Cipher Vault AI healthy",
        "data": {
            "service": "ai-service",
            "ollama": ollama_info,
            # OCR is optional: text PDFs do not need it, image-only pages do.
            "ocr": ocr_model_status(),
            # The thresholds that decide whether recognised text is trustworthy
            # enough to index, exposed so a wrong answer can be traced to them.
            "pipeline": {
                "embedding_model": settings.EMBEDDING_MODEL,
                "ocr_min_confidence": settings.OCR_MIN_CONFIDENCE,
                "ocr_max_image_side": settings.OCR_MAX_IMAGE_SIDE,
                "chunk_target_chars": settings.CHUNK_TARGET_CHARS,
                "retrieval_top_k": settings.RETRIEVAL_TOP_K,
                "retrieval_max_distance": settings.RETRIEVAL_MAX_DISTANCE,
            },
        },
    }


@app.exception_handler(Exception)
async def unhandled(request: Request, exc: Exception):
    logger.exception("Unhandled AI error")
    return JSONResponse(
        status_code=500,
        content={
            "success": False,
            "message": "An unexpected AI service error occurred",
            "errorCode": "AI_SERVICE_UNAVAILABLE",
        },
    )
