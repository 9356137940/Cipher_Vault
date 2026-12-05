import io
import logging
import os
import re
import sys
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

import fitz  # PyMuPDF
from PIL import Image, ImageOps, UnidentifiedImageError

from app.core.config import get_settings

logger = logging.getLogger(__name__)

_ocr_reader = None

# OCR problems are reported with distinct codes so the AI Workspace shows the
# real reason instead of one generic failure.
OCR_SERVICE_UNAVAILABLE = "OCR_SERVICE_UNAVAILABLE"
OCR_MODEL_UNAVAILABLE = "OCR_MODEL_UNAVAILABLE"
OCR_PROCESSING_FAILED = "OCR_PROCESSING_FAILED"
OCR_FAILED = "OCR_FAILED"
DOCUMENT_READ_FAILED = "DOCUMENT_READ_FAILED"
PDF_EXTRACTION_FAILED = "PDF_EXTRACTION_FAILED"
AI_INDEXING_FAILED = "AI_INDEXING_FAILED"

# Raster scale used only for pages that need OCR.
OCR_RENDER_ZOOM = 1.5

# How a document is classified so the UI and the AI Workspace can explain how
# the content was actually read.
DOCUMENT_TYPE_TEXT_PDF = "pdf_text"
DOCUMENT_TYPE_SCANNED_PDF = "pdf_scanned"
DOCUMENT_TYPE_MIXED_PDF = "pdf_mixed"
DOCUMENT_TYPE_IMAGE = "image"
DOCUMENT_TYPE_TEXT = "text"


class ExtractionError(RuntimeError):
    """Carries a machine-readable failure code up to the API boundary."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _ensure_utf8_console() -> None:
    """EasyOCR's download progress bar prints block characters.

    On a Windows console with a legacy code page (cp1252) that write raises
    ``UnicodeEncodeError`` from inside ``urllib``'s progress hook, which aborts
    the model download and surfaces as a misleading OCR failure.
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # pragma: no cover - stream already fixed
            logger.debug("Could not switch %s to utf-8", stream, exc_info=True)


def ocr_model_status() -> Dict[str, Any]:
    """Report whether the EasyOCR models are present, without loading them."""
    try:
        from easyocr.config import MODULE_PATH
    except Exception as exc:
        return {"available": False, "reason": f"EasyOCR not importable: {exc}"}
    model_dir = os.path.join(MODULE_PATH, "model")
    required = ["craft_mlt_25k.pth", "english_g2.pth"]
    missing = [name for name in required if not os.path.isfile(os.path.join(model_dir, name))]
    return {
        "available": not missing,
        "model_dir": model_dir,
        "missing": missing,
        "reason": None if not missing else f"Missing EasyOCR model files: {', '.join(missing)}",
    }


@dataclass
class ExtractedPage:
    """One addressable unit of a document.

    ``page_number`` is the real 1-based PDF page for PDFs. Formats without a
    page concept (plain text, single images) report a single page so callers
    never have to guess. ``source`` records how this page's text was obtained,
    which is what lets the index report a scanned PDF honestly.
    """

    page_number: int
    text: str
    section: Optional[str] = None
    kind: str = "page"
    source: str = "text"
    confidence: Optional[float] = None


@dataclass
class ExtractionResult:
    """Everything the indexer needs to describe how a document was read."""

    pages: List[ExtractedPage] = field(default_factory=list)
    document_type: str = DOCUMENT_TYPE_TEXT
    used_ocr: bool = False
    ocr_pages: List[int] = field(default_factory=list)
    min_confidence: Optional[float] = None


def _page_section(text: str) -> Optional[str]:
    """First non-empty short line of a page, used as a heading when present."""
    for raw_line in (text or "").splitlines():
        line = " ".join(raw_line.split()).strip()
        if not line:
            continue
        if len(line) <= 120:
            return line
        return None
    return None


def normalize_lines(text: str) -> List[str]:
    """Collapse runs of spaces inside a line while keeping the line breaks.

    Collapsing *all* whitespace into single spaces was destroying tables: a row
    like ``AES data key    90 days    Platform team`` lost every column boundary,
    so a question about one cell became unanswerable. Line structure is kept.
    """
    lines: List[str] = []
    for raw_line in (text or "").splitlines():
        line = re.sub(r"[ \t\f\v]+", " ", raw_line).strip()
        line = re.sub(r" *\u00a0 *", " ", line).strip()
        if line:
            lines.append(line)
    return lines


