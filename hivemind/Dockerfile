FROM python:3.12-slim

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends nodejs npm bash && rm -rf /var/lib/apt/lists/*

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY . ./
RUN chmod +x /app/run.sh && if [ -f frontend/package.json ]; then cd frontend && npm ci && npx tsc -b && npx vite build --outDir ../static/dist; fi

ENV HIVEMIND_BLANK_SLATE=1 DIRECTOR_DB_PATH=/data/director.db
EXPOSE 8000
CMD ["/app/run.sh"]
