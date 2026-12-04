# registry.sampledge.com/samp-intel-ai/samp-intel-ai — the gateway: NGINX with the routing config baked in, so a
# server needs only the compose file and environment/*.env, not this repository.
FROM nginx:1.30.8-alpine
COPY default.conf /etc/nginx/conf.d/default.conf
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1/nginx-health >/dev/null || exit 1
