"""Measure each stage of the local AI pipeline separately.

The point is to find out where accuracy is actually lost, instead of guessing.
For every fixture the script reports, stage by stage:

  extraction  characters recovered, pages recovered
  OCR         what share of the expected phrases survived recognition
  chunking    chunk count, size distribution, page attribution
  retrieval   whether the chunk holding the answer was retrieved, and its rank
  qwen        whether the answer contains the expected term, only if enabled

Usage:

    python -m tests.diagnose_pipeline                 # all fixtures
    python -m tests.diagnose_pipeline --only text_pdf scanned_pdf
    python -m tests.diagnose_pipeline --qwen          # include the LLM stage
"""

from __future__ import annotations

import argparse
import re
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from tests.make_fixtures import QUESTIONS, build_all

from app.services.extraction import chunk_document_pages, extract_pages_from_bytes
from app.services.rag import build_source_references, index_chunks, retrieve

FIXTURE_DIR = Path(__file__).resolve().parent / "_generated"

# Each fixture is checked against the phrases that must survive into the index.
# The phrases are the exact answer terms from the source document.
FIXTURES: Dict[str, Dict[str, Any]] = {
    "text_pdf": {
        "file": "text_multipage.pdf",
        "mime": "application/pdf",
        "phrases": ["AES-256-GCM", "15 minutes", "90 days", "safe deposit box"],
        "expect_pages": 4,
    },
    "scanned_pdf": {
        "file": "scanned_multipage.pdf",
        "mime": "application/pdf",
        "phrases": ["15 minutes", "90 days"],
        "expect_pages": 2,
    },
    "png": {"file": "doc_clear.png", "mime": "image/png", "phrases": ["AES-256-GCM"]},
    "jpg": {"file": "doc_clear.jpg", "mime": "image/jpeg", "phrases": ["AES-256-GCM"]},
    "blurry": {"file": "doc_blurry.jpg", "mime": "image/jpeg", "phrases": ["AES-256-GCM"]},
    "rotated": {"file": "doc_rotated.jpg", "mime": "image/jpeg", "phrases": ["AES-256-GCM"]},
    "screenshot": {"file": "screenshot.png", "mime": "image/png", "phrases": ["auto lock timeout"]},
    "txt": {"file": "notes.txt", "mime": "text/plain", "phrases": ["two business days"]},
}

_COLLECTION_PREFIX = "diag_"


