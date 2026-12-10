FROM node:20-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js clean_cache.js config.example.json translation_corrections.example.json ./
COPY images ./images

ENV NODE_ENV=production
EXPOSE 8080 4000

CMD ["sh", "-c", "node clean_cache.js && node server.js"]
