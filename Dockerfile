FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=10000 \
    TZ=Asia/Makassar \
    APP_TZ_OFFSET_HOURS=8 \
    APP_TZ_LABEL=WITA \
    VIDEO_WIDTH=720 \
    VIDEO_HEIGHT=1280 \
    VIDEO_FPS=24 \
    FFMPEG_PRESET=superfast \
    FFMPEG_CRF=26 \
    FFMPEG_THREADS=1 \
    FFMPEG_TIMEOUT_SECONDS=300 \
    VIDEO_MAXRATE=1500k \
    VIDEO_AUDIO_BITRATE=96k \
    PHOTO_OPTIMIZE=true \
    PHOTO_MAX_DIMENSION=2048 \
    PHOTO_JPEG_QUALITY=88 \
    ZOOM_SUPERSAMPLE=1.0

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg tzdata \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY src ./src
COPY audio ./audio

EXPOSE 10000

CMD ["python", "-m", "src.render_server"]
