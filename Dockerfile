FROM node:20-alpine

WORKDIR /app

# Dependências nativas para better-sqlite3
RUN apk add --no-cache python3 make g++

COPY package*.json ./
RUN npm install --production

COPY . .
RUN mkdir -p data

ENV NODE_ENV=production
ENV TZ=America/Sao_Paulo

EXPOSE 3000
CMD ["node", "server.js"]
