FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY agent ./agent

RUN useradd --create-home --uid 10001 agent
USER agent

# Config is entirely via env (see agent/config.py):
#   API_URL, AGENT_REGISTRATION_TOKEN or BENCHFORGE_API_KEY, BENCH_NAME,
#   ORG_SLUG, ADAPTER=virtual|serial, AGENT_DEMO_MODE, TELEMETRY_HZ
CMD ["python", "-m", "agent"]
