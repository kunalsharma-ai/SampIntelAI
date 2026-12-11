import { QA_FIXTURE_HOST, type Role } from '@si/contracts';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PASSWORD, signIn, startHarness, tenant, type Harness } from './harness.js';

/**
 * The built-in AI and the Autopilot, end to end against a real database. A small stand-in speaks the Ollama API the
 * built-in AI container serves, so no model download is needed.
 */

let h: Harness;
let ollama: Server;
let reply = 'Sab theek chal raha hai.';
const pulled: string[] = [];
const csrf = { 'x-si-csrf': '1' };
type Agent = Awaited<ReturnType<typeof signIn>>['agent'];
let admin: Agent;
let ops: Agent;
let head: Agent;
let beta: Agent;

const fx = (path: string) => `https://${QA_FIXTURE_HOST}/s/${path}`;
const ALWAYS = [{ days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00' }];
const authBody = (o: Record<string, unknown> = {}) => ({
  surveyOwner: 'DEMO Survey Owner Ltd',
  ownerContact: 'DEMO Head of Research',
  evidenceRef: 'DEMO-SOW-2026-201',
  purpose: 'Autopilot QA of the sandbox grocery fixtures',
  environments: ['sandbox'],
  allowedHosts: [QA_FIXTURE_HOST],
  maxSessions: 500,
  windows: ALWAYS,
  timezone: 'UTC',
  startsAt: new Date(Date.now() - 3600_000).toISOString(),
  expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  classification: 'synthetic_qa',
  ...o,
});

async function user(role: Role) {
  const email = `${role}@alpha.example.invalid`;
  const r = await admin
    .post('/api/v1/users')
    .set(csrf)
    .send({ name: `Test ${role}`, email, password: PASSWORD, roles: [role] });
  if (r.status !== 201 && r.status !== 200) throw new Error(`user ${r.status} ${JSON.stringify(r.body)}`);
  return (await signIn(h, 'alpha', email)).agent;
}
async function auth(approve = true, o: Record<string, unknown> = {}) {
  const r = await ops.post('/api/v1/authorizations').set(csrf).send(authBody(o));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  if (approve)
    expect(
      (
        await head
          .post(`/api/v1/authorizations/${r.body.id}/decision`)
          .set(csrf)
          .send({ decision: 'approve', reason: 'Signed SOW on file' })
      ).status,
    ).toBe(200);
  return r.body.id as string;
}
async function project(code: string, authorizationId: string, client = 'grocery-client/v2', environment = 'sandbox') {
  const r = await ops
    .post('/api/v1/qa/projects')
    .set(csrf)
    .send({
      code,
      name: `Autopilot ${code}`,
      authorizationId,
      environment,
      clientUrl: fx(client),
      gateUrl: fx('grocery-gate/v1'),
    });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}
const settings = (o: Record<string, unknown> = {}) => ({
  enabled: true,
  autoScenarios: true,
  autoSchedule: true,
  sessionsPerScenario: 2,
  autoRetry: true,
  maxRetries: 2,
  auditResponses: true,
  dailySummary: false,
  summaryHour: 9,
  timezone: 'Asia/Kolkata',
  alerts: true,
  connection: null,
  language: 'en',
  ...o,
});
const run = async () => {
  const r = await ops.post('/api/v1/autopilot/run').set(csrf);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const qaTick = async () => (await ops.post('/api/v1/qa/tick').set(csrf)).body;
const overview = async () => (await ops.get('/api/v1/autopilot')).body;

async function sql(q: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: h.adminUrl });
  await c.connect();
  try {
    return (await c.query(q, params)).rows;
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  ollama = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.21' }));
      if (req.url === '/api/tags')
        return res.end(
          JSON.stringify({
            models: [{ name: 'qwen3.5:2b', size: 2_700_000_000 }, ...pulled.map((name) => ({ name }))],
          }),
        );
      if (req.url === '/api/pull') {
        const { model } = JSON.parse(body) as { model: string };
        res.setHeader('content-type', 'application/x-ndjson');
        res.write(JSON.stringify({ status: 'pulling manifest' }) + '\n');
        res.write(JSON.stringify({ status: 'downloading', total: 100, completed: 50 }) + '\n');
        pulled.push(model);
        return res.end(JSON.stringify({ status: 'success' }) + '\n');
      }
      if (req.url === '/api/chat') {
        const b = JSON.parse(body) as { model: string; format?: string };
        const content =
          b.format === 'json' ? JSON.stringify({ answer: 'A short fictional test answer.', confidence: 0.8 }) : reply;
        return res.end(JSON.stringify({ model: b.model, message: { content }, prompt_eval_count: 50, eval_count: 12 }));
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise<void>((r) => ollama.listen(0, '127.0.0.1', r));
  h = await startHarness({ BUILTIN_AI_URL: `http://127.0.0.1:${(ollama.address() as AddressInfo).port}` });
  await tenant(h, 'alpha');
  await tenant(h, 'beta');
  admin = (await signIn(h, 'alpha', 'admin@alpha.example.invalid')).agent;
  beta = (await signIn(h, 'beta', 'admin@beta.example.invalid')).agent;
  ops = await user('ai_operations_manager');
  head = await user('supply_head');
}, 60_000);
afterAll(async () => {
  await h?.close();
  ollama?.close();
});

describe('built-in AI', () => {
  it('shows the container, its models, and downloads a model from the screen', async () => {
    const s = await ops.get('/api/v1/ai/builtin');
    expect(s.body).toMatchObject({ configured: true, reachable: true, version: '0.40.21', defaultModel: 'qwen3.5:2b' });
    expect(s.body.models.map((m: { name: string }) => m.name)).toEqual(['qwen3.5:2b']);
    expect((await ops.post('/api/v1/ai/builtin/pull').set(csrf).send({ model: 'not a model!' })).status).toBe(400);
    const p = await ops.post('/api/v1/ai/builtin/pull').set(csrf).send({ model: 'qwen3.5:4b' });
    expect(p.status).toBe(202);
    for (let i = 0; i < 20 && !pulled.includes('qwen3.5:4b'); i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 50));
    const after = (await ops.get('/api/v1/ai/builtin')).body;
    expect(after.pulls[0]).toMatchObject({ model: 'qwen3.5:4b', status: 'success', percent: 100 });
    expect(after.models.map((m: { name: string }) => m.name)).toContain('qwen3.5:4b');
    const analyst = await user('quality_analyst');
    expect((await analyst.post('/api/v1/ai/builtin/pull').set(csrf).send({ model: 'qwen3.5:2b' })).status).toBe(403);
  });

  it('is added with no address and no key, refuses one, and answers through the container', async () => {
    const base = {
      kind: 'builtin',
      label: 'Built-in AI',
      model: 'qwen3.5:2b',
      enabled: false,
      timeoutMs: 60_000,
      maxOutputTokens: 400,
      priceInputPerMTokUsd: 0,
      priceOutputPerMTokUsd: 0,
    };
    const bad = await ops
      .put('/api/v1/ai/providers/builtin')
      .set(csrf)
      .send({ ...base, baseUrl: 'https://169.254.169.254' });
    expect(bad.status).toBe(400);
    expect(bad.body.code ?? bad.body.type).toMatch(/builtin_fixed_address/);
    expect(
      (
        await ops
          .put('/api/v1/ai/providers/builtin')
          .set(csrf)
          .send({ ...base, apiKey: 'sk-should-not-be-here' })
      ).status,
    ).toBe(400);
    const ok = await ops
      .put('/api/v1/ai/providers/builtin')
      .set(csrf)
      .send({ ...base, enabled: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ enabled: true, hasKey: false });
    const t = await ops.post('/api/v1/ai/providers/builtin/test').set(csrf);
    expect(t.body).toMatchObject({
      ok: true,
      modelVersion: 'qwen3.5:2b@builtin',
      sample: 'A short fictional test answer.',
    });
    const m = await ops.post('/api/v1/ai/models').set(csrf).send({ kind: 'builtin' });
    expect(m.body.models).toContain('qwen3.5:2b');
    // Hand answering back to FIXTURE so the QA runs below stay deterministic.
    await ops
      .put('/api/v1/ai/providers/builtin')
      .set(csrf)
      .send({ ...base, enabled: false });
  });
});

describe('autopilot', () => {
  let sandboxProject: string;

  it('does nothing while it is off', async () => {
    await project('AP-OFF', await auth());
    expect(await run()).toMatchObject({ scenarios: 0, jobs: 0, audited: 0 });
    expect((await overview()).settings.enabled).toBe(false);
  });

  it('can only be turned on by someone allowed to run QA, with a real AI or none', async () => {
    const analyst = (await signIn(h, 'alpha', 'quality_analyst@alpha.example.invalid')).agent;
    expect((await analyst.put('/api/v1/autopilot/settings').set(csrf).send(settings())).status).toBe(403);
    expect(
      (
        await ops
          .put('/api/v1/autopilot/settings')
          .set(csrf)
          .send(settings({ connection: 'nope' }))
      ).status,
    ).toBe(400);
    expect(
      (
        await ops
          .put('/api/v1/autopilot/settings')
          .set(csrf)
          .send(settings({ timezone: 'Mars/Base' }))
      ).status,
    ).toBe(400);
    const r = await ops.put('/api/v1/autopilot/settings').set(csrf).send(settings());
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const o = await overview();
    expect(o.settings.enabled).toBe(true);
    expect(o.actions[0]).toMatchObject({ kind: 'enabled' });
    expect(o.limits).toHaveLength(3);
  });

  it('creates starter scenarios and queues a sandbox job by itself', async () => {
    sandboxProject = await project('AP-SBX', await auth());
    const r = await run();
    // AP-OFF had no scenarios either, so both get the starter set.
    expect(r.scenarios).toBe(12);
    expect(r.jobs).toBe(2);
    const sc = (await ops.get(`/api/v1/qa/scenarios?projectId=${sandboxProject}`)).body;
    expect(sc.map((s: { name: string }) => s.name)).toContain('Autopilot: Hindi language');
    const jobs = (await ops.get(`/api/v1/qa/jobs?projectId=${sandboxProject}`)).body;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ totalSessions: 12, createdByEmail: 'autopilot' });
    // A second pass does not repeat the work.
    expect(await run()).toMatchObject({ scenarios: 0, jobs: 0 });
  });

  it('audits the sessions, probes number ranges, and finds the range defect', async () => {
    for (let i = 0; i < 4; i++) await qaTick();
    const first = await run();
    expect(first.audited).toBeGreaterThanOrEqual(12);
    // Number questions with declared ranges were seen, so a range probe was created and queued.
    const probe = (await ops.get(`/api/v1/qa/scenarios?projectId=${sandboxProject}`)).body.find(
      (s: { name: string }) => s.name === 'Autopilot: range probe',
    );
    expect(probe.overrides).toMatchObject({ G2: 121, C8: 11 });
    expect(first.jobs).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < 3; i++) await qaTick();
    await run();
    const f = (await ops.get(`/api/v1/autopilot/findings?projectId=${sandboxProject}&category=range`)).body;
    expect(
      f.items.some((x: { kind: string; questionId: string }) => x.kind === 'range_accepted' && x.questionId === 'C8'),
    ).toBe(true);
    const bell = (await ops.get('/api/v1/notifications')).body.items;
    expect(
      bell.some((n: { kind: string; title: string }) => n.kind === 'autopilot' && n.title.includes('AP-SBX')),
    ).toBe(true);
    // Each session is audited once.
    expect((await run()).audited).toBe(0);
  });

  it('waits for a person when an authorization is revoked, and never runs live by itself', async () => {
    const revokedAuth = await auth();
    const revokedProject = await project('AP-REV', revokedAuth);
    expect(
      (
        await ops
          .post(`/api/v1/authorizations/${revokedAuth}/revoke`)
          .set(csrf)
          .send({ reason: 'Owner withdrew consent' })
      ).status,
    ).toBe(200);
    const liveAuth = await auth(true, { environments: ['live'] });
    const liveProject = await project('AP-LIVE', liveAuth, 'grocery-client/v1', 'live');
    const r = await run();
    expect(r.jobs).toBe(0);
    const o = await overview();
    const waits = o.actions.filter((a: { kind: string }) => a.kind === 'waiting_for_person');
    expect(
      waits.some(
        (a: { projectId: string; title: string }) => a.projectId === revokedProject && a.title.includes('revoked'),
      ),
    ).toBe(true);
    expect(
      waits.some(
        (a: { projectId: string; title: string }) => a.projectId === liveProject && a.title.includes('person'),
      ),
    ).toBe(true);
    expect((await ops.get(`/api/v1/qa/jobs?projectId=${liveProject}`)).body).toHaveLength(0);
    expect((await ops.get(`/api/v1/qa/jobs?projectId=${revokedProject}`)).body).toHaveLength(0);
    // The Autopilot never touches an authorization's state.
    expect((await sql(`select status from project_authorizations where id = $1`, [revokedAuth]))[0].status).toBe(
      'revoked',
    );
    await run();
    expect((await overview()).actions.filter((a: { kind: string }) => a.kind === 'waiting_for_person')).toHaveLength(
      waits.length,
    );
  });

  it('retries passing failures with backoff, never safety stops, and alerts when it gives up', async () => {
    const [j] = await sql(`select id from execution_jobs where project_id = $1 order by created_at limit 1`, [
      sandboxProject,
    ]);
    const [k] = await sql(`select id from execution_jobs where project_id = $1 order by created_at desc limit 1`, [
      sandboxProject,
    ]);
    await sql(`update execution_jobs set status = 'failed', stop_reason = 'model_timeout' where id = $1`, [j.id]);
    await sql(`update execution_jobs set status = 'failed', stop_reason = 'budget_limit' where id = $1`, [k.id]);
    expect((await run()).retries).toBe(1);
    const [row] = await sql(`select status, stop_reason, next_run_at from execution_jobs where id = $1`, [j.id]);
    expect(row.status).toMatch(/queued|running/);
    expect(new Date(row.next_run_at).getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect((await sql(`select status from execution_jobs where id = $1`, [k.id]))[0].status).toBe('failed');
    await sql(`update execution_jobs set status = 'failed', stop_reason = 'model_timeout' where id = $1`, [j.id]);
    expect((await run()).retries).toBe(1);
    await sql(`update execution_jobs set status = 'failed', stop_reason = 'model_timeout' where id = $1`, [j.id]);
    const last = await run();
    expect(last.retries).toBe(0);
    expect(last.alerts).toBe(1);
    expect(
      (await overview()).actions.some(
        (a: { kind: string; jobId: string }) => a.kind === 'retry_exhausted' && a.jobId === j.id,
      ),
    ).toBe(true);
  });

  it('answers questions in English, Hindi and Hinglish from the workspace facts', async () => {
    const en = await ops.post('/api/v1/autopilot/ask').set(csrf).send({ question: 'How many completes today?' });
    expect(en.body).toMatchObject({ language: 'en', source: 'rules' });
    expect(en.body.answer).toContain('never real respondents');
    const hi = await ops.post('/api/v1/autopilot/ask').set(csrf).send({ question: 'आज कितने जॉब चल रहे हैं?' });
    expect(hi.body.language).toBe('hi');
    expect(hi.body.answer).toMatch(/जॉब/);
    const hing = await ops.post('/api/v1/autopilot/ask').set(csrf).send({ question: 'range errors kitne mile?' });
    expect(hing.body).toMatchObject({ language: 'hinglish' });
    expect(hing.body.answer).toMatch(/range/);
  });

  it('uses the built-in AI when chosen, and falls back to rules when the reply invents numbers', async () => {
    await ops
      .put('/api/v1/autopilot/settings')
      .set(csrf)
      .send(settings({ connection: 'builtin' }));
    reply = 'Sab theek chal raha hai, koi bada issue nahi.';
    const ok = await ops.post('/api/v1/autopilot/ask').set(csrf).send({ question: 'sab kaisa chal raha hai?' });
    expect(ok.body).toMatchObject({ source: 'model', answer: reply, modelVersion: 'qwen3.5:2b@builtin' });
    reply = 'Aaj 98765 real completes aaye.';
    const bad = await ops.post('/api/v1/autopilot/ask').set(csrf).send({ question: 'kitne complete aaye?' });
    expect(bad.body).toMatchObject({ source: 'rules', fallback: 'ungrounded' });
    const usage = (await ops.get('/api/v1/ai/usage')).body.recent;
    expect(
      usage.some(
        (u: { purpose: string; provider: string }) => u.purpose === 'autopilot_question' && u.provider === 'builtin',
      ),
    ).toBe(true);
  });

  it('writes one daily summary a day into the bell', async () => {
    reply = 'Sab theek hai.';
    await ops
      .put('/api/v1/autopilot/settings')
      .set(csrf)
      .send(settings({ dailySummary: true, summaryHour: 0, timezone: 'UTC' }));
    expect((await run()).summary).toBe(true);
    expect((await run()).summary).toBe(false);
    const bell = (await ops.get('/api/v1/notifications')).body.items;
    expect(bell.filter((n: { kind: string }) => n.kind === 'autopilot_summary')).toHaveLength(1);
  });

  it('keeps each workspace apart', async () => {
    const o = (await beta.get('/api/v1/autopilot')).body;
    expect(o.settings.enabled).toBe(false);
    expect(o.actions).toHaveLength(0);
    expect((await beta.get('/api/v1/autopilot/findings')).body.items).toHaveLength(0);
  });
});
