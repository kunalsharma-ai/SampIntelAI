import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { ENV, type Env } from '../config.js';
import { clean } from './providers.js';

/**
 * The built-in AI: an Ollama container on its own internal network that only the API can reach. Its address is
 * server configuration (BUILTIN_AI_URL), so no tenant can point it anywhere else. People pick and download models
 * from the AI API Management screen; this service talks to the container for that.
 */

/** A model name as Ollama writes it: family, optional size or tag, optional namespace. */
export const MODEL_NAME = /^[a-z0-9][a-z0-9._-]{0,79}(\/[a-z0-9][a-z0-9._-]{0,79})?(:[a-z0-9][a-z0-9._-]{0,39})?$/;

/** Suggested models, smallest first. Sizes are the download sizes Ollama lists and are a guide only. */
export const BUILTIN_SUGGESTIONS = [
  { model: 'qwen3.5:0.8b', sizeGb: 1.3, minRamGb: 4, note: 'Tiny and fast. Fine for alerts, weak at long answers.' },
  { model: 'qwen3.5:2b', sizeGb: 3, minRamGb: 6, note: 'Default. Hindi and English, works on CPU.' },
  { model: 'qwen3.5:4b', sizeGb: 4, minRamGb: 8, note: 'Better answers, slower on CPU. Pick with 8 GB RAM or more.' },
] as const;

export interface PullState {
  model: string;
  status: string;
  percent: number | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface BuiltinStatus {
  configured: boolean;
  reachable: boolean;
  version: string | null;
  models: { name: string; sizeBytes: number | null; modifiedAt: string | null }[];
  pulls: PullState[];
  suggestions: typeof BUILTIN_SUGGESTIONS;
  defaultModel: string;
  error: string | null;
}

@Injectable()
export class BuiltinAi implements OnApplicationBootstrap {
  private readonly log = new Logger('BuiltinAi');
  private readonly pulls = new Map<string, PullState>();
  readonly base: string | null;
  readonly defaultModel: string;

  constructor(@Inject(ENV) private readonly env: Env) {
    this.base = env.BUILTIN_AI_URL?.replace(/\/+$/, '') ?? null;
    this.defaultModel = env.BUILTIN_AI_MODEL;
  }

  /** On a fresh install, fetch the default model so the built-in AI works without anyone touching it. */
  onApplicationBootstrap() {
    if (!this.base || !this.env.BUILTIN_AI_AUTO_DOWNLOAD || this.env.NODE_ENV === 'test') return;
    const tryOnce = async (attempt: number): Promise<void> => {
      const s = await this.status();
      if (!s.reachable) {
        if (attempt < 20) setTimeout(() => void tryOnce(attempt + 1), 30_000).unref();
        return;
      }
      if (!s.models.some((m) => m.name === this.defaultModel || m.name === `${this.defaultModel}:latest`)) {
        this.log.log(`Downloading the built-in AI model ${this.defaultModel}`);
        this.startPull(this.defaultModel);
      }
    };
    setTimeout(() => void tryOnce(0).catch((e) => this.log.warn(String(e))), 5_000).unref();
  }

  private async get<T>(path: string, timeoutMs = 4000): Promise<T> {
    const res = await fetch(`${this.base}${path}`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`${res.status} ${await res.text().catch(() => '')}`);
    return (await res.json()) as T;
  }

  async status(): Promise<BuiltinStatus> {
    const out: BuiltinStatus = {
      configured: !!this.base,
      reachable: false,
      version: null,
      models: [],
      pulls: [...this.pulls.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 5),
      suggestions: BUILTIN_SUGGESTIONS,
      defaultModel: this.defaultModel,
      error: null,
    };
    if (!this.base) return out;
    try {
      const [v, tags] = await Promise.all([
        this.get<{ version?: string }>('/api/version'),
        this.get<{ models?: { name?: string; size?: number; modified_at?: string }[] }>('/api/tags'),
      ]);
      out.reachable = true;
      out.version = v.version ?? null;
      out.models = (tags.models ?? [])
        .filter((m) => m.name)
        .map((m) => ({ name: m.name!, sizeBytes: m.size ?? null, modifiedAt: m.modified_at ?? null }));
    } catch (e) {
      out.error = clean(e, null);
    }
    return out;
  }

  /**
   * Starts a download in the background and returns at once; the screen polls status() for progress. A second
   * request for a model already downloading joins the first.
   */
  startPull(model: string): PullState {
    if (!this.base) throw new Error('builtin_not_installed');
    const running = this.pulls.get(model);
    if (running && !running.finishedAt) return running;
    const st: PullState = {
      model,
      status: 'starting',
      percent: null,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.pulls.set(model, st);
    void this.pull(st).catch((e) => {
      st.error = clean(e, null);
      st.status = 'failed';
      st.finishedAt = new Date().toISOString();
      this.log.warn(`Model download ${model} failed: ${st.error}`);
    });
    return st;
  }

  private async pull(st: PullState) {
    const res = await fetch(`${this.base}/api/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: st.model, stream: true }),
      redirect: 'error',
      signal: AbortSignal.timeout(6 * 3600_000),
    });
    if (!res.ok || !res.body) throw new Error(`${res.status} ${await res.text().catch(() => '')}`);
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk as Uint8Array, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const j = JSON.parse(line) as { status?: string; total?: number; completed?: number; error?: string };
        if (j.error) throw new Error(j.error);
        st.status = j.status ?? st.status;
        if (j.total && j.completed !== undefined) st.percent = Math.min(100, Math.round((j.completed / j.total) * 100));
      }
    }
    if (st.status !== 'success') throw new Error(`Download ended with "${st.status}"`);
    st.percent = 100;
    st.finishedAt = new Date().toISOString();
  }

  async remove(model: string) {
    if (!this.base) throw new Error('builtin_not_installed');
    const res = await fetch(`${this.base}/api/delete`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok && res.status !== 404) throw new Error(`${res.status}`);
    this.pulls.delete(model);
  }
}
