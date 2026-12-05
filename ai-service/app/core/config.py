from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


ROOT = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(ROOT / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    AI_SERVICE_PORT: int = 8001
    AI_SERVICE_SHARED_SECRET: str = "dev-only-ai-service-shared-secret!!"
    OLLAMA_BASE_URL: str = "http://127.0.0.1:11434"
    OLLAMA_MODEL: str = "qwen2.5:3b"
    CHROMA_PERSIST_DIR: str = "./storage/chroma"
    EMBEDDING_MODEL: str = "sentence-transformers/all-MiniLM-L6-v2"
    LOG_LEVEL: str = "info"

    # --- OCR input conditioning -------------------------------------------
    # Phone photos and 300 dpi scans arrive far larger than the detector needs.
    # Capping the long side keeps recognition accurate while cutting OCR time;
    # the floor upsamples small screenshots so body text clears the detector.
    OCR_MAX_IMAGE_SIDE: int = 1600
    OCR_MIN_IMAGE_SIDE: int = 1000
    # EasyOCR's detector is the dominant cost and scales with pixel count.
    OCR_TORCH_THREADS: int = 0  # 0 selects min(4, cpu_count); set 1 on a tiny machine.
    # Orientation is probed by comparing all four angles, so a sideways page is
    # corrected rather than indexed as noise.
    OCR_DETECT_ORIENTATION: bool = True
    # Measured with EasyOCR through this pipeline: a correctly oriented page
    # scores 0.74-0.95, a sideways page never exceeds 0.49. Anything below 0.55
    # is treated as unreadable instead of being indexed and then cited.
    OCR_MIN_CONFIDENCE: float = 0.55
    # Confidence alone is not enough. A blurred page can return three
    # characters with 0.59 confidence, so a minimum amount of real text is
    # required as well.
    OCR_MIN_CHARACTERS: int = 20
    # Orientation is decided at this long side to keep the extra passes cheap.
    OCR_PROBE_SIDE: int = 900

    # --- Retrieval --------------------------------------------------------
    RETRIEVAL_TOP_K: int = 6
    # Cosine distance above this means the chunk does not talk about the
    # question, whatever the best score happened to be. A relative "best + N"
    # rule fails completely when every candidate is irrelevant.
    RETRIEVAL_MAX_DISTANCE: float = 0.62
    # Token overlap above this marks two chunks as saying the same thing.
    RETRIEVAL_DUPLICATE_THRESHOLD: float = 0.85
    # How much worse than the strongest match a citation may be.
    RETRIEVAL_SOURCE_TOLERANCE: float = 0.25

    # --- Chunking --------------------------------------------------------
    CHUNK_TARGET_CHARS: int = 1100
    CHUNK_MIN_CHARS: int = 220
    CHUNK_OVERLAP_LINES: int = 2


@lru_cache
def get_settings() -> Settings:
    return Settings()
