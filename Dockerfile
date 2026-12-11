FROM node:24-alpine

# su-exec lets the entrypoint drop from root to the node user.
RUN apk add --no-cache su-exec

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data

WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public
COPY docker/entrypoint.sh /usr/local/bin/bookmarks-entrypoint

RUN mkdir -p /data && chown -R node:node /data
VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- "http://127.0.0.1:${PORT}/api/auth/status" >/dev/null || exit 1

# The entrypoint starts as root only to fix the data folder's owner,
# then runs the app as the unprivileged node user.
ENTRYPOINT ["bookmarks-entrypoint"]
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
