import logging
import re
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, List, Optional

import chromadb
from chromadb.config import Settings as ChromaSettings
from sentence_transformers import SentenceTransformer

from app.core.config import get_settings

logger = logging.getLogger(__name__)

# At most this many chunks from one page reach the model, so a long page cannot
# crowd out the second page a multi-part question needs.
MAX_CHUNKS_PER_PAGE = 2

# A document this small is effectively its own retrieval set, so chunk
# similarity cannot decide whether it is on topic. Measured on a 155-character
# screenshot, a broad but answerable question scored 0.68-0.79 while an unrelated
# one scored 0.67: the two are not separable by distance alone.
SMALL_DOCUMENT_CHUNKS = 3
# Only clearly unrelated content is rejected at this size; the model then decides,
# and it refused 4 out of 4 unsupported questions when shown the whole document.
SMALL_DOCUMENT_MAX_DISTANCE = 0.95

_WORD_RE = re.compile(r"[a-z0-9]+")

# Extremely common words carry no retrieval signal.
_STOP_WORDS = frozenset(
    """a an the and or of to in on for with is are was were be been being this that these
    those it its as at by from we you they he she them our your their do does did what which
    who whom how when where why not no yes if then than there here about into over under""".split()
)


def _content_words(text: str) -> frozenset:
    return frozenset(
        word for word in _WORD_RE.findall((text or "").lower()) if word not in _STOP_WORDS
    )


@lru_cache
def get_embedder() -> SentenceTransformer:
    settings = get_settings()
    return SentenceTransformer(settings.EMBEDDING_MODEL)


@lru_cache
def get_chroma():
    settings = get_settings()
    persist = Path(settings.CHROMA_PERSIST_DIR)
    if not persist.is_absolute():
        persist = Path(__file__).resolve().parents[3] / persist
    persist.mkdir(parents=True, exist_ok=True)
    return chromadb.PersistentClient(
        path=str(persist),
        settings=ChromaSettings(anonymized_telemetry=False),
    )


def _chunk_metadata(chunk: Dict[str, Any], index: int) -> Dict[str, Any]:
    """Metadata stored beside every vector. Only verifiable facts, no paths."""
    metadata: Dict[str, Any] = {
        "chunk_id": str(chunk.get("chunk_id") or f"chunk-{index}"),
        "chunk_index": index,
    }
    if chunk.get("page_number") is not None:
        metadata["page_number"] = int(chunk["page_number"])
    if chunk.get("document_id"):
        metadata["document_id"] = str(chunk["document_id"])
    if chunk.get("file_name"):
        metadata["file_name"] = str(chunk["file_name"])
    if chunk.get("section"):
        metadata["section"] = str(chunk["section"])[:200]
    if chunk.get("source_kind"):
        metadata["source_kind"] = str(chunk["source_kind"])
    if chunk.get("source"):
        metadata["source"] = str(chunk["source"])[:40]
    if chunk.get("char_start") is not None:
        metadata["char_start"] = int(chunk["char_start"])
    if chunk.get("char_end") is not None:
        metadata["char_end"] = int(chunk["char_end"])
    return metadata


def _embedding_text(chunk: Dict[str, Any]) -> str:
    """Text actually embedded.

    The section heading carries the topic, so a question phrased with the
    heading's words still matches the body it introduces. The heading is not
    added to the stored text, which keeps chunk offsets meaningful.
    """
    body = chunk.get("text", "")
    section = str(chunk.get("section") or "").strip()
    if section and not body.lstrip().startswith(section):
        return f"{section}\n{body}"
    return body


def index_chunks(collection_name: str, chunks: Any) -> int:
    """Index chunks with their source metadata.

    ``chunks`` may be plain strings or chunk dicts from
    :func:`app.services.extraction.chunk_document_pages`.
    """
    if not chunks:
        raise ValueError("No text chunks to index")
    normalized: List[Dict[str, Any]] = [
        {"text": chunk} if isinstance(chunk, str) else chunk for chunk in chunks
    ]
    texts = [chunk.get("text", "") for chunk in normalized]
    if not any(text.strip() for text in texts):
        raise ValueError("No text chunks to index")

    client = get_chroma()
    embedder = get_embedder()
    try:
        client.delete_collection(collection_name)
    except Exception:
        pass
    collection = client.get_or_create_collection(name=collection_name, metadata={"hnsw:space": "cosine"})
    embeddings = embedder.encode(
        [_embedding_text(chunk) for chunk in normalized], show_progress_bar=False
    ).tolist()
    metadatas = [_chunk_metadata(chunk, i) for i, chunk in enumerate(normalized)]
    ids = [f"chunk-{i}" for i in range(len(texts))]
    collection.add(ids=ids, documents=texts, embeddings=embeddings, metadatas=metadatas)
    return len(texts)


