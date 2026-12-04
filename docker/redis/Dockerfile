# registry.sampledge.com/samp-intel-ai/redis — the official Redis image, pinned, with a required password
# (REDIS_PASSWORD from environment/redis.env) and append-only persistence in /data.
FROM redis:8.12.0-alpine
COPY --chmod=0755 entrypoint.sh /usr/local/bin/si-redis-entrypoint.sh
ENTRYPOINT ["si-redis-entrypoint.sh"]
CMD ["redis-server", "--appendonly", "yes"]
HEALTHCHECK --interval=5s --timeout=3s --retries=20 CMD REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli ping | grep -q PONG || exit 1
