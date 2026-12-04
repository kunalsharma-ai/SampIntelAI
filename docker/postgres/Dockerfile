# registry.sampledge.com/samp-intel-ai/postgres — the official PostgreSQL image, pinned, so production pulls one
# known build from the self-hosted registry. Configuration comes from environment/postgres.env.
FROM postgres:18.7-trixie
ENV POSTGRES_DB=sampintel
HEALTHCHECK --interval=5s --timeout=3s --retries=20 CMD pg_isready -U postgres -d "$POSTGRES_DB" || exit 1
