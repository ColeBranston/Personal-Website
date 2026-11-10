FROM node:20-alpine

WORKDIR /app

# .env is copied in with the source; Next.js reads it at runtime.
COPY . .

RUN npm ci
RUN npm run build

EXPOSE 3000

ENTRYPOINT ["npm", "run", "start"]
