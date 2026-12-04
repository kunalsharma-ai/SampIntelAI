#!/bin/sh
# Refuses to start without REDIS_PASSWORD, then hands over to the official entrypoint (which drops to the redis user).
set -eu
if [ -z "${REDIS_PASSWORD:-}" ]; then
  echo "REDIS_PASSWORD is required (environment/redis.env)" >&2
  exit 1
fi
exec docker-entrypoint.sh "$@" --requirepass "$REDIS_PASSWORD"
