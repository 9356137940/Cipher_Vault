from fastapi import Header, HTTPException

from app.core.config import get_settings


def require_shared_secret(x_ai_service_secret: str = Header(default="")) -> None:
    settings = get_settings()
    if not x_ai_service_secret or x_ai_service_secret != settings.AI_SERVICE_SHARED_SECRET:
        raise HTTPException(
            status_code=401,
            detail={"message": "Unauthorized AI service request", "errorCode": "AUTH_UNAUTHORIZED"},
        )