def _get_ocr():
    """Load the local EasyOCR reader, or raise a precise error code.

    A missing model file and a broken install are different problems, and neither
    may be reported as a generic OCR failure.
    """
    global _ocr_reader
    if _ocr_reader is not None:
        return _ocr_reader

    status = ocr_model_status()
    if not status["available"]:
        raise ExtractionError(
            OCR_MODEL_UNAVAILABLE,
            f"Local OCR models are not available ({status['reason']}). "
            "Run 'python -m app.tools.fetch_ocr_models' once while online.",
        )

    _ensure_utf8_console()
    _limit_torch_memory_footprint()
    try:
        import easyocr
    except Exception as exc:
        raise ExtractionError(OCR_SERVICE_UNAVAILABLE, f"EasyOCR could not be imported: {exc}") from exc

    last_error: Optional[BaseException] = None
    # The detector needs roughly 1 GB of free RAM. On a memory-constrained
    # machine that allocation can fail while other apps are shutting down, so a
    # short retry happens before the failure is reported.
    for attempt in range(2):
        try:
            _ocr_reader = easyocr.Reader(["en"], gpu=False, verbose=False)
            return _ocr_reader
        except MemoryError as exc:
            last_error = exc
        except RuntimeError as exc:
            if not _is_out_of_memory(exc):
                raise ExtractionError(OCR_SERVICE_UNAVAILABLE, f"Local OCR reader failed to start: {exc}") from exc
            last_error = exc
        except (OSError, IOError) as exc:
            # Includes a failed or interrupted model download.
            raise ExtractionError(OCR_MODEL_UNAVAILABLE, f"Local OCR model could not be loaded: {exc}") from exc
        except Exception as exc:
            raise ExtractionError(OCR_SERVICE_UNAVAILABLE, f"Local OCR reader failed to start: {exc}") from exc
        if attempt == 0:
            _release_torch_cache()
            time.sleep(2.0)

    raise ExtractionError(OCR_SERVICE_UNAVAILABLE, _memory_message("load the local OCR model", last_error)) from last_error


def _is_out_of_memory(exc: BaseException) -> bool:
    text = str(exc).lower()
    return "not enough memory" in text or "out of memory" in text or "cannot allocate" in text


def _limit_torch_memory_footprint() -> None:
    """Choose a torch thread count that does not make OCR unusably slow.

    Forcing a single thread cut recognition time roughly threefold (measured 54s
    versus 20s for one page on a 6-core machine) because EasyOCR's detector is
    compute bound. The thread count is now capped at 4 cores and can be pinned to
    1 through configuration on a machine that truly cannot spare the memory.
    """
    try:
        import torch

        settings = get_settings()
        requested = int(settings.OCR_TORCH_THREADS or 0)
        if requested > 0:
            threads = requested
        else:
            available = os.cpu_count() or 1
            threads = max(1, min(4, available))
        torch.set_num_threads(threads)
        try:
            torch.set_num_interop_threads(1)
        except RuntimeError:
            # Already initialised in this process.
            pass
        logger.info("OCR torch threads: %s", threads)
    except Exception:  # pragma: no cover - torch always present with EasyOCR
        logger.debug("Could not limit torch threads", exc_info=True)


def _release_torch_cache() -> None:
    try:
        import gc

        import torch

        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:  # pragma: no cover
        logger.debug("Could not release torch cache", exc_info=True)