def _is_near_duplicate(candidate: str, kept: List[str], threshold: float) -> bool:
    """True when two chunks say substantially the same thing.

    Overlapping chunk windows routinely produce two nearly identical passages.
    Feeding both to the model wastes context and invites contradictory answers.
    """
    candidate_words = _content_words(candidate)
    if not candidate_words:
        return False
    for existing in kept:
        existing_words = _content_words(existing)
        if not existing_words:
            continue
        overlap = len(candidate_words & existing_words)
        union = len(candidate_words | existing_words)
        if union and overlap / union >= threshold:
            return True
    return False


def retrieve(
    collection_name: str,
    question: str,
    top_k: Optional[int] = None,
) -> List[Dict[str, Any]]:
    """Return the distinct chunks used as context, best first.

    Near-duplicate chunks and repeated chunks from the same page are dropped so
    the model is not handed the same paragraph three times, and so a question
    needing two pages still receives both.
    """
    settings = get_settings()
    limit = int(top_k or settings.RETRIEVAL_TOP_K)
    # Over-fetch, then narrow, so de-duplication cannot leave the model short.
    fetch = max(limit + 4, limit * 3)

    client = get_chroma()
    embedder = get_embedder()
    collection = client.get_or_create_collection(name=collection_name)
    embedding = embedder.encode([question], show_progress_bar=False).tolist()[0]
    result = collection.query(query_embeddings=[embedding], n_results=fetch)

    docs = (result.get("documents") or [[]])[0]
    metadatas = (result.get("metadatas") or [[]])[0] or []
    ids = (result.get("ids") or [[]])[0] or []
    distances = (result.get("distances") or [[]])[0] or []

    hits: List[Dict[str, Any]] = []
    for position, doc in enumerate(docs):
        metadata = dict(metadatas[position] or {}) if position < len(metadatas) else {}
        hit: Dict[str, Any] = {"text": doc}
        if position < len(ids):
            hit["id"] = ids[position]
        distance = distances[position] if position < len(distances) else None
        if distance is not None:
            hit["distance"] = float(distance)
            # Cosine distance is 1 - similarity; this is what the gates read.
            hit["similarity"] = 1.0 - float(distance)
        hit.update({k: v for k, v in metadata.items() if v is not None})
        hits.append(hit)

    return _diversify(hits, limit, float(settings.RETRIEVAL_DUPLICATE_THRESHOLD))


def _diversify(hits: List[Dict[str, Any]], limit: int, duplicate_threshold: float) -> List[Dict[str, Any]]:
    """Drop near-duplicates and per-page repeats while keeping the best order."""
    kept: List[Dict[str, Any]] = []
    kept_texts: List[str] = []
    per_page: Dict[Any, int] = {}
    deferred: List[Dict[str, Any]] = []

    for hit in hits:
        text = hit.get("text") or ""
        if not text.strip():
            continue
        if _is_near_duplicate(text, kept_texts, duplicate_threshold):
            continue
        page = hit.get("page_number")
        if per_page.get(page, 0) >= MAX_CHUNKS_PER_PAGE:
            deferred.append(hit)
            continue
        per_page[page] = per_page.get(page, 0) + 1
        kept.append(hit)
        kept_texts.append(text)
        if len(kept) >= limit:
            return kept

    # Only if the page cap left the model with too little context.
    for hit in deferred:
        if len(kept) >= limit:
            break
        kept.append(hit)
    return kept


def collection_size(collection_name: str) -> Optional[int]:
    try:
        return int(get_chroma().get_or_create_collection(name=collection_name).count())
    except Exception:  # pragma: no cover - defensive
        logger.debug("Could not read collection size", exc_info=True)
        return None


