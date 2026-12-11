# Built-in AI and Autopilot

SampIntel ships its own AI: an open model that runs in the `ai` container next to the API. It needs no key and no
per-call payment, and nothing it reads leaves your server. The **Autopilot** uses it (or any AI you add, or plain
rules with no AI) to run synthetic QA by itself.

## Server setup (once)

1. Copy `environment/ai.env.example` to `environment/ai.env`.
2. In `environment/api.env`, keep `BUILTIN_AI_URL=http://ai:11434` and choose `BUILTIN_AI_MODEL`:
   - `qwen3.5:0.8b` on a small server (about 4 GB RAM free),
   - `qwen3.5:2b` (default, Hindi and English, CPU is fine, about 6 GB RAM free),
   - `qwen3.5:4b` with 8 GB RAM or more, or any GPU.
3. `docker compose -f docker-compose.prod.yml up -d`. On first start the API downloads the default model in the
   background (a few minutes; set `BUILTIN_AI_AUTO_DOWNLOAD=false` to do it from the screen instead).

Network layout: `ai` is on the internal `ai` network, which only the API also joins, and on `ai-egress`, an
outbound-only network it uses to download models. No port is published.

Without the `ai` service, remove `BUILTIN_AI_URL` from `api.env`; everything else works, and the screen says the
built-in AI is not installed.

## From the screen

**AI API Management → Built-in AI** shows whether the container is running, the downloaded models, and buttons to
download more (with progress). **Use this** adds it as a connection called `builtin`; test it on its card. Tick
**Use this AI for model answers** if it should also answer open questions in QA runs.

Why it may skip the public-https rule: tenant-typed AI addresses must be public https (SSRF guard). The built-in AI's
address comes only from server configuration; a `builtin` connection accepts no address and no key, so no tenant
can point it anywhere.

## Autopilot (`/autopilot`)

Turn it on with the big switch. Each pass (every `AUTOPILOT_TICK_SECONDS`, default 60, or **Run now**) it:

- creates a starter scenario set for each new QA project (complete, two terminates, 55+ quota, German, Hindi),
  and a **range probe** once number questions with a declared range have been seen;
- queues jobs for those scenarios, in **sandbox and approved test environments only**;
- retries jobs that failed for a passing reason (timeout, rate limit, network, provider error) with waits of
  1, 2, 4… minutes, up to the max you set; safety stops are never retried;
- audits every finished session for **range** (out-of-range accepted, in-range refused), **logic** (age vs band,
  "none" with other options, duplicate ranks, straightlining) and **routing** errors (terminate on a complete
  path, complete on a terminate path, different next page for identical answers);
- raises alerts in the bell (defects found, retries exhausted, authorization expiring within 3 days, budget at
  80%+, work waiting for a person) and writes one daily summary at the hour you choose;
- answers questions in Hindi, English or Hinglish from the workspace's own numbers. With an AI chosen, a reply
  that contains a number not in the facts is replaced by the plain-rules answer.

Fixed limits, not settings: it never approves or edits a survey-owner authorization, never starts a live run, and
nothing it runs is or can be counted as a real complete. Every step is in its activity log and the audit log.
