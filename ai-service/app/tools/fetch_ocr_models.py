"""One-off helper: download the EasyOCR models used for image-only pages.

EasyOCR downloads its detection and recognition weights on first use. On a
Windows console with a legacy code page that download aborted with a progress
bar ``UnicodeEncodeError``, which used to surface as a generic OCR failure.

Usage (once, while online):

    python -m app.tools.fetch_ocr_models
"""

import logging
import sys

from app.services.extraction import _ensure_utf8_console, ocr_model_status

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("cipher-vault-ai")


def main() -> int:
    _ensure_utf8_console()
    status = ocr_model_status()
    if status["available"]:
        print(f"OCR models already present: {status['model_dir']}")
        return 0

    print(f"Missing: {', '.join(status['missing'])}")
    print(f"Downloading EasyOCR models into {status['model_dir']} ...")
    try:
        import easyocr

        easyocr.Reader(["en"], gpu=False)
    except Exception as exc:
        print(f"Model download failed: {exc}", file=sys.stderr)
        return 1

    after = ocr_model_status()
    if not after["available"]:
        print(f"Models still missing: {', '.join(after['missing'])}", file=sys.stderr)
        return 1
    print(f"OCR models ready: {after['model_dir']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
