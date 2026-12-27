FROM node:20-alpine

WORKDIR /app

COPY package.json ./
RUN apk add --no-cache --virtual .build-deps python3 make g++ \
 && npm install --omit=dev \
 && apk del .build-deps

COPY server.js clean_cache.js cache_store.js config.example.json translation_corrections.example.json ./
COPY images ./images

ENV NODE_ENV=production
EXPOSE 8080 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/_proxy_health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["sh", "-c", "node clean_cache.js && exec node server.js"]
