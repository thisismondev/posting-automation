FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=10000 \
    VIDEO_WIDTH=1080 \
    VIDEO_HEIGHT=1920 \
    FFMPEG_PRESET=superfast \
    FFMPEG_THREADS=1 \
    ZOOM_SUPERSAMPLE=1.0

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY src ./src
COPY audio ./audio

EXPOSE 10000

CMD ["python", "-m", "src.render_server"]
