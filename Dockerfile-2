FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
RUN mkdir -p public \
 && if [ -f index-2.html ]; then cp index-2.html public/index.html; elif [ -f index.html ]; then cp index.html public/index.html; fi \
 && if [ ! -f server.js ] && [ -f server-2.js ]; then cp server-2.js server.js; fi
ENV PORT=8080 DATA_DIR=/data
VOLUME /data
EXPOSE 8080
CMD ["node", "server.js"]
