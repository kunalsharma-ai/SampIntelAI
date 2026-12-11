# registry.sampledge.com/samp-intel-ai/ai — SampIntel's built-in AI: the official Ollama image, pinned.
# It serves open models on port 11434 to the API only (internal `ai` network). Models are downloaded from the
# AI API Management screen, or automatically for BUILTIN_AI_MODEL, into the aimodels volume.
FROM ollama/ollama:0.40.21
HEALTHCHECK --interval=15s --timeout=5s --retries=10 CMD ["ollama", "list"]
