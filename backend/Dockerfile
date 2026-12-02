# backend/Dockerfile — build sqlite3 inside container and use Node 22 on Debian 12 Bookworm
FROM node:22-bookworm

WORKDIR /app

# install build dependencies and sqlite headers for compiling sqlite3
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      python3 \
      build-essential \
      g++ \
      make \
      libsqlite3-dev && \
    rm -rf /var/lib/apt/lists/*

# copy package files and the local tar compatibility adapter before installing
COPY package.json package-lock.json ./
COPY vendor ./vendor

# install dependencies inside container (compiles native modules here)
RUN npm ci --unsafe-perm

# copy rest of source
COPY . .

# force rebuild sqlite3 from source when needed; npm ci remains authoritative, so a
# failure here is tolerated only because the binding is verified on the next line
RUN npm rebuild sqlite3 --build-from-source || true

# fail the build early (instead of at runtime) if the native sqlite3 binding cannot load
RUN node -e "require('sqlite3').verbose()"

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:4000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "start"]
