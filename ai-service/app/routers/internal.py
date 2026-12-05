import base64
import logging

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.core.config import get_settings
from app.core.security import require_shared_secret
from app.services.extraction import (
    AI_INDEXING_FAILED,
    DOCUMENT_READ_FAILED,
    ExtractionError,
    chunk_document_pages,
    extract_document,
)
from app.services.rag import (
    best_distance,
    build_source_references,
    index_chunks,
    retrieve,
    select_context,
)
from app.services.ollama_client import (
    NOT_FOUND_ANSWER,
    generate_answer,
    generate_summary,
    strip_page_references,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/internal", dependencies=[Depends(require_shared_secret)])

# The server checks that refusal so an unsupported question can never be shown
# together with source references that imply the document supported it.
REFUSAL_MARKERS = (
    "not found in the document",
    "not found in this document",
    "cannot find",
    "could not find",
    "can't find",
    "not in the document",
    "not in the excerpts",
    "not in the context",
    "no information",
    "not provided",
    "does not contain",
    "doesn't contain",
    "do not contain",
    "doesn't mention",
    "does not mention",
    "not mentioned",
    "unable to find",
    "insufficient information",
    "not enough information",
)

# Anything this loose would silently mark a perfectly good answer as a refusal.
REFUSAL_MAX_LENGTH = 220


def _model_hint() -> str:
    return get_settings().OLLAMA_MODEL


def _is_refusal(answer: str) -> bool:
    lowered = (answer or "").strip().lower()
    if not lowered:
        return True
    if lowered.startswith(NOT_FOUND_ANSWER.lower()):
        return True
    # Only a short answer is treated as a refusal, so a legitimate answer that
    # happens to mention "no information" is not thrown away.
    if len(lowered) > REFUSAL_MAX_LENGTH:
        return False
    return any(marker in lowered for marker in REFUSAL_MARKERS)


class IndexRequest(BaseModel):
    collection_name: str = Field(min_length=3)
    filename: str
    mime_type: str
    content_base64: str
    document_id: str = ""


class ChatRequest(BaseModel):
    collection_name: str
    question: str = Field(min_length=1, max_length=2000)


class SummaryRequest(BaseModel):
    collection_name: str


@router.post("/index")
async def index_document(body: IndexRequest):
    try:
        try:
            content = base64.b64decode(body.content_base64, validate=True)
        except Exception as exc:
            raise ExtractionError(
                DOCUMENT_READ_FAILED,
                "The decrypted document could not be read from the request payload.",
            ) from exc

        result = extract_document(body.filename, body.mime_type, content)
        chunks = chunk_document_pages(
            result.pages,
            document_id=body.document_id or body.collection_name,
            file_name=body.filename,
        )
        if not chunks:
            raise ExtractionError(
                AI_INDEXING_FAILED,
                "No extractable text was found in this document, so it cannot be indexed.",
            )

        # Storage happens last, so a document is only reported as indexed when
        # extraction, chunking, embedding and persistence all succeeded.
        count = index_chunks(body.collection_name, chunks)
        page_count = len({page.page_number for page in result.pages})
        return {
            "success": True,
            "chunk_count": count,
            "page_count": page_count,
            "document_type": result.document_type,
            "used_ocr": result.used_ocr,
            "ocr_pages": result.ocr_pages,
            "ocr_confidence": (
                round(result.min_confidence, 3) if result.min_confidence is not None else None
            ),
            "message": "Indexed",
        }
    except HTTPException:
        raise
    except ExtractionError as exc:
        # The real reason is surfaced instead of a single generic AI failure.
        logger.warning("Indexing stopped: %s (%s)", exc.message, exc.code)
        raise HTTPException(
            status_code=503,
            detail={"message": exc.message, "errorCode": exc.code},
        ) from exc
    except MemoryError as exc:
        logger.warning("Indexing ran out of memory")
        raise HTTPException(
            status_code=503,
            detail={
                "message": "Local AI ran out of memory while indexing. Close other applications and retry.",
                "errorCode": AI_INDEXING_FAILED,
            },
        ) from exc
    except ValueError as exc:
        # index_chunks refuses empty input rather than creating an empty index.
        logger.warning("Indexing stopped: %s", exc)
        raise HTTPException(
            status_code=503,
            detail={"message": str(exc), "errorCode": AI_INDEXING_FAILED},
        ) from exc
    except Exception as exc:
        logger.exception("Index failed")
        raise HTTPException(
            status_code=500,
            detail={"message": "Indexing failed", "errorCode": AI_INDEXING_FAILED},
        ) from exc


def _context_and_sources(hits, collection_name):
    """Split retrieved hits into model context and their metadata.

    Also reports whether the relevance gate was relaxed, because the citations
    must be built from exactly the chunks the model was shown.
    """
    relevant, relaxed = select_context(hits, collection_name)
    contexts = [hit.get("text", "") for hit in relevant if hit.get("text")]
    return contexts, relevant, relaxed


@router.post("/chat")
async def chat(body: ChatRequest):
    try:
        hits = retrieve(body.collection_name, body.question)
        contexts, relevant, relaxed = _context_and_sources(hits, body.collection_name)

        if not contexts:
            # Nothing retrieved is close enough to the question. The model is not
            # called at all, because asking a small local model about unrelated
            # text is exactly how a plausible but invented answer appears.
            logger.info(
                "Refusing answer: no relevant context (best distance %s)",
                best_distance(hits),
            )
            return {
                "success": True,
                "answer": NOT_FOUND_ANSWER,
                "grounded": False,
                "sources": [],
                "chunks_used": 0,
                "relevance": None,
            }

        answer = await generate_answer(body.question, contexts, relevant)
        if _is_refusal(answer):
            return {
                "success": True,
                "answer": NOT_FOUND_ANSWER,
                "grounded": False,
                "sources": [],
                "chunks_used": len(contexts),
                "relevance": best_distance(relevant),
            }

        answer = strip_page_references(answer)
        sources = build_source_references(relevant, respect_relevance=not relaxed)
        return {
            "success": True,
            "answer": answer,
            "grounded": bool(sources),
            "sources": sources,
            "chunks_used": len(contexts),
            "relevance": best_distance(relevant),
        }
    except RuntimeError as exc:
        code = str(exc) if str(exc) in ("OLLAMA_UNAVAILABLE", "AI_SERVICE_UNAVAILABLE") else "OLLAMA_UNAVAILABLE"
        raise HTTPException(
            status_code=503,
            detail={
                "message": f"Local Ollama AI model service is unavailable. Please verify 'ollama serve' and model '{_model_hint()}' are running locally.",
                "errorCode": code,
            },
        ) from exc
    except Exception as exc:
        logger.exception("Chat failed")
        raise HTTPException(
            status_code=500,
            detail={"message": "Chat failed", "errorCode": "AI_SERVICE_UNAVAILABLE"},
        ) from exc


@router.post("/summary")
async def summary(body: SummaryRequest):
    try:
        hits = retrieve(body.collection_name, "Summarize the entire document", top_k=8)
        # A summary deliberately spans the document, so relevance filtering would
        # throw away most of it. Duplicates are still removed by retrieve().
        contexts = [hit.get("text", "") for hit in hits]
        if not contexts:
            return {
                "success": True,
                "summary": NOT_FOUND_ANSWER,
                "sources": [],
                "chunks_used": 0,
            }
        text = await generate_summary(contexts, hits)
        text = strip_page_references(text)
        return {
            "success": True,
            "summary": text,
            # Every page is in scope for a summary, so the relevance gate that
            # protects a question does not apply to its citations.
            "sources": build_source_references(hits, max_sources=8, respect_relevance=False),
            "chunks_used": len(contexts),
        }
    except RuntimeError as exc:
        code = str(exc) if str(exc) in ("OLLAMA_UNAVAILABLE", "AI_SERVICE_UNAVAILABLE") else "OLLAMA_UNAVAILABLE"
        raise HTTPException(
            status_code=503,
            detail={
                "message": f"Local Ollama AI model service is unavailable. Please verify 'ollama serve' and model '{_model_hint()}' are running locally.",
                "errorCode": code,
            },
        ) from exc
    except Exception as exc:
        logger.exception("Summary failed")
        raise HTTPException(
            status_code=500,
            detail={"message": "Summary failed", "errorCode": "AI_SERVICE_UNAVAILABLE"},
        ) from exc
