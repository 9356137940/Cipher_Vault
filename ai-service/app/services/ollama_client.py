import asyncio
import logging
import re
from typing import Dict, List, Optional

import httpx

from app.core.config import get_settings

logger = logging.getLogger(__name__)

# The single sentence shown when the document does not support an answer. It is
# exact so the UI and the tests can rely on it.
NOT_FOUND_ANSWER = "The information was not found in the document."


async def check_ollama_status() -> dict:
    settings = get_settings()
    url = f"{settings.OLLAMA_BASE_URL.rstrip('/')}/api/tags"
    try:
        async with httpx.AsyncClient(timeout=3.0) as client:
            res = await client.get(url)
            if res.status_code == 200:
                models = [m.get("name", "") for m in res.json().get("models", [])]
                model_found = any(settings.OLLAMA_MODEL in m for m in models)
                return {
                    "available": True,
                    "model_available": model_found,
                    "target_model": settings.OLLAMA_MODEL,
                    "models": models,
                }
            return {
                "available": False,
                "model_available": False,
                "reason": f"Ollama HTTP {res.status_code}",
            }
    except Exception as exc:
        return {
            "available": False,
            "model_available": False,
            "reason": f"Ollama not reachable at {settings.OLLAMA_BASE_URL}: {str(exc)}",
        }


def _source_label(hit: Dict, position: int) -> str:
    """A human-readable provenance tag for one context chunk."""
    parts = []
    file_name = hit.get("file_name")
    page = hit.get("page_number")
    if file_name and page:
        parts.append(f"{file_name} - Page {page}")
    elif file_name:
        parts.append(str(file_name))
    elif page:
        parts.append(f"Page {page}")
    section = hit.get("section")
    if section and section != file_name:
        parts.append(f"section: {section}")
    tag = "; ".join(parts) if parts else "document"
    return f"[{position}] ({tag})"


def strip_page_references(answer: str) -> str:
    """Remove page references the model produced on its own.

    Page numbers must come from chunk metadata alone. A model that writes
    "Page 4" is guessing, because the excerpts it sees are numbered by position,
    not by page.
    """
    cleaned = re.sub(
        r"\s*[\(\[]?\b(?:page|pages|p\.)\s*#?\s*\d+(?:\s*[-–]\s*\d+)?[\)\]]?\s*",
        " ",
        answer or "",
        flags=re.IGNORECASE,
    )
    return re.sub(r"\s{2,}", " ", cleaned).strip()


def _numbered_context(contexts: List[str], sources: Optional[List[Dict]]) -> str:
    if sources:
        return "\n\n".join(
            f"{_source_label(source, index + 1)}\n{context}"
            for index, (source, context) in enumerate(zip(sources, contexts))
        )
    return "\n\n".join(f"[{index + 1}]\n{context}" for index, context in enumerate(contexts))


async def generate_answer(
    question: str,
    contexts: List[str],
    sources: Optional[List[Dict]] = None,
) -> str:
    """Ask the local model to answer strictly from the retrieved context."""
    if not contexts:
        return NOT_FOUND_ANSWER

    prompt = (
        "You are Cipher Vault's local document assistant. You answer questions about one "
        "confidential document using ONLY the excerpts supplied below.\n"
        "Rules you must follow:\n"
        "1. Use only facts that appear in the excerpts. Never use outside knowledge and never "
        "guess.\n"
        "2. If the excerpts do not contain the answer, reply with exactly: "
        f"\"{NOT_FOUND_ANSWER}\"\n"
        "3. Never mention or invent page numbers. Page numbers are added by the system, not "
        "by you.\n"
        "4. Be concise and factual. Do not repeat the question.\n"
        "5. If the answer spans several excerpts, combine them into one short answer.\n\n"
        f"Document excerpts:\n{_numbered_context(contexts, sources)}\n\n"
        f"Question: {question}\n"
        "Answer:"
    )
    return await _ollama_generate(prompt)


async def generate_summary(contexts: List[str], sources: Optional[List[Dict]] = None) -> str:
    if not contexts:
        return NOT_FOUND_ANSWER
    prompt = (
        "Summarize the following confidential document content clearly and concisely. "
        "Use only the supplied excerpts and do not invent facts. "
        "Never mention or invent page numbers.\n\n"
        f"Document excerpts:\n{_numbered_context(contexts, sources)}\n\nSummary:"
    )
    return await _ollama_generate(prompt)


async def _ollama_generate(prompt: str) -> str:
    settings = get_settings()
    url = f"{settings.OLLAMA_BASE_URL.rstrip('/')}/api/generate"
    payload = {
        "model": settings.OLLAMA_MODEL,
        "prompt": prompt,
        "stream": False,
        # Deterministic decoding: a factual question must not get a different
        # answer the second time it is asked.
        "options": {
            "temperature": 0.0,
            "top_p": 1.0,
            "top_k": 1,
            "repeat_penalty": 1.05,
            "num_predict": 512,
            "num_ctx": 8192,
        },
    }
    last_error: Optional[BaseException] = None
    for attempt in range(2):
        try:
            async with httpx.AsyncClient(timeout=300.0) as client:
                response = await client.post(url, json=payload)
                if response.status_code >= 500 and attempt == 0:
                    # Ollama answers 500 when it cannot allocate memory for the
                    # model, which happens right after a heavy OCR pass. That is
                    # transient, so one retry is worth more than an error.
                    logger.warning(
                        "Ollama returned %s; retrying once", response.status_code
                    )
                    last_error = httpx.HTTPStatusError(
                        f"Ollama HTTP {response.status_code}",
                        request=response.request,
                        response=response,
                    )
                    await asyncio.sleep(3.0)
                    continue
                response.raise_for_status()
                data = response.json()
                return (data.get("response") or "").strip() or "No response from local model."
        except Exception as exc:  # noqa: BLE001 - retried below, then reported
            last_error = exc
            if attempt == 0:
                logger.warning("Ollama request failed (%s); retrying once", exc)
                await asyncio.sleep(3.0)
                continue
            break

    logger.warning(f"Ollama unavailable: {last_error}")
    raise RuntimeError("OLLAMA_UNAVAILABLE") from last_error