def _within(distance: Any, limit: float) -> bool:
    if distance is None or not isinstance(distance, (int, float)):
        # No score recorded, so relevance cannot be disproved.
        return True
    return float(distance) <= limit


def select_context(
    hits: List[Dict[str, Any]],
    collection_name: Optional[str] = None,
    max_distance: Optional[float] = None,
) -> tuple:
    """Chunks that may be used as context, plus whether the gate was relaxed.

    The strict absolute gate is the normal path. For a document small enough that
    the whole retrieval set *is* the document, distance cannot separate a broad
    question from an unrelated one, so the gate degrades to a loose sanity bound
    and the model is asked to refuse instead. Refusing is still enforced by the
    caller, which checks the answer before publishing any citation.
    """
    relevant = filter_relevant(hits, max_distance)
    if relevant:
        return relevant, False
    if collection_name is None:
        return relevant, False
    size = collection_size(collection_name)
    if size is None or size > SMALL_DOCUMENT_CHUNKS:
        return relevant, False
    relaxed = [
        hit for hit in hits if _within(hit.get("distance"), SMALL_DOCUMENT_MAX_DISTANCE)
    ]
    return relaxed, bool(relaxed)


def best_distance(hits: List[Dict[str, Any]]) -> Optional[float]:
    values = [hit["distance"] for hit in hits if isinstance(hit.get("distance"), (int, float))]
    return min(values) if values else None


def filter_relevant(
    hits: List[Dict[str, Any]],
    max_distance: Optional[float] = None,
) -> List[Dict[str, Any]]:
    """Keep only chunks close enough to the question to be evidence.

    This is an absolute threshold, deliberately. A relative rule such as "best
    result plus a margin" admits the entire document whenever every candidate is
    irrelevant, which is exactly when an answer must be refused.
    """
    limit = float(
        max_distance if max_distance is not None else get_settings().RETRIEVAL_MAX_DISTANCE
    )
    return [hit for hit in hits if _within(hit.get("distance"), limit)]


def build_source_references(
    hits: List[Dict[str, Any]],
    max_sources: int = 3,
    distance_tolerance: Optional[float] = None,
    respect_relevance: bool = True,
) -> List[Dict[str, Any]]:
    """Deduplicated, ordered source references built only from retrieved chunks.

    Only chunks that were actually retrieved and used as context appear here,
    and weak matches are dropped so an answer is never padded with unrelated
    pages. Page numbers come from stored chunk metadata, never from the model.

    With ``respect_relevance`` the absolute relevance gate is applied inside this
    function too, so an unanswerable question cannot produce citations even if a
    caller forgets to filter first. A whole-document summary turns it off, since
    every page is legitimately in scope there.
    """
    scored = [hit for hit in hits if hit.get("text")]
    if respect_relevance:
        scored = filter_relevant(scored)
    tolerance = (
        float(distance_tolerance)
        if distance_tolerance is not None
        else float(get_settings().RETRIEVAL_SOURCE_TOLERANCE)
    )
    distances = [hit["distance"] for hit in scored if isinstance(hit.get("distance"), (int, float))]
    if distances:
        best = min(distances)
        ceiling = best + tolerance
        scored = [
            hit
            for hit in scored
            if not isinstance(hit.get("distance"), (int, float)) or hit["distance"] <= ceiling
        ]

    references: List[Dict[str, Any]] = []
    seen = set()
    for hit in sorted(
        scored,
        key=lambda h: h.get("distance", 0.0) if isinstance(h.get("distance"), (int, float)) else 0.0,
    ):
        page = hit.get("page_number")
        file_name = hit.get("file_name") or ""
        key = (file_name, page)
        if key in seen:
            continue
        seen.add(key)
        references.append(
            {
                "documentId": hit.get("document_id") or None,
                "fileName": file_name or None,
                "pageNumber": int(page) if isinstance(page, (int, float)) else None,
                "chunkId": hit.get("chunk_id") or hit.get("id") or None,
                "section": hit.get("section") or None,
                "sourceKind": hit.get("source_kind") or None,
            }
        )
        if len(references) >= max_sources:
            break
    references.sort(key=lambda ref: (ref.get("fileName") or "", ref.get("pageNumber") or 0))
    return [ref for ref in references if ref.get("fileName") or ref.get("pageNumber")]