def _normalise(text: str) -> str:
    """Fold OCR noise so a correct read is not reported as a miss."""
    text = text.lower()
    text = text.replace("\u2019", "'").replace("\u2018", "'")
    text = re.sub(r"[^a-z0-9]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def _hit(needle: str, haystack: str) -> bool:
    return _normalise(needle) in _normalise(haystack)


def _missing(needle: str, haystack: str) -> bool:
    """True when the phrase did not survive at all."""
    return not _hit(needle, haystack)


def _ocr_ish(path: Path) -> bool:
    name = path.name.lower()
    return name.endswith((".png", ".jpg", ".jpeg")) or "scanned" in name


def run_fixture(name: str, spec: Dict[str, Any], root: Path, with_qwen: bool) -> Dict[str, Any]:
    path = root / spec["file"]
    result: Dict[str, Any] = {"fixture": name, "file": path.name}
    if not path.exists():
        result["error"] = "fixture missing"
        return result

    content = path.read_bytes()
    mime = spec["mime"]
    started = time.time()

    # Stage 1 and 2: extraction, and OCR only for the paths that need it.
    try:
        pages = extract_pages_from_bytes(path.name, mime, content)
    except Exception as exc:  # noqa: BLE001 - diagnosis reports the code
        result["stage_failed"] = "extraction"
        result["error"] = f"{type(exc).__name__}: {exc}"
        result["seconds"] = round(time.time() - started, 1)
        return result

    full_text = "\n".join(page.text for page in pages)
    result["extraction"] = {
        "pages": len(pages),
        "chars": len(full_text),
        "seconds": round(time.time() - started, 1),
        "kind": pages[0].kind if pages else None,
    }
    if "expect_pages" in spec and len(pages) != spec["expect_pages"]:
        result["extraction"]["page_mismatch"] = spec["expect_pages"]

    phrases = spec["phrases"]
    found = [p for p in phrases if _hit(p, full_text)]
    missing = [p for p in phrases if _missing(p, full_text)]
    result["ocr"] = {
        "needed": _ocr_ish(path),
        "found": found,
        "missing": missing,
        "score": f"{len(found)}/{len(phrases)}",
    }

    # Stage 3: chunking.
    chunks = chunk_document_pages(
        pages,
        document_id=f"doc_{name}",
        file_name=path.name,
    )
    sizes = [len(chunk["text"]) for chunk in chunks]
    result["chunking"] = {
        "count": len(chunks),
        "min": min(sizes) if sizes else 0,
        "max": max(sizes) if sizes else 0,
        "mean": round(sum(sizes) / len(sizes)) if sizes else 0,
        "pages": sorted({chunk["page_number"] for chunk in chunks}),
    }

    # Stage 4 and 5: embeddings, storage, retrieval.
    collection = f"{_COLLECTION_PREFIX}{name}"
    try:
        index_chunks(collection, chunks)
    except Exception as exc:  # noqa: BLE001
        result["stage_failed"] = "indexing"
        result["error"] = f"{type(exc).__name__}: {exc}"
        return result

    retrieval_rows: List[Dict[str, Any]] = []
    for item in QUESTIONS:
        hits = retrieve(collection, item["question"], top_k=4)
        joined = "\n".join(hit.get("text", "") for hit in hits)
        expected_pages = item["pages"] if item["pages"] else []
        if expected_pages:
            hit_pages = {hit.get("page_number") for hit in hits if hit.get("page_number")}
            correct = bool(set(expected_pages) & hit_pages)
            # Where the answer text actually sat, and where it ranked.
            ranking = [
                position
                for position, hit in enumerate(hits)
                if all(_hit(term, hit.get("text", "")) for term in item["answer_terms"])
            ]
            references = build_source_references(hits)
            retrieval_rows.append(
                {
                    "id": item["id"],
                    "ok": correct and bool(ranking),
                    "pages_returned": sorted(p for p in hit_pages if p),
                    "pages_expected": expected_pages,
                    "term_rank": ranking[0] if ranking else None,
                    "distances": [round(h.get("distance", -1), 3) for h in hits],
                    "cited_pages": [r.get("pageNumber") for r in references],
                }
            )
        else:
            retrieval_rows.append(
                {
                    "id": item["id"],
                    "ok": "n/a",
                    "distances": [round(h.get("distance", -1), 3) for h in hits],
                }
            )
    result["retrieval"] = retrieval_rows

    if with_qwen:
        import asyncio

        from app.services.ollama_client import generate_answer

        qwen_rows = []
        for item, row in zip(QUESTIONS, retrieval_rows):
            hits = retrieve(collection, item["question"], top_k=4)
            contexts = [h["text"] for h in hits]
            started_q = time.time()
            try:
                answer = asyncio.run(generate_answer(item["question"], contexts))
            except Exception as exc:  # noqa: BLE001
                qwen_rows.append({"id": item["id"], "error": str(exc)})
                continue
            if item["answer_terms"]:
                correct = all(_hit(term, answer) for term in item["answer_terms"])
                invented_page = bool(re.search(r"\bpage\s*\d+", answer.lower()))
                qwen_rows.append(
                    {
                        "id": item["id"],
                        "ok": correct,
                        "answer": answer[:220],
                        "model_invented_page": invented_page,
                        "seconds": round(time.time() - started_q, 1),
                    }
                )
            else:
                qwen_rows.append(
                    {
                        "id": item["id"],
                        "refused": True,
                        "answer": answer[:220],
                        "seconds": round(time.time() - started_q, 1),
                    }
                )
        result["qwen"] = qwen_rows

    return result


def _fmt(value: Any) -> str:
    return value if isinstance(value, str) else repr(value)


def report(results: List[Dict[str, Any]]) -> None:
    for result in results:
        print("=" * 78)
        print(f"FIXTURE {result['fixture']}  ({result['file']})")
        if result.get("error"):
            print(f"  !! {result.get('stage_failed', 'unknown')}: {result['error']}")
            continue
        extraction = result["extraction"]
        print(
            f"  extraction : {extraction['pages']} page(s), {extraction['chars']} chars, "
            f"kind={extraction['kind']}, {extraction['seconds']}s"
        )
        ocr = result["ocr"]
        print(f"  ocr        : score={ocr['score']} needed={ocr['needed']}")
        if ocr["missing"]:
            print(f"               MISSING -> {ocr['missing']}")
        chunking = result["chunking"]
        print(
            f"  chunking   : {chunking['count']} chunk(s), size min/mean/max="
            f"{chunking['min']}/{chunking['mean']}/{chunking['max']}, pages={chunking['pages']}"
        )
        for row in result["retrieval"]:
            if row["ok"] == "n/a":
                print(f"  retrieval  : {row['id']:<20} n/a  dist={row['distances']}")
            else:
                print(
                    f"  retrieval  : {row['id']:<20} {'PASS' if row['ok'] else 'FAIL'}  "
                    f"pages={row['pages_returned']} expected={row['pages_expected']} "
                    f"term_rank={row['term_rank']} cited={row['cited_pages']}"
                )
        for row in result.get("qwen", []):
            if "error" in row:
                print(f"  qwen       : {row['id']:<20} ERROR {row['error']}")
            else:
                flag = "PASS" if row.get("ok") or row.get("refused") else "FAIL"
                extra = " invented_page=True" if row.get("model_invented_page") else ""
                print(f"  qwen       : {row['id']:<20} {flag}  ({row['seconds']}s){extra}")
                print(f"               {row['answer']}")
    print("=" * 78)


def main() -> None:
    parser = argparse.ArgumentParser(description="Diagnose the Cipher Vault AI pipeline.")
    parser.add_argument("--out", default=str(FIXTURE_DIR))
    parser.add_argument("--only", nargs="*", default=None)
    parser.add_argument("--qwen", action="store_true", help="also run the local model")
    args = parser.parse_args()

    root = Path(args.out)
    if not (root / FIXTURES["text_pdf"]["file"]).exists():
        build_all(root)
        print(f"fixtures generated in {root}\n")

    names = args.only or list(FIXTURES)
    results = [run_fixture(name, FIXTURES[name], root, args.qwen) for name in names]
    report(results)


if __name__ == "__main__":
    main()