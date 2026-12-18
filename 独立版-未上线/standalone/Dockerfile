FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends libreoffice-writer libreoffice-calc libreoffice-impress fonts-noto-cjk tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng poppler-utils && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/twin
COPY file-links.mjs file-checks.mjs inspect-original.mjs office-convert.mjs embedded.mjs materials.mjs pdf-extract.mjs pdf.mjs pdf.worker.mjs start.mjs auto-ocr.mjs twin-scan-local.mjs original-files.mjs full-backup.mjs hybrid-local.mjs hybrid-gateway.mjs scoped-hybrid-coordinator.mjs scoped-hybrid-local.mjs material-chunks.mjs ollama-probe.mjs worker.mjs restore.mjs schema.sql ./
ENV NODE_ENV=production
USER node
CMD ["node", "/opt/twin/start.mjs", "/data", "--docker"]
