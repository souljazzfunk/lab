FROM node:22-bookworm

WORKDIR /app
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && npx playwright install --with-deps chromium \
    && apt-get update \
    && apt-get install -y --no-install-recommends fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*

COPY server.js session.js site-storage.js ./
COPY public/ public/

RUN mkdir -m 700 /data && chown node:node /data
USER node
ENV RETROBROWSE_HOST=0.0.0.0
ENV RETROBROWSE_DATA_DIR=/data
EXPOSE 8080
CMD ["node", "server.js"]
