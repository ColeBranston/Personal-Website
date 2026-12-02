FROM node:20-alpine

WORKDIR /app

# .env is copied in with the source; Next.js reads it at runtime.
COPY . .

RUN npm ci
RUN npm run build

# The container always listens on 3000, whatever PORT says in the copied
# .env (that one is for local runs). Override with `docker run -e PORT=...`.
ENV PORT=3000
EXPOSE 3000

ENTRYPOINT ["npm", "run", "start"]
