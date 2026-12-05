"""End-to-end tests for the local model stage.

These require a running Ollama with the configured model. Without one the whole
module is skipped rather than reporting a false failure.

Run from the ai-service directory:

    python -m pytest tests/test_ai_qwen.py -v
"""

from __future__ import annotations

import asyncio
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.config import get_settings
from app.main import app
from app.services.extraction import chunk_document_pages, extract_document
from app.services.ollama_client import NOT_FOUND_ANSWER, check_ollama_status, generate_answer
from app.services.rag import build_source_references, filter_relevant, index_chunks, retrieve
from tests.make_fixtures import build_all

FIXTURE_DIR = Path(__file__).resolve().parent / "_generated"
COLLECTION = "test_qwen_text_multipage"


def normalise(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (text or "").lower()).strip()


def contains(haystack: str, needle: str) -> bool:
    return normalise(needle) in normalise(haystack)


@pytest.fixture(scope="session")
def ollama_available() -> bool:
    status = asyncio.run(check_ollama_status())
    if not (status.get("available") and status.get("model_available")):
        pytest.skip(f"Ollama unavailable: {status.get('reason')}")
    return True


@pytest.fixture(scope="session", autouse=True)
def fixtures() -> Path:
    if not (FIXTURE_DIR / "text_multipage.pdf").exists():
        build_all(FIXTURE_DIR)
    return FIXTURE_DIR


@pytest.fixture(scope="session")
def indexed(fixtures):
    path = fixtures / "text_multipage.pdf"
    result = extract_document(path.name, "application/pdf", path.read_bytes())
    chunks = chunk_document_pages(
        result.pages, document_id="doc-qwen", file_name=path.name
    )
    index_chunks(COLLECTION, chunks)
    return path.name


def ask(question: str) -> dict:
    """Run the same path the API uses and return the response body."""
    hits = retrieve(COLLECTION, question)
    relevant = filter_relevant(hits)
    if not relevant:
        return {"answer": NOT_FOUND_ANSWER, "sources": [], "grounded": False}
    answer = asyncio.run(generate_answer(question, [h["text"] for h in relevant], relevant))
    from app.routers.internal import _is_refusal
    from app.services.ollama_client import strip_page_references

    if _is_refusal(answer):
        return {"answer": NOT_FOUND_ANSWER, "sources": [], "grounded": False}
    return {
        "answer": strip_page_references(answer),
        "sources": build_source_references(relevant),
        "grounded": True,
    }


# --------------------------------------------------------------------------
# Answers must come from the document.
# --------------------------------------------------------------------------
def test_answer_present_is_read_from_the_document(ollama_available, indexed):
    result = ask("Which encryption algorithm does Cipher Vault use?")
    assert result["grounded"], "a supported question produced no citations"
    assert contains(result["answer"], "AES-256-GCM"), result["answer"]


def test_table_lookup_answer_and_page(ollama_available, indexed):
    result = ask("What is the rotation interval for the AES data key?")
    assert contains(result["answer"], "90 days"), result["answer"]
    pages = [source["pageNumber"] for source in result["sources"]]
    assert 3 in pages, f"expected page 3 to be cited, got {pages}"


def test_multi_page_question_combines_both_pages(ollama_available, indexed):
    result = ask(
        "How long are access tokens valid, and how often is the AES data key rotated?"
    )
    assert contains(result["answer"], "15 minutes"), result["answer"]
    assert contains(result["answer"], "90 days"), result["answer"]
    pages = {source["pageNumber"] for source in result["sources"]}
    assert {2, 3} <= pages, f"expected pages 2 and 3 to be cited, got {sorted(pages)}"


def test_recovery_location_answer_and_page(ollama_available, indexed):
    result = ask("Where is the master recovery phrase stored?")
    assert "safe deposit box" in normalise(result["answer"]), result["answer"]
    pages = [source["pageNumber"] for source in result["sources"]]
    assert 4 in pages, f"expected page 4 to be cited, got {pages}"


# --------------------------------------------------------------------------
# Absent information must never be invented.
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    "question",
    [
        "How many backup tapes are kept in the offsite storage facility?",
        "What is the CEO's personal mobile phone number?",
        "Which cloud provider hosts the production database?",
    ],
)
def test_absent_information_returns_the_exact_refusal(ollama_available, indexed, question):
    result = ask(question)
    assert result["answer"] == NOT_FOUND_ANSWER, result["answer"]
    assert result["sources"] == []
    assert result["grounded"] is False


def test_the_model_never_invents_a_page_number(ollama_available, indexed):
    for question in (
        "Which encryption algorithm does Cipher Vault use?",
        "What is the rotation interval for the AES data key?",
        "Where is the master recovery phrase stored?",
    ):
        answer = ask(question)["answer"]
        assert not re.search(r"\b(?:page|pages|p\.)\s*#?\s*\d+", answer, flags=re.IGNORECASE), (
            f"the model cited a page for {question!r}: {answer}"
        )


