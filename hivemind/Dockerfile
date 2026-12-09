FROM node:22-slim AS frontend-build
WORKDIR /src/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npx tsc -b && npx vite build --outDir /out

FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY . ./
RUN rm -rf /app/frontend && sed -i 's/\r$//' /app/run.sh && chmod +x /app/run.sh
COPY --from=frontend-build /out /app/static/dist

ENV HIVEMIND_BLANK_SLATE=1 DIRECTOR_DB_PATH=/data/director.db
EXPOSE 8000
CMD ["/app/run.sh"]