def _available_memory_gb() -> Optional[float]:
    try:
        if os.name == "nt":
            import ctypes

            class MemoryStatusEx(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            status = MemoryStatusEx()
            status.dwLength = ctypes.sizeof(MemoryStatusEx)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return status.ullAvailPhys / (1024**3)
            return None
        page_size = os.sysconf("SC_PAGE_SIZE")
        pages = os.sysconf("SC_AVPHYS_PAGES")
        return (pages * page_size) / (1024**3)
    except Exception:  # pragma: no cover
        return None


def _memory_message(action: str, exc: Optional[BaseException] = None) -> str:
    free_gb = _available_memory_gb()
    detail = f" Only about {free_gb:.2f} GB of RAM is free." if free_gb is not None else ""
    cause = f" ({exc})" if exc else ""
    return (
        f"Not enough free memory to {action}{detail} Close memory-heavy applications "
        f"(browsers, editors) and index again; text PDFs do not need OCR."
        + (f" Cause:{cause}" if cause else "")
    )


def extract_text_from_bytes(filename: str, mime_type: str, content: bytes) -> str:
    return "\n".join(page.text for page in extract_pages_from_bytes(filename, mime_type, content))


def extract_pages_from_bytes(filename: str, mime_type: str, content: bytes) -> List[ExtractedPage]:
    return extract_document(filename, mime_type, content).pages


# Magic-byte signatures. The declared MIME type is trusted first, but a photo or
# PDF that arrives mislabelled is still read correctly instead of failing.
_SIGNATURES = (
    (b"%PDF", "pdf"),
    (b"\x89PNG\r\n\x1a\n", "image"),
    (b"\xff\xd8\xff", "image"),
    (b"GIF87a", "image"),
    (b"GIF89a", "image"),
    (b"BM", "image"),
    (b"II*\x00", "image"),
    (b"MM\x00*", "image"),
)


def _sniff_kind(content: bytes) -> str:
    head = content[:16]
    for signature, kind in _SIGNATURES:
        if head.startswith(signature):
            return kind
    # WebP is "RIFF" then "WEBP" four bytes later.
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image"
    return "unknown"


def extract_document(filename: str, mime_type: str, content: bytes) -> ExtractionResult:
    """Read any supported upload and report how it was read.

    A single entry point so the indexer, the tests and the API all classify a
    document the same way.
    """
    if not content:
        raise ExtractionError(DOCUMENT_READ_FAILED, "The decrypted document is empty.")

    lower = (filename or "").lower()
    kind: Optional[str] = None
    if mime_type == "application/pdf" or lower.endswith(".pdf"):
        kind = "pdf"
    elif mime_type.startswith("image/") or lower.endswith(
        (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff", ".gif")
    ):
        kind = "image"
    elif mime_type.startswith("text/") or lower.endswith((".txt", ".md", ".csv")):
        kind = "text"

    if kind is None:
        # Fall back to the bytes themselves rather than trusting the label.
        kind = _sniff_kind(content)
        if kind == "unknown":
            try:
                content.decode("utf-8")
                kind = "text"
            except UnicodeDecodeError:
                raise ExtractionError(
                    DOCUMENT_READ_FAILED,
                    f"Unsupported document type: {mime_type or 'unknown'} ({filename or 'unnamed'}). "
                    "Supported uploads are PDF, PNG, JPG, JPEG and plain text.",
                ) from None

    if kind == "pdf":
        return _extract_pdf(content)
    if kind == "image":
        return _extract_image(content)
    return _extract_plain_text(content)


def _extract_plain_text(content: bytes) -> ExtractionResult:
    text = content.decode("utf-8", errors="ignore")
    lines = normalize_lines(text)
    if not lines:
        raise ExtractionError(DOCUMENT_READ_FAILED, "The document contains no readable text.")
    body = "\n".join(lines)
    page = ExtractedPage(
        page_number=1,
        text=body,
        section=_page_section(body),
        kind="text",
        source="text",
    )
    return ExtractionResult(pages=[page], document_type=DOCUMENT_TYPE_TEXT, used_ocr=False)


def _extract_image(content: bytes) -> ExtractionResult:
    result = _ocr_image(content)
    if not result.text.strip():
        raise ExtractionError(
            OCR_FAILED,
            "No text could be recognised in this image. Upload a sharper or "
            "straightly oriented photo, or a PDF.",
        )
    _assert_confident(result, "this image")
    page = ExtractedPage(
        page_number=1,
        text=result.text,
        section=_page_section(result.text),
        kind="image",
        source="ocr",
        confidence=result.confidence,
    )
    return ExtractionResult(
        pages=[page],
        document_type=DOCUMENT_TYPE_IMAGE,
        used_ocr=True,
        ocr_pages=[1],
        min_confidence=result.confidence,
    )


def _needs_ocr(layer_text: str, page: "fitz.Page") -> bool:
    """Decide whether a page's built-in text layer can be trusted.

    An empty layer is the obvious case. The subtle one is a scanned page that
    carries a stray text layer from a previous OCR pass, a watermark, or a page
    number: the layer is non-empty, so the old code skipped OCR and indexed a
    header as if it were the whole page. Requiring a real amount of alphanumeric
    content catches that without penalising genuine text pages.
    """
    stripped = (layer_text or "").strip()
    if not stripped:
        return True
    alnum = sum(1 for ch in stripped if ch.isalnum())
    if alnum < max(24, int(len(stripped) * 0.55)):
        return True
    return False


def _page_has_raster(page: "fitz.Page") -> bool:
    try:
        return bool(page.get_images(full=True))
    except Exception:  # pragma: no cover - defensive
        return False


def _extract_pdf(content: bytes) -> ExtractionResult:
    """Text extraction first; OCR only for pages whose text layer cannot be trusted."""
    try:
        doc = fitz.open(stream=content, filetype="pdf")
    except Exception as exc:
        raise ExtractionError(PDF_EXTRACTION_FAILED, f"PDF could not be opened: {exc}") from exc

    pages: List[ExtractedPage] = []
    ocr_pages: List[int] = []
    confidences: List[float] = []
    try:
        for index, page in enumerate(doc):
            try:
                layer_text = page.get_text("text") or ""
            except Exception as exc:
                raise ExtractionError(
                    PDF_EXTRACTION_FAILED,
                    f"Text extraction failed on page {index + 1}: {exc}",
                ) from exc

            source = "text"
            text = layer_text
            confidence: Optional[float] = None

            if _needs_ocr(layer_text, page):
                try:
                    # 1.5x keeps recognition accurate while limiting the
                    # detection tensor size on a memory-constrained machine.
                    pix = page.get_pixmap(matrix=fitz.Matrix(OCR_RENDER_ZOOM, OCR_RENDER_ZOOM))
                except Exception as exc:
                    raise ExtractionError(
                        OCR_PROCESSING_FAILED,
                        f"Page {index + 1} could not be rendered for OCR: {exc}",
                    ) from exc
                ocr_result = _ocr_image(pix.tobytes("png"))
                if ocr_result.text.strip() and _is_confident(ocr_result):
                    # OCR output replaces the layer: a stray watermark in the
                    # layer would otherwise compete with the real page text.
                    text = ocr_result.text
                    source = "ocr"
                    confidence = ocr_result.confidence
                    confidences.append(confidence)
                    ocr_pages.append(index + 1)
                elif layer_text.strip():
                    # Unreadable image but a usable text layer: keep the layer
                    # and record that this page came from it.
                    source = "text"
                elif not _page_has_raster(page):
                    # Genuinely blank page, no image to read. Skipping it keeps a
                    # 50-page report indexable because page 12 is empty.
                    continue
                else:
                    _assert_confident(
                        ocr_result,
                        f"page {index + 1}",
                        extra=(
                            "The page appears to contain an image but no text could be "
                            "read from it. A sharper scan or photo is needed."
                        ),
                    )

            pages.append(
                ExtractedPage(
                    page_number=index + 1,
                    text=text,
                    section=_page_section(text),
                    kind="pdf",
                    source=source,
                    confidence=confidence,
                )
            )
    finally:
        doc.close()

    if not pages:
        raise ExtractionError(
            DOCUMENT_READ_FAILED,
            "No readable pages were found in this PDF.",
        )

    ocr_count = len(ocr_pages)
    if ocr_count == 0:
        document_type = DOCUMENT_TYPE_TEXT_PDF
    elif ocr_count == len(pages):
        document_type = DOCUMENT_TYPE_SCANNED_PDF
    else:
        document_type = DOCUMENT_TYPE_MIXED_PDF

    return ExtractionResult(
        pages=pages,
        document_type=document_type,
        used_ocr=ocr_count > 0,
        ocr_pages=ocr_pages,
        min_confidence=min(confidences) if confidences else None,
    )


@dataclass
class OcrResult:
    """Recognised text plus the evidence needed to judge whether to trust it."""

    text: str
    confidence: float
    angle: int = 0
    orientation_probed: bool = False
    box_count: int = 0


def _is_confident(result: OcrResult) -> bool:
    """True when the recognised text is real enough to index and cite.

    Measured through this pipeline: a correctly oriented page scores 0.74-0.95
    while a sideways page never exceeds 0.49. The character floor matters on its
    own, because a blurred page can return three characters with 0.59
    confidence.
    """
    settings = get_settings()
    if len(result.text.strip()) < settings.OCR_MIN_CHARACTERS:
        return False
    return result.confidence >= settings.OCR_MIN_CONFIDENCE


def _assert_confident(result: OcrResult, target: str, extra: str = "") -> None:
    if _is_confident(result):
        return
    measured = f" (recognition confidence {result.confidence:.2f})"
    hint = extra or (
        "The image may be too blurry, too low contrast, or rotated by an angle "
        "that could not be corrected automatically."
    )
    raise ExtractionError(
        OCR_FAILED,
        f"Text could not be reliably read from {target}{measured}. {hint}",
    )


def _needs_contrast_stretch(image: Image.Image) -> bool:
    """Detect a genuinely low-contrast scan, which the OCR detector struggles with."""
    try:
        probe = image.convert("L").resize((64, 64))
        values = list(probe.getdata())
    except Exception:  # pragma: no cover - defensive
        return False
    return (max(values) - min(values)) < 140


def _prepare_image(content: bytes) -> Image.Image:
    """Decode, orient and size an image so recognition has a fair chance."""
    try:
        opened = Image.open(io.BytesIO(content))
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise ExtractionError(
            DOCUMENT_READ_FAILED,
            f"Image data could not be decoded for OCR: {exc}",
        ) from exc

    # Phone photos record the display orientation in EXIF. Ignoring it is the
    # single largest cause of "text" that reads as sideways character soup.
    try:
        oriented = ImageOps.exif_transpose(opened)
        image = oriented if oriented is not None else opened
    except Exception:  # pragma: no cover - defensive
        image = opened

    if image.mode != "RGB":
        try:
            if image.mode in ("RGBA", "LA", "P"):
                rgba = image.convert("RGBA")
                flat = Image.new("RGB", rgba.size, (255, 255, 255))
                flat.paste(rgba, mask=rgba.split()[-1])
                image = flat
            else:
                image = image.convert("RGB")
        except Exception as exc:  # pragma: no cover - defensive
            raise ExtractionError(
                DOCUMENT_READ_FAILED,
                f"Image could not be converted for OCR: {exc}",
            ) from exc

    if _needs_contrast_stretch(image):
        image = ImageOps.autocontrast(image.convert("L")).convert("RGB")

    return _resize_for_ocr(image)


def _resize_for_ocr(image: Image.Image) -> Image.Image:
    """Cap very large inputs and lift very small ones to a workable resolution.

    A 12 megapixel phone photo is roughly 36 megapixels of detector work for no
    accuracy gain, while a cropped screenshot can be too small for the detector
    to find any text at all.
    """
    settings = get_settings()
    long_side = max(image.size)
    if long_side <= 0:
        return image
    cap = max(320, int(settings.OCR_MAX_IMAGE_SIDE))
    floor = max(160, min(int(settings.OCR_MIN_IMAGE_SIDE), cap))
    if long_side > cap:
        scale = cap / long_side
    elif long_side < floor:
        scale = floor / long_side
    else:
        return image
    target_size = (max(1, int(image.width * scale)), max(1, int(image.height * scale)))
    logger.info("Resizing OCR input %sx%s -> %sx%s", image.width, image.height, *target_size)
    return image.resize(target_size, Image.LANCZOS)


def _to_array(image: Image.Image):
    import numpy as np

    # EasyOCR 1.7.x rejects a list-wrapped array; pass the array itself.
    return np.array(image)


def _order_reading_rows(boxes: Sequence[Sequence[Any]]) -> Tuple[List[str], float]:
    """Rebuild natural reading order from EasyOCR boxes.

    ``paragraph=True`` discards the per-box confidence needed to judge quality
    and can emit lines out of order, which corrupts tables. Grouping boxes into
    rows by vertical position and sorting each row horizontally keeps the layout
    and lets the caller weight confidence by how much text each box holds.
    """
    items = []
    for entry in boxes:
        try:
            polygon, text, confidence = entry[0], entry[1], entry[2]
        except (IndexError, TypeError):
            continue
        text = str(text).strip()
        if not text:
            continue
        xs = [float(p[0]) for p in polygon]
        ys = [float(p[1]) for p in polygon]
        items.append(
            {
                "text": text,
                "conf": float(confidence),
                "left": min(xs),
                "center_y": sum(ys) / len(ys),
                "height": max(ys) - min(ys),
            }
        )
    if not items:
        return [], 0.0

    heights = sorted(item["height"] for item in items)
    median_height = heights[len(heights) // 2] or 1.0

    items.sort(key=lambda item: item["center_y"])
    rows: List[List[Dict[str, Any]]] = []
    for item in items:
        if rows:
            row_center = sum(entry["center_y"] for entry in rows[-1]) / len(rows[-1])
            if abs(item["center_y"] - row_center) <= median_height * 0.6:
                rows[-1].append(item)
                continue
        rows.append([item])

    lines: List[str] = []
    for row in rows:
        row.sort(key=lambda item: item["left"])
        lines.append(" ".join(entry["text"] for entry in row))

    total_chars = sum(len(entry["text"]) for entry in items)
    weighted = sum(entry["conf"] * len(entry["text"]) for entry in items) / max(1, total_chars)
    return lines, weighted


def _run_easyocr(reader, image: Image.Image) -> OcrResult:
    try:
        boxes = reader.readtext(_to_array(image), detail=1, paragraph=False)
    except MemoryError as exc:
        raise ExtractionError(OCR_PROCESSING_FAILED, _memory_message("run local OCR", exc)) from exc
    except Exception as exc:
        if _is_out_of_memory(exc):
            raise ExtractionError(OCR_PROCESSING_FAILED, _memory_message("run local OCR", exc)) from exc
        logger.exception("OCR recognition failed")
        raise ExtractionError(
            OCR_PROCESSING_FAILED,
            f"Local OCR failed to recognise text: {exc}",
        ) from exc
    if not isinstance(boxes, list):
        return OcrResult(text="", confidence=0.0)
    lines, weighted = _order_reading_rows(boxes)
    return OcrResult(
        text="\n".join(lines),
        confidence=weighted,
        box_count=len(boxes),
    )


def _shrink_for_probe(image: Image.Image, probe_side: int) -> Image.Image:
    """Downscale only. Upscaling a probe would cost time and invent detail."""
    long_side = max(image.size)
    if long_side <= probe_side or long_side <= 0:
        return image
    scale = probe_side / long_side
    return image.resize(
        (max(1, int(image.width * scale)), max(1, int(image.height * scale))),
        Image.LANCZOS,
    )


def _ocr_image(content: bytes) -> OcrResult:
    """Recognise text in an image, correcting orientation when it is wrong.

    A correctly oriented image costs exactly one recognition pass. The three
    extra probe passes only happen when that first pass is not trustworthy, and
    they run at reduced resolution; a full-resolution pass then runs once for the
    winning angle.
    """
    settings = get_settings()
    reader = _get_ocr()
    image = _prepare_image(content)
    result = _run_easyocr(reader, image)

    if _is_confident(result) or not settings.OCR_DETECT_ORIENTATION:
        return result

    # Every angle is probed at the same reduced resolution so the scores are
    # comparable, including the unrotated original.
    best_angle = 0
    best_probe = -1.0
    for angle in (0, 90, 180, 270):
        rotated = image if angle == 0 else image.rotate(angle, expand=True, fillcolor=(255, 255, 255))
        candidate = _run_easyocr(reader, _shrink_for_probe(rotated, settings.OCR_PROBE_SIDE))
        logger.info("Orientation probe angle=%s confidence=%.3f", angle, candidate.confidence)
        if candidate.confidence > best_probe:
            best_probe = candidate.confidence
            best_angle = angle

    if best_angle == 0:
        # Upright was already the best reading; keep it and let the caller judge.
        return result

    corrected = _run_easyocr(
        reader, image.rotate(best_angle, expand=True, fillcolor=(255, 255, 255))
    )
    corrected.angle = best_angle
    corrected.orientation_probed = True
    if corrected.confidence > result.confidence:
        logger.info(
            "Orientation corrected to %s degrees (confidence %.3f -> %.3f)",
            best_angle,
            result.confidence,
            corrected.confidence,
        )
        return corrected
    return result


def chunk_text(text: str, chunk_size: int = 800, overlap: int = 120) -> List[str]:
    """Split plain text, honouring the requested size and overlap."""
    return [
        chunk["text"]
        for chunk in chunk_document_pages(
            [ExtractedPage(page_number=1, text=text)],
            chunk_size=chunk_size,
            overlap=overlap,
        )
    ]


def _split_long_line(line: str, target: int) -> List[str]:
    """Break an over-long line on word boundaries so no chunk can exceed target."""
    if len(line) <= target:
        return [line]
    pieces: List[str] = []
    current = ""
    for word in line.split(" "):
        candidate = f"{current} {word}".strip()
        if len(candidate) > target and current:
            pieces.append(current)
            current = word
        else:
            current = candidate
        # A single word longer than the target still has to be cut.
        while len(current) > target:
            pieces.append(current[:target])
            current = current[target:]
    if current:
        pieces.append(current)
    return pieces


def _pack_lines(
    lines: List[str],
    target: int,
    min_chars: int,
    overlap_lines: int,
) -> List[Tuple[int, int]]:
    """Group line indexes into chunk spans of at most ``target`` characters.

    Overlap exists so a sentence that straddles two chunks is still retrievable,
    but carried context may never push a chunk past ``target`` — otherwise a
    small ``chunk_size`` silently produces oversized chunks.
    """
    spans: List[Tuple[int, int]] = []
    start = 0
    length = 0
    for index, line in enumerate(lines):
        addition = len(line) + 1
        if index > start and length + addition > target and length >= min_chars:
            spans.append((start, index))
            carry_start = index
            if overlap_lines > 0:
                limit = max(start, index - overlap_lines)
                for candidate in range(index - 1, limit - 1, -1):
                    carried = sum(len(lines[i]) + 1 for i in range(candidate, index))
                    if carried + addition > target:
                        break
                    carry_start = candidate
            start = carry_start
            length = sum(len(lines[i]) + 1 for i in range(start, index))
        length += addition
    if start < len(lines):
        spans.append((start, len(lines)))
    return spans


def chunk_document_pages(
    pages: List[ExtractedPage],
    chunk_size: Optional[int] = None,
    overlap: Optional[int] = None,
    document_id: str = "",
    file_name: str = "",
) -> List[Dict[str, Any]]:
    """Chunk page by page so every chunk keeps the page it came from.

    Line and paragraph structure is preserved. The previous implementation
    replaced every run of whitespace with a single space, which erased table
    columns and made a whole page one undifferentiated blob.
    """
    settings = get_settings()
    # An explicitly requested size is honoured exactly; only the configured
    # default gets a floor.
    target = max(100, int(chunk_size) if chunk_size else int(settings.CHUNK_TARGET_CHARS))
    min_chars = max(0, min(int(settings.CHUNK_MIN_CHARS), target))
    overlap_lines = max(0, int(settings.CHUNK_OVERLAP_LINES))
    if overlap is not None and chunk_size is not None:
        # Legacy character-based overlap, converted using the average line length.
        average_line = max(1.0, target / 8.0)
        overlap_lines = max(0, int(round(int(overlap) / average_line)))

    chunks: List[Dict[str, Any]] = []
    for page in pages:
        units: List[str] = []
        for line in normalize_lines(page.text):
            units.extend(_split_long_line(line, target))
        if not units:
            continue

        # Offsets into the normalised page text, so a chunk can be located in the
        # original page without storing the whole document.
        offsets: List[int] = []
        cursor = 0
        for unit in units:
            offsets.append(cursor)
            cursor += len(unit) + 1

        for begin, end in _pack_lines(units, target, min_chars, overlap_lines):
            body = "\n".join(units[begin:end])
            if not body.strip():
                continue
            chunks.append(
                {
                    "text": body,
                    "page_number": page.page_number,
                    "section": page.section,
                    "source_kind": page.kind,
                    "source": page.source,
                    "document_id": document_id,
                    "file_name": file_name,
                    "char_start": offsets[begin],
                    "char_end": offsets[end - 1] + len(units[end - 1]),
                }
            )
    for position, chunk in enumerate(chunks):
        chunk["chunk_index"] = position
        chunk["chunk_id"] = f"chunk-{position}"
    return chunks
