"""Build deterministic fixtures for the local AI pipeline.

Every fixture is generated from the constants below, so the expected answer and
the expected page number for each question are known ahead of time. That is what
lets the accuracy tests fail loudly instead of passing on vague similarity.

Run from the ai-service directory:

    python -m tests.make_fixtures --out tests/_generated
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
from pathlib import Path
from typing import List, Optional, Tuple

import fitz
from PIL import Image, ImageDraw, ImageFilter

DEFAULT_OUT = Path(__file__).resolve().parent / "_generated"

PAGE_W = 595  # A4 at 72 dpi, in PDF points
PAGE_H = 842
SCAN_DPI = 150


@dataclass
class PageSpec:
    """One page of the fictional source document."""

    heading: str
    paragraphs: List[str] = field(default_factory=list)
    table_caption: Optional[str] = None
    table_header: List[str] = field(default_factory=list)
    table_rows: List[List[str]] = field(default_factory=list)
    table_footer: Optional[str] = None


# The canonical document. Facts are unique strings so a correct answer cannot be
# produced by accident from a similar-but-wrong page.
PAGES: List[PageSpec] = [
    PageSpec(
        heading="Cipher Vault Project Overview",
        paragraphs=[
            "Cipher Vault is a local-first document sharing system. It encrypts every uploaded file "
            "before it leaves the sender device using AES-256-GCM authenticated encryption.",
            "The sender sets an expiry time and issues a one-time access QR code for each package.",
            "The project was started in 2024 and is written in JavaScript and Python.",
        ],
    ),
    PageSpec(
        heading="Access Control",
        paragraphs=[
            "Access control is enforced in a fixed order: authentication, MFA, authorized receiver, "
            "QR validation, geofence, expiry, revocation, integrity check, and finally decryption.",
            "Access tokens expire after 15 minutes from the moment they are issued.",
            "Every access attempt is written to an append-only audit log.",
        ],
    ),
    PageSpec(
        heading="Key Rotation Schedule",
        paragraphs=[
            "Keys are rotated on a fixed schedule. The table below lists each key type and its "
            "rotation interval.",
        ],
        table_caption="Table 1: Key rotation intervals",
        table_header=["Key Type", "Rotation Interval", "Owner"],
        table_rows=[
            ["AES data key", "90 days", "Platform team"],
            ["QR signing key", "30 days", "Security team"],
            ["Recovery key", "365 days", "Founder"],
        ],
        table_footer="The AES data key rotation interval is 90 days.",
    ),
    PageSpec(
        heading="Recovery and Support",
        paragraphs=[
            "The master recovery phrase is printed on paper and stored in a bank safe deposit box.",
            "Support requests are answered within two business days.",
            "Users must never upload the recovery phrase to any online service.",
        ],
    ),
]

SCREENSHOT_LINES = [
    "Cipher Vault - Workspace Settings",
    "Settings",
    "Auto lock timeout",
    "Watermark on downloads",
    "Allow offline AI indexing",
    "Require MFA on every access",
    "Save changes",
    "Cancel",
]


def _wrap(text: str, limit: int = 92) -> List[str]:
    words = text.split()
    lines: List[str] = []
    current = ""
    for word in words:
        candidate = f"{current} {word}".strip()
        if len(candidate) > limit and current:
            lines.append(current)
            current = word
        else:
            current = candidate
    if current:
        lines.append(current)
    return lines


def _draw_page(page: "fitz.Page", spec: PageSpec) -> None:
    """Write one PageSpec onto a fitz page using the built-in base-14 fonts."""
    y = 70.0
    page.insert_text((60, y), spec.heading, fontname="hebo", fontsize=16)
    y += 34

    for paragraph in spec.paragraphs:
        for line in _wrap(paragraph):
            page.insert_text((60, y), line, fontname="helv", fontsize=11)
            y += 16
        y += 8

    if spec.table_header:
        if spec.table_caption:
            page.insert_text((60, y), spec.table_caption, fontname="heit", fontsize=11)
            y += 22
        # Courier is monospaced, so a fixed character count lands each column in
        # the same place and the whole row fits one text box. Extraction then
        # returns one line per row, the way a real word-processor table does.
        col_chars = (28, 27)
        rows_to_draw = [(spec.table_header, "hebo")] + [(row, "cour") for row in spec.table_rows]
        for label, font in rows_to_draw:
            line = label[0].ljust(col_chars[0]) + label[1].ljust(col_chars[1]) + label[2]
            page.insert_textbox(
                fitz.Rect(60, y - 16, 535, y + 10),
                line,
                fontname=font,
                fontsize=11,
                align=0,
            )
            y += 18
            if font == "hebo":
                page.draw_line(fitz.Point(60, y), fitz.Point(535, y), width=0.8)
                y += 8
            else:
                page.draw_line(fitz.Point(60, y), fitz.Point(535, y), width=0.4)
        y += 14

    if spec.table_footer:
        for line in _wrap(spec.table_footer):
            page.insert_text((60, y), line, fontname="helv", fontsize=11)
            y += 16

    page.insert_text(
        (60, PAGE_H - 40),
        f"Page {page.number + 1}",
        fontname="helv",
        fontsize=9,
    )


def build_text_pdf(path: Path) -> Path:
    """A normal text PDF with a real text layer and a real table."""
    doc = fitz.open()
    for spec in PAGES:
        page = doc.new_page(width=PAGE_W, height=PAGE_H)
        _draw_page(page, spec)
    doc.save(str(path))
    doc.close()
    return path


def _page_png(spec: PageSpec) -> Tuple[bytes, Tuple[int, int]]:
    """Render a page spec to PNG bytes exactly as a scanner would see it."""
    doc = fitz.open()
    page = doc.new_page(width=PAGE_W, height=PAGE_H)
    _draw_page(page, spec)
    pix = page.get_pixmap(dpi=SCAN_DPI)
    data = pix.tobytes("png")
    size = (pix.width, pix.height)
    doc.close()
    return data, size


def build_scanned_pdf(path: Path, page_indexes: Optional[List[int]] = None) -> Path:
    """An image-only PDF. Every page has no text layer, so OCR is mandatory."""
    indexes = page_indexes if page_indexes is not None else [1, 2]
    doc = fitz.open()
    for index in indexes:
        data, _ = _page_png(PAGES[index])
        # Stored as JPEG, the way a real scan or a phone photo would be, rather
        # than as a lossless raster that would bloat the fixture.
        import io

        jpeg = io.BytesIO()
        Image.open(io.BytesIO(data)).convert("RGB").save(jpeg, format="JPEG", quality=80)
        page = doc.new_page(width=PAGE_W, height=PAGE_H)
        page.insert_image(fitz.Rect(0, 0, PAGE_W, PAGE_H), stream=jpeg.getvalue())
    doc.save(str(path), garbage=4)
    doc.close()
    return path


def _spec_pil_image(spec: PageSpec) -> Image.Image:
    data, size = _page_png(spec)
    import io

    return Image.open(io.BytesIO(data)).convert("RGB")


def build_document_image(
    path: Path,
    image_format: str = "PNG",
    blur_radius: float = 0.0,
    rotate_degrees: float = 0.0,
    spec_index: int = 0,
) -> Path:
    """A JPG/PNG of a document page, optionally blurred or rotated."""
    image = _spec_pil_image(PAGES[spec_index])
    if blur_radius > 0:
        image = image.filter(ImageFilter.GaussianBlur(radius=blur_radius))
    if rotate_degrees:
        # expand=True so no corner content is cropped away.
        image = image.rotate(rotate_degrees, expand=True, fillcolor=(255, 255, 255))
    image.save(str(path), format=image_format, quality=95)
    return path


def build_screenshot_png(path: Path) -> Path:
    """A screenshot: interface chrome around real text, as a user would capture."""
    doc = fitz.open()
    page = doc.new_page(width=520, height=560)
    y = 120.0
    for index, line in enumerate(SCREENSHOT_LINES):
        font = "hebo" if index in (0, 1) else "helv"
        size = 14 if index == 0 else 12
        page.insert_text((40, y), line, fontname=font, fontsize=size)
        y += 38 if index < 2 else 44
    pix = page.get_pixmap(dpi=SCAN_DPI)
    image = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    doc.close()

    draw = ImageDraw.Draw(image)
    # Title bar and a side panel, so the screenshot is not a clean rectangle of
    # text the way a scan is.
    draw.rectangle([0, 0, image.width, 74], fill=(18, 18, 20))
    draw.rectangle([image.width - 150, 74, image.width, image.height], fill=(232, 228, 218))
    image.save(str(path), format="PNG")
    return path


def build_scanned_pdf_with_watermark(path: Path, page_indexes: Optional[List[int]] = None) -> Path:
    """A scan whose pages also carry a stray text layer.

    Many real scans are stamped by a previous tool or a page-number stamp, so the
    page is not text-free. Code that only checks for an *empty* layer reads the
    stamp and indexes it as the whole page.
    """
    indexes = page_indexes if page_indexes is not None else [1]
    doc = fitz.open()
    for index in indexes:
        data, _ = _page_png(PAGES[index])
        import io

        jpeg = io.BytesIO()
        Image.open(io.BytesIO(data)).convert("RGB").save(jpeg, format="JPEG", quality=80)
        page = doc.new_page(width=PAGE_W, height=PAGE_H)
        page.insert_image(fitz.Rect(0, 0, PAGE_W, PAGE_H), stream=jpeg.getvalue())
        page.insert_text((60, PAGE_H - 60), "CONFIDENTIAL COPY", fontname="helv", fontsize=8)
    doc.save(str(path), garbage=4)
    doc.close()
    return path


def build_text_file(path: Path) -> Path:
    body = [
        "Cipher Vault Support Checklist",
        "",
        "When a receiver reports a QR failure, confirm three things in order.",
        "First, check whether the package was already redeemed by a different device.",
        "Second, check whether the policy expiry time has already passed.",
        "Third, check the revocation status of the package.",
        "Escalate to the security team when all three checks are inconclusive.",
    ]
    path.write_text("\n".join(body) + "\n", encoding="utf-8")
    return path


# Questions with known answers, used by the accuracy tests. The page numbers are
# 1-based positions inside the generated documents.
QUESTIONS: List[dict] = [
    {
        "id": "overview-encryption",
        "question": "Which encryption algorithm does Cipher Vault use?",
        "answer_terms": ["AES-256-GCM"],
        "pages": [1],
    },
    {
        "id": "token-expiry",
        "question": "How long is an access token valid?",
        "answer_terms": ["15 minutes"],
        "pages": [2],
    },
    {
        "id": "table-lookup",
        "question": "What is the rotation interval for the AES data key?",
        "answer_terms": ["90 days"],
        "pages": [3],
    },
    {
        "id": "multi-page",
        "question": "How long are access tokens valid, and how often is the AES data key rotated?",
        "answer_terms": ["15 minutes", "90 days"],
        "pages": [2, 3],
    },
    {
        "id": "recovery-location",
        "question": "Where is the master recovery phrase stored?",
        "answer_terms": ["safe deposit box"],
        "pages": [4],
    },
    {
        "id": "unknown",
        "question": "How many backup tapes are kept in the offsite storage facility?",
        "answer_terms": [],
        "pages": [],
    },
]


def build_all(out_dir: Path) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    built = {
        "text_multipage": build_text_pdf(out_dir / "text_multipage.pdf"),
        "scanned_multipage": build_scanned_pdf(out_dir / "scanned_multipage.pdf"),
        "scanned_watermark": build_scanned_pdf_with_watermark(
            out_dir / "scanned_with_watermark.pdf"
        ),
        "doc_clear_png": build_document_image(out_dir / "doc_clear.png", "PNG", spec_index=0),
        "doc_clear_jpg": build_document_image(out_dir / "doc_clear.jpg", "JPEG", spec_index=0),
        "doc_blurry": build_document_image(out_dir / "doc_blurry.jpg", "JPEG", blur_radius=3.2),
        "doc_rotated": build_document_image(out_dir / "doc_rotated.jpg", "JPEG", rotate_degrees=90),
        "doc_lowres_png": build_document_image(out_dir / "doc_lowres.png", "PNG", spec_index=0),
        "screenshot": build_screenshot_png(out_dir / "screenshot.png"),
        "text_file": build_text_file(out_dir / "notes.txt"),
    }
    return built


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Cipher Vault AI test fixtures.")
    parser.add_argument("--out", default=str(DEFAULT_OUT), help="output directory")
    args = parser.parse_args()
    built = build_all(Path(args.out))
    for name, path in built.items():
        size_kb = path.stat().st_size / 1024
        print(f"{name:18} {path.name:24} {size_kb:8.1f} KB")


if __name__ == "__main__":
    main()