def test_page_references_come_from_chunk_metadata(ollama_available, indexed):
    result = ask("How long is an access token valid?")
    for source in result["sources"]:
        assert source["fileName"] == indexed
        assert isinstance(source["pageNumber"], int)
        assert source["chunkId"]
        # Presentation fields only: no raw content is forwarded.
        assert set(source) <= {
            "documentId",
            "fileName",
            "pageNumber",
            "chunkId",
            "section",
            "sourceKind",
        }


def test_answers_are_deterministic(ollama_available, indexed):
    first = ask("What is the rotation interval for the AES data key?")["answer"]
    second = ask("What is the rotation interval for the AES data key?")["answer"]
    assert first == second


def test_a_screenshot_question_is_answered_but_still_bounded(ollama_available, fixtures):
    """A single-chunk document must not be refused just because it is short.

    Relaxing the relevance gate must not make the service answer anything. Both
    questions run against the same collection and a single OCR pass, because
    EasyOCR's detector plus a resident Ollama model is the memory ceiling here.
    """
    path = fixtures / "screenshot.png"
    result = extract_document(path.name, "image/png", path.read_bytes())
    chunks = chunk_document_pages(result.pages, document_id="doc-shot", file_name=path.name)
    collection = "test_qwen_screenshot"
    index_chunks(collection, chunks)

    http = TestClient(app)
    headers = {"X-AI-Service-Secret": get_settings().AI_SERVICE_SHARED_SECRET}

    answered = http.post(
        "/internal/chat",
        headers=headers,
        json={"collection_name": collection, "question": "Which settings does the screenshot show?"},
    )
    assert answered.status_code == 200
    body = answered.json()
    assert body["answer"] != NOT_FOUND_ANSWER, "a short document was wrongly refused"
    assert contains(body["answer"], "Auto lock timeout"), body["answer"]

    refused = http.post(
        "/internal/chat",
        headers=headers,
        json={"collection_name": collection, "question": "What is the database host address?"},
    )
    assert refused.status_code == 200
    body = refused.json()
    assert body["answer"] == NOT_FOUND_ANSWER, body["answer"]
    assert body["sources"] == []


# --------------------------------------------------------------------------
# HTTP contract.
# --------------------------------------------------------------------------
@pytest.fixture
def client():
    return TestClient(app)


def secret_headers() -> dict:
    return {"X-AI-Service-Secret": get_settings().AI_SERVICE_SHARED_SECRET}


def test_ai_service_rejects_requests_without_the_shared_secret(client):
    response = client.post("/internal/chat", json={"collection_name": "x", "question": "hi"})
    assert response.status_code == 401
    assert response.json()["detail"]["errorCode"] == "AUTH_UNAUTHORIZED"


def test_index_reports_an_unreadable_payload(client):
    response = client.post(
        "/internal/index",
        headers=secret_headers(),
        json={
            "collection_name": "test_bad_payload",
            "filename": "a.pdf",
            "mime_type": "application/pdf",
            "content_base64": "!!!not-base64!!!",
            "document_id": "d",
        },
    )
    assert response.status_code == 503
    assert response.json()["detail"]["errorCode"] == "DOCUMENT_READ_FAILED"


def test_index_rejects_a_file_that_is_not_readable(client, fixtures):
    response = client.post(
        "/internal/index",
        headers=secret_headers(),
        json={
            "collection_name": "test_corrupt",
            "filename": "broken.pdf",
            "mime_type": "application/pdf",
            "content_base64": "bm90IGEgcGRmIGF0IGFsbA==",  # "not a pdf at all"
            "document_id": "d",
        },
    )
    assert response.status_code == 503
    assert response.json()["detail"]["errorCode"] == "PDF_EXTRACTION_FAILED"


def test_chat_refuses_without_calling_the_model_when_nothing_is_relevant(client, indexed, ollama_available):
    response = client.post(
        "/internal/chat",
        headers=secret_headers(),
        json={"collection_name": COLLECTION, "question": "What is the airspeed of a swallow?"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["answer"] == NOT_FOUND_ANSWER
    assert body["sources"] == []
    assert body["grounded"] is False


def test_chat_over_http_returns_metadata_derived_sources(client, indexed, ollama_available):
    response = client.post(
        "/internal/chat",
        headers=secret_headers(),
        json={"collection_name": COLLECTION, "question": "How long is an access token valid?"},
    )
    assert response.status_code == 200
    body = response.json()
    assert contains(body["answer"], "15 minutes"), body["answer"]
    assert body["sources"], "no source was cited for a supported question"
    assert body["sources"][0]["pageNumber"] == 2
    assert body["sources"][0]["fileName"] == indexed