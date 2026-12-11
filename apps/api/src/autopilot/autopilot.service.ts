import { Inject, Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { AUTOPILOT_DEFAULTS, AutopilotSettings, type AutopilotActionKind, type QaLanguage } from '@si/contracts';
import {
  aiProjects,
  aiUsageRecords,
  autopilotActions,
  autopilotFindings,
  autopilotSessionAudits,
  executionEvents,
  executionJobs,
  notifications,
  projectAuthorizations,
  qaScenarios,
  qualityAssessments,
  settings,
  surveyQuestionRecords,
  syntheticProfiles,
  syntheticSessions,
  tenants,
  withTenant,
  type Db,
  type Tx,
} from '@si/db';
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, notExists, or, sql } from 'drizzle-orm';
import { ENV, type Env } from '../config.js';
import { DB } from '../db/db.module.js';
import { stateOf } from '../qa/authorizations.js';
import { ModelGateway } from '../qa/gateway.js';
import { KILL_KEY } from '../qa/worker.js';
import { QaService } from '../qa/qa.service.js';
import { auditSession, routingDivergence, type AuditFinding, type AuditRecord } from './audit.js';
import {
  askPrompt,
  groundedIn,
  languageOf,
  ruleAnswer,
  summaryPrompt,
  summaryText,
  type Facts,
  type Lang,
} from './assistant.js';

export const AUTOPILOT_KEY = 'autopilot';
/** Failures that pass on their own. Authorization, budget, security and emergency stops are never retried. */
const RETRYABLE = new Set(['model_timeout', 'model_rate_limited', 'model_network_error', 'model_provider_error']);
/** The Autopilot only ever runs these environments by itself. Live runs are started by a person. */
const AUTO_ENVIRONMENTS = new Set(['sandbox', 'test']);
const AUTOPILOT_ACTOR = 'autopilot';

type Project = typeof aiProjects.$inferSelect;
type Auth = typeof projectAuthorizations.$inferSelect;

/** The starter scenario set: library profiles chosen to walk the main paths, a German and a Hindi run. */
const STARTER: {
  name: string;
  profile: string;
  objective: 'complete_path' | 'terminate_path' | 'any';
  language: QaLanguage;
}[] = [
  { name: 'Autopilot: qualifier completes', profile: 'FP-01', objective: 'complete_path', language: 'en' },
  { name: 'Autopilot: under age terminates', profile: 'FP-05', objective: 'terminate_path', language: 'en' },
  { name: 'Autopilot: rare shopper terminates', profile: 'FP-07', objective: 'terminate_path', language: 'en' },
  { name: 'Autopilot: 55+ quota path', profile: 'FP-06', objective: 'any', language: 'en' },
  { name: 'Autopilot: German language', profile: 'FP-03', objective: 'complete_path', language: 'de' },
  { name: 'Autopilot: Hindi language', profile: 'FP-04', objective: 'complete_path', language: 'hi' },
];

export interface PassResult {
  scenarios: number;
  jobs: number;
  retries: number;
  audited: number;
  findings: number;
  alerts: number;
  summary: boolean;
}
const empty = (): PassResult => ({
  scenarios: 0,
  jobs: 0,
  retries: 0,
  audited: 0,
  findings: 0,
  alerts: 0,
  summary: false,
});

/** Local date and hour in a time zone, for the daily summary. */
export function localClock(now: Date, timezone: string) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const g = (k: string) => p.find((x) => x.type === k)?.value ?? '00';
  return { date: `${g('year')}-${g('month')}-${g('day')}`, hour: Number(g('hour')) };
}

@Injectable()
export class AutopilotService implements OnModuleInit, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly log = new Logger('Autopilot');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(ENV) private readonly env: Env,
    private readonly gateway: ModelGateway,
    private readonly qa: QaService,
  ) {}

  onModuleInit() {
    if (this.env.NODE_ENV !== 'test' && this.env.AUTOPILOT_TICK_SECONDS > 0)
      this.timer = setInterval(
        () => void this.tick().catch((e) => this.log.error(e)),
        this.env.AUTOPILOT_TICK_SECONDS * 1000,
      );
  }
  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /* ------------------------------------------------------------------ settings */

  async settingsOf(tx: Tx): Promise<AutopilotSettings> {
    const [row] = await tx.select().from(settings).where(eq(settings.key, AUTOPILOT_KEY)).limit(1);
    const parsed = AutopilotSettings.safeParse(row?.value ?? {});
    return parsed.success ? parsed.data : AUTOPILOT_DEFAULTS;
  }

  async saveSettings(tx: Tx, tenantId: string, userId: string, value: AutopilotSettings) {
    const before = await this.settingsOf(tx);
    await tx
      .insert(settings)
      .values({ tenantId, key: AUTOPILOT_KEY, value, updatedBy: userId })
      .onConflictDoUpdate({
        target: [settings.tenantId, settings.key],
        set: { value, updatedBy: userId, updatedAt: new Date(), version: sql`${settings.version} + 1` },
      });
    if (before.enabled !== value.enabled)
      await this.act(
        tx,
        tenantId,
        value.enabled ? 'enabled' : 'disabled',
        value.enabled ? 'Autopilot turned on' : 'Autopilot turned off',
      );
    return before;
  }

  private act(
    tx: Tx,
    tenantId: string,
    kind: AutopilotActionKind,
    title: string,
    extra: { projectId?: string | null; jobId?: string | null; detail?: Record<string, unknown> } = {},
  ) {
    return tx.insert(autopilotActions).values({
      tenantId,
      kind,
      title,
      projectId: extra.projectId ?? null,
      jobId: extra.jobId ?? null,
      detail: extra.detail ?? {},
    });
  }

  private async done(tx: Tx, kind: AutopilotActionKind, where: { projectId?: string; jobId?: string; key?: string }) {
    const [r] = await tx
      .select({ id: autopilotActions.id })
      .from(autopilotActions)
      .where(
        and(
          eq(autopilotActions.kind, kind),
          where.projectId ? eq(autopilotActions.projectId, where.projectId) : undefined,
          where.jobId ? eq(autopilotActions.jobId, where.jobId) : undefined,
          where.key ? sql`${autopilotActions.detail}->>'key' = ${where.key}` : undefined,
        ),
      )
      .limit(1);
    return !!r;
  }

  /** One alert per key, ever: the bell gets it and the feed records it. */
  private async alert(
    tx: Tx,
    tenantId: string,
    key: string,
    a: {
      severity: 'info' | 'warning' | 'critical';
      title: string;
      body: string;
      link: string;
      projectId?: string;
      jobId?: string;
    },
  ) {
    if (await this.done(tx, 'alert', { key })) return 0;
    await tx.insert(notifications).values({
      tenantId,
      kind: 'autopilot',
      severity: a.severity,
      title: a.title,
      body: a.body,
      link: a.link,
    });
    await this.act(tx, tenantId, 'alert', a.title, {
      projectId: a.projectId,
      jobId: a.jobId,
      detail: { key, severity: a.severity, body: a.body },
    });
    return 1;
  }

  /* ------------------------------------------------------------------ the loop */

  async tick(now = new Date(), onlyTenant?: string): Promise<PassResult> {
    if (this.running && !onlyTenant) return empty();
    if (!onlyTenant) this.running = true;
    try {
      const ts = onlyTenant
        ? [{ id: onlyTenant }]
        : await this.db.select({ id: tenants.id }).from(tenants).where(eq(tenants.status, 'active'));
      const total = empty();
      for (const t of ts) {
        const r = await withTenant(this.db, t.id, (tx) => this.pass(tx, t.id, now));
        for (const k of Object.keys(total) as (keyof PassResult)[])
          (total as unknown as Record<string, number | boolean>)[k] =
            typeof r[k] === 'boolean'
              ? (total[k] as boolean) || (r[k] as boolean)
              : (total[k] as number) + (r[k] as number);
      }
      return total;
    } finally {
      if (!onlyTenant) this.running = false;
    }
  }

  /** One pass for one tenant. An advisory lock keeps two API processes from doing the same work twice. */
  async pass(tx: Tx, tenantId: string, now: Date): Promise<PassResult> {
    const r = empty();
    const s = await this.settingsOf(tx);
    if (!s.enabled) return r;
    const [lock] = await tx
      .execute<{ ok: boolean }>(sql`select pg_try_advisory_xact_lock(hashtext(${`autopilot:${tenantId}`})) as ok`)
      .then((x) => x.rows);
    if (!lock?.ok) return r;
    const [kill] = await tx.select().from(settings).where(eq(settings.key, KILL_KEY)).limit(1);
    const killed = !!(kill?.value as { on?: boolean } | undefined)?.on;

    if (s.autoScenarios) await this.scenarioPass(tx, tenantId, s, killed, now, r);
    if (s.autoRetry && !killed) await this.retryPass(tx, tenantId, s, now, r);
    if (s.auditResponses) await this.auditPass(tx, tenantId, s, r);
    if (s.alerts) await this.alertPass(tx, tenantId, now, r);
    if (s.dailySummary) await this.summaryPass(tx, tenantId, s, now, r);
    return r;
  }

  /* ------------------------------------------------------------------ scenarios and scheduling */

  private async profiles(tx: Tx, tenantId: string) {
    await this.qa.ensureLibrary(tx, tenantId);
    const rows = await tx.select().from(syntheticProfiles).where(eq(syntheticProfiles.builtin, true));
    return new Map(rows.map((p) => [p.code, p]));
  }

  private async scenarioPass(
    tx: Tx,
    tenantId: string,
    s: AutopilotSettings,
    killed: boolean,
    now: Date,
    r: PassResult,
  ) {
    const projects = await tx
      .select({ p: aiProjects, a: projectAuthorizations })
      .from(aiProjects)
      .innerJoin(projectAuthorizations, eq(projectAuthorizations.id, aiProjects.authorizationId))
      .where(eq(aiProjects.status, 'active'))
      .orderBy(asc(aiProjects.createdAt))
      .limit(50);
    let lib: Awaited<ReturnType<AutopilotService['profiles']>> | null = null;
    for (const { p, a } of projects) {
      // 1. A starter scenario set, once, for a project that has none.
      if (!(await this.done(tx, 'scenarios_created', { projectId: p.id }))) {
        const [has] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(qaScenarios)
          .where(eq(qaScenarios.projectId, p.id));
        if ((has?.n ?? 0) === 0) {
          lib ??= await this.profiles(tx, tenantId);
          const rows = STARTER.flatMap((x) => {
            const pr = lib!.get(x.profile);
            return pr
              ? [
                  {
                    tenantId,
                    projectId: p.id,
                    name: x.name,
                    profileId: pr.id,
                    objective: x.objective,
                    language: x.language,
                    timing: 'nominal',
                    answerStrategy: 'rules',
                    assertions: {},
                    overrides: {},
                  },
                ]
              : [];
          });
          const made = await tx.insert(qaScenarios).values(rows).returning({ id: qaScenarios.id });
          r.scenarios += made.length;
          await this.act(tx, tenantId, 'scenarios_created', `Created ${made.length} starter scenarios for ${p.code}`, {
            projectId: p.id,
            detail: { scenarioIds: made.map((m) => m.id) },
          });
        } else {
          // The project already had scenarios a person wrote; mark it so the Autopilot leaves them alone.
          await this.act(tx, tenantId, 'scenarios_created', `${p.code} already has scenarios; kept them`, {
            projectId: p.id,
            detail: { scenarioIds: [], existing: has?.n ?? 0 },
          });
        }
      }

      // 2. A range probe, once number questions with a declared range have been seen.
      if (!(await this.done(tx, 'range_probe_created', { projectId: p.id }))) {
        const ranged = await tx
          .selectDistinctOn([surveyQuestionRecords.questionId], {
            questionId: surveyQuestionRecords.questionId,
            min: surveyQuestionRecords.minValue,
            max: surveyQuestionRecords.maxValue,
          })
          .from(surveyQuestionRecords)
          .innerJoin(syntheticSessions, eq(syntheticSessions.id, surveyQuestionRecords.sessionId))
          .where(
            and(
              eq(syntheticSessions.projectId, p.id),
              eq(surveyQuestionRecords.inputKind, 'number'),
              or(isNotNull(surveyQuestionRecords.minValue), isNotNull(surveyQuestionRecords.maxValue)),
            ),
          )
          .limit(10);
        if (ranged.length) {
          lib ??= await this.profiles(tx, tenantId);
          const overrides = Object.fromEntries(
            ranged.map((q) => [q.questionId, q.max !== null ? Math.floor(q.max) + 1 : Math.ceil(q.min!) - 1]),
          );
          const [sc] = await tx
            .insert(qaScenarios)
            .values({
              tenantId,
              projectId: p.id,
              name: 'Autopilot: range probe',
              profileId: lib.get('FP-01')!.id,
              objective: 'any',
              language: 'en',
              timing: 'nominal',
              answerStrategy: 'rules',
              assertions: {},
              overrides,
            })
            .returning({ id: qaScenarios.id });
          r.scenarios += 1;
          await this.act(
            tx,
            tenantId,
            'range_probe_created',
            `Created a range probe for ${p.code}: ${Object.keys(overrides).join(', ')} just outside their ranges`,
            { projectId: p.id, detail: { scenarioIds: [sc!.id], overrides } },
          );
        }
      }

      // 3. Queue what the Autopilot created and has not run yet.
      if (!s.autoSchedule) continue;
      const pending = await this.unscheduled(tx, p.id);
      if (!pending.length) continue;
      const blocked = this.blockedReason(p, a, killed, now);
      if (blocked) {
        if (!(await this.done(tx, 'waiting_for_person', { projectId: p.id, key: `${p.id}:${blocked.key}` }))) {
          await this.act(tx, tenantId, 'waiting_for_person', `${p.code}: ${blocked.text}`, {
            projectId: p.id,
            detail: { key: `${p.id}:${blocked.key}` },
          });
          if (s.alerts && blocked.alert)
            r.alerts += await this.alert(tx, tenantId, `wait:${p.id}:${blocked.key}`, {
              severity: 'warning',
              title: `${p.code} is waiting for you`,
              body: blocked.text,
              link: blocked.link,
              projectId: p.id,
            });
        }
        continue;
      }
      const job = await this.queue(tx, tenantId, p, a, pending, s.sessionsPerScenario);
      if ('reason' in job) {
        if (!(await this.done(tx, 'waiting_for_person', { projectId: p.id, key: `${p.id}:${job.reason}` })))
          await this.act(tx, tenantId, 'waiting_for_person', `${p.code}: ${job.text}`, {
            projectId: p.id,
            detail: { key: `${p.id}:${job.reason}` },
          });
        continue;
      }
      r.jobs += 1;
      await this.act(tx, tenantId, 'job_scheduled', `Queued ${job.total} sessions on ${p.code}`, {
        projectId: p.id,
        jobId: job.id,
        detail: { scenarioIds: pending, total: job.total },
      });
    }
  }

  /** Scenarios the Autopilot created for a project that no job has included yet. */
  private async unscheduled(tx: Tx, projectId: string) {
    const made = await tx
      .select({ detail: autopilotActions.detail })
      .from(autopilotActions)
      .where(
        and(
          eq(autopilotActions.projectId, projectId),
          inArray(autopilotActions.kind, ['scenarios_created', 'range_probe_created']),
        ),
      );
    const ids = made.flatMap((m) => (m.detail as { scenarioIds?: string[] }).scenarioIds ?? []);
    if (!ids.length) return [];
    const queued = await tx
      .select({ ids: autopilotActions.detail })
      .from(autopilotActions)
      .where(and(eq(autopilotActions.projectId, projectId), eq(autopilotActions.kind, 'job_scheduled')));
    const done = new Set(queued.flatMap((q) => (q.ids as { scenarioIds?: string[] }).scenarioIds ?? []));
    const live = await tx
      .select({ id: qaScenarios.id })
      .from(qaScenarios)
      .where(and(inArray(qaScenarios.id, ids), isNull(qaScenarios.archivedAt)));
    return live.map((x) => x.id).filter((id) => !done.has(id));
  }

  /** Why the Autopilot may not queue on this project now. Only a person can clear these. */
  blockedReason(p: Project, a: Auth, killed: boolean, now: Date) {
    if (killed) return { key: 'emergency_stop', text: 'the emergency stop is on', link: '/executions', alert: false };
    if (!AUTO_ENVIRONMENTS.has(p.environment))
      return {
        key: 'live_needs_person',
        text: 'scenarios are ready. Live runs are only ever started by a person, from Executions',
        link: '/executions',
        alert: true,
      };
    const st = stateOf(a, now);
    if (st === 'pending')
      return {
        key: 'authorization_pending',
        text: 'scenarios are ready. The survey-owner authorization needs a person to approve it before anything runs',
        link: '/authorizations',
        alert: true,
      };
    if (st !== 'approved')
      return { key: `authorization_${st}`, text: `the authorization is ${st}`, link: '/authorizations', alert: true };
    if (!a.environments.includes(p.environment))
      return {
        key: 'environment',
        text: 'the authorization does not cover this environment',
        link: '/authorizations',
        alert: true,
      };
    return null;
  }

  /** Queue a job with the same checks a person's job gets; the worker checks every rule again before each session. */
  private async queue(tx: Tx, tenantId: string, p: Project, a: Auth, scenarioIds: string[], per: number) {
    const [used] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(syntheticSessions)
      .innerJoin(aiProjects, eq(aiProjects.id, syntheticSessions.projectId))
      .where(eq(aiProjects.authorizationId, a.id));
    const queuedLeft = await tx
      .select({ n: sql<number>`coalesce(sum(${executionJobs.totalSessions} - ${executionJobs.doneSessions}), 0)::int` })
      .from(executionJobs)
      .where(and(eq(executionJobs.authorizationId, a.id), inArray(executionJobs.status, ['queued', 'running'])));
    const left = a.maxSessions - (used?.n ?? 0) - (queuedLeft[0]?.n ?? 0);
    const ids = scenarioIds.slice(0, 20);
    const perScenario = Math.min(per, Math.floor(left / ids.length));
    if (perScenario < 1)
      return {
        reason: 'session_limit',
        text: 'the authorization has no sessions left; a person can widen it',
      } as const;
    const total = ids.length * perScenario;
    const [row] = await tx
      .insert(executionJobs)
      .values({
        tenantId,
        projectId: p.id,
        authorizationId: a.id,
        scenarioIds: ids,
        sessionsPerScenario: perScenario,
        totalSessions: total,
        intervalSeconds: 0,
        createdBy: null,
        createdByEmail: AUTOPILOT_ACTOR,
      })
      .returning();
    await tx
      .insert(executionEvents)
      .values({ tenantId, jobId: row!.id, kind: 'job_queued', detail: { total, by: AUTOPILOT_ACTOR } });
    return { id: row!.id, total };
  }

  /* ------------------------------------------------------------------ retries */

  private async retryPass(tx: Tx, tenantId: string, s: AutopilotSettings, now: Date, r: PassResult) {
    const failed = await tx
      .select()
      .from(executionJobs)
      .where(
        and(eq(executionJobs.status, 'failed'), gte(executionJobs.createdAt, new Date(now.getTime() - 7 * 86_400_000))),
      )
      .limit(50);
    for (const job of failed) {
      if (!job.stopReason || !RETRYABLE.has(job.stopReason)) continue;
      const [n] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(autopilotActions)
        .where(and(eq(autopilotActions.jobId, job.id), eq(autopilotActions.kind, 'job_retried')));
      const tries = n?.n ?? 0;
      if (tries >= s.maxRetries) {
        if (!(await this.done(tx, 'retry_exhausted', { jobId: job.id }))) {
          await this.act(
            tx,
            tenantId,
            'retry_exhausted',
            `Gave up on a job after ${tries} retries (${job.stopReason})`,
            {
              projectId: job.projectId,
              jobId: job.id,
            },
          );
          if (s.alerts)
            r.alerts += await this.alert(tx, tenantId, `exhausted:${job.id}`, {
              severity: 'warning',
              title: 'A QA job keeps failing',
              body: `Retried ${tries} times; it still fails with ${job.stopReason.replace('model_', '').replaceAll('_', ' ')}. Check the AI connection.`,
              link: '/providers',
              projectId: job.projectId,
              jobId: job.id,
            });
        }
        continue;
      }
      const waitMin = 2 ** tries; // 1, 2, 4, 8, 16 minutes
      await tx
        .update(executionJobs)
        .set({
          status: job.doneSessions ? 'running' : 'queued',
          stopReason: null,
          finishedAt: null,
          nextRunAt: new Date(now.getTime() + waitMin * 60_000),
        })
        .where(and(eq(executionJobs.id, job.id), eq(executionJobs.status, 'failed')));
      await tx
        .insert(executionEvents)
        .values({
          tenantId,
          jobId: job.id,
          kind: 'job_retried',
          detail: { by: AUTOPILOT_ACTOR, attempt: tries + 1, after: job.stopReason },
        });
      await this.act(
        tx,
        tenantId,
        'job_retried',
        `Retry ${tries + 1} of ${s.maxRetries} in ${waitMin} min (${job.stopReason})`,
        {
          projectId: job.projectId,
          jobId: job.id,
        },
      );
      r.retries += 1;
    }
  }

  /* ------------------------------------------------------------------ response audit */

  private async auditPass(tx: Tx, tenantId: string, s: AutopilotSettings, r: PassResult) {
    const todo = await tx
      .select({ s: syntheticSessions, objective: qaScenarios.objective, findings: qualityAssessments.findings })
      .from(syntheticSessions)
      .innerJoin(qaScenarios, eq(qaScenarios.id, syntheticSessions.scenarioId))
      .leftJoin(qualityAssessments, eq(qualityAssessments.sessionId, syntheticSessions.id))
      .where(
        notExists(
          tx
            .select({ x: sql`1` })
            .from(autopilotSessionAudits)
            .where(eq(autopilotSessionAudits.sessionId, syntheticSessions.id)),
        ),
      )
      .orderBy(asc(syntheticSessions.startedAt))
      .limit(200);
    if (!todo.length) return;
    const recs = await tx
      .select()
      .from(surveyQuestionRecords)
      .where(
        inArray(
          surveyQuestionRecords.sessionId,
          todo.map((t) => t.s.id),
        ),
      );
    const bySession = new Map<string, AuditRecord[]>();
    for (const q of recs) {
      const list = bySession.get(q.sessionId) ?? [];
      list.push({
        seq: q.seq,
        stage: q.stage,
        questionId: q.questionId,
        inputKind: q.inputKind,
        answer: q.answer,
        validation: q.validation,
        minValue: q.minValue,
        maxValue: q.maxValue,
      });
      bySession.set(q.sessionId, list);
    }
    const found: { sessionId: string; projectId: string; f: AuditFinding }[] = [];
    for (const t of todo) {
      const fs = auditSession({
        objective: t.objective,
        outcome: t.s.outcome,
        records: bySession.get(t.s.id) ?? [],
        quality: (t.findings as { kind: string; questionId?: string; detail?: string }[] | null) ?? [],
      });
      for (const f of fs) found.push({ sessionId: t.s.id, projectId: t.s.projectId, f });
    }
    // Routing must be the same for the same answers: compare each touched project's recent sessions.
    for (const projectId of new Set(todo.map((t) => t.s.projectId))) {
      const recent = await tx
        .select({ id: syntheticSessions.id })
        .from(syntheticSessions)
        .where(eq(syntheticSessions.projectId, projectId))
        .orderBy(desc(syntheticSessions.startedAt))
        .limit(60);
      const ids = recent.map((x) => x.id);
      const rr = ids.length
        ? await tx.select().from(surveyQuestionRecords).where(inArray(surveyQuestionRecords.sessionId, ids))
        : [];
      const grouped = ids
        .slice()
        .reverse()
        .map((id) => ({
          sessionId: id,
          records: rr
            .filter((q) => q.sessionId === id)
            .map((q) => ({ ...q, answer: q.answer as unknown, minValue: q.minValue, maxValue: q.maxValue })),
        }));
      for (const d of routingDivergence(grouped)) found.push({ sessionId: d.sessionId, projectId, f: d.finding });
    }
    let inserted: { category: string; severity: string; projectId: string }[] = [];
    if (found.length)
      inserted = await tx
        .insert(autopilotFindings)
        .values(found.map((x) => ({ tenantId, sessionId: x.sessionId, projectId: x.projectId, ...x.f })))
        .onConflictDoNothing()
        .returning({
          category: autopilotFindings.category,
          severity: autopilotFindings.severity,
          projectId: autopilotFindings.projectId,
        });
    await tx
      .insert(autopilotSessionAudits)
      .values(
        todo.map((t) => ({
          tenantId,
          sessionId: t.s.id,
          findings: found.filter((x) => x.sessionId === t.s.id).length,
        })),
      )
      .onConflictDoNothing();
    r.audited += todo.length;
    r.findings += inserted.length;
    const c = (k: string) => inserted.filter((x) => x.category === k).length;
    await this.act(
      tx,
      tenantId,
      'audit',
      `Audited ${todo.length} sessions: ${c('range')} range, ${c('logic')} logic, ${c('routing')} routing findings`,
      { detail: { sessions: todo.length, range: c('range'), logic: c('logic'), routing: c('routing') } },
    );
    const high = inserted.filter((x) => x.severity === 'high');
    if (s.alerts)
      for (const projectId of new Set(high.map((x) => x.projectId))) {
        const n = high.filter((x) => x.projectId === projectId).length;
        const [p] = await tx.select({ code: aiProjects.code }).from(aiProjects).where(eq(aiProjects.id, projectId));
        r.alerts += await this.alert(tx, tenantId, `findings:${projectId}:${new Date().toISOString().slice(0, 10)}`, {
          severity: 'critical',
          title: `Survey defects found on ${p?.code ?? 'a QA project'}`,
          body: `${n} high-severity range, logic or routing findings. Open the Autopilot page to see each one.`,
          link: '/autopilot',
          projectId,
        });
      }
  }

  /* ------------------------------------------------------------------ alerts */

  private async alertPass(tx: Tx, tenantId: string, now: Date, r: PassResult) {
    const soon = await tx
      .select()
      .from(projectAuthorizations)
      .where(
        and(
          eq(projectAuthorizations.status, 'approved'),
          gte(projectAuthorizations.expiresAt, now),
          sql`${projectAuthorizations.expiresAt} < ${new Date(now.getTime() + 3 * 86_400_000)}`,
        ),
      );
    for (const a of soon)
      r.alerts += await this.alert(tx, tenantId, `expiring:${a.id}`, {
        severity: 'warning',
        title: `Authorization for ${a.surveyOwner} expires soon`,
        body: `It ends ${a.expiresAt.toISOString().slice(0, 16).replace('T', ' ')} UTC. Jobs stop then; a person can record a renewed authorization.`,
        link: '/authorizations',
      });
    const day = localClock(now, 'UTC').date;
    for (const b of await this.gateway.budgets(tx, null)) {
      const pct = b.limitMicros ? Math.round((b.spentMicros / b.limitMicros) * 100) : 0;
      if (pct >= 80)
        r.alerts += await this.alert(tx, tenantId, `budget:${b.id}:${b.period === 'day' ? day : day.slice(0, 7)}`, {
          severity: pct >= 100 ? 'critical' : 'warning',
          title: `Model budget at ${pct}%`,
          body: `The ${b.period === 'day' ? 'daily' : 'monthly'} ${b.scope} budget is at ${pct}%. Calls stop at 100%.`,
          link: '/budgets',
        });
    }
  }

  /* ------------------------------------------------------------------ facts, summary and questions */

  async facts(tx: Tx, now = new Date()): Promise<Facts> {
    const day = new Date(now.getTime() - 86_400_000);
    const week = new Date(now.getTime() - 7 * 86_400_000);
    const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const [proj, auths, jobs, sess, fnd, top, spend, recent, kill, s, budgets] = await Promise.all([
      tx
        .select({ status: aiProjects.status, n: sql<number>`count(*)::int` })
        .from(aiProjects)
        .groupBy(aiProjects.status),
      tx.select().from(projectAuthorizations),
      tx
        .select({
          status: executionJobs.status,
          waiting: sql<number>`count(*) filter (where ${executionJobs.waitingFor} is not null)::int`,
          recent: sql<number>`count(*) filter (where ${executionJobs.finishedAt} >= ${day})::int`,
          n: sql<number>`count(*)::int`,
        })
        .from(executionJobs)
        .groupBy(executionJobs.status),
      tx
        .select({ outcome: syntheticSessions.outcome, n: sql<number>`count(*)::int` })
        .from(syntheticSessions)
        .where(gte(syntheticSessions.startedAt, day))
        .groupBy(syntheticSessions.outcome),
      tx
        .select({ category: autopilotFindings.category, n: sql<number>`count(*)::int` })
        .from(autopilotFindings)
        .where(gte(autopilotFindings.at, week))
        .groupBy(autopilotFindings.category),
      tx
        .select({
          questionId: autopilotFindings.questionId,
          kind: autopilotFindings.kind,
          n: sql<number>`count(*)::int`,
        })
        .from(autopilotFindings)
        .where(gte(autopilotFindings.at, week))
        .groupBy(autopilotFindings.questionId, autopilotFindings.kind)
        .orderBy(desc(sql`3`))
        .limit(5),
      tx
        .select({ c: sql<string>`coalesce(sum(${aiUsageRecords.costMicros}), 0)` })
        .from(aiUsageRecords)
        .where(gte(aiUsageRecords.at, midnight)),
      tx.select().from(autopilotActions).orderBy(desc(autopilotActions.at)).limit(5),
      tx.select().from(settings).where(eq(settings.key, KILL_KEY)).limit(1),
      this.settingsOf(tx),
      this.gateway.budgets(tx, null),
    ]);
    const pc = (st: string) => proj.find((p) => p.status === st)?.n ?? 0;
    const jc = (st: string) => jobs.find((j) => j.status === st);
    const so = (o: string) => sess.find((x) => x.outcome === o)?.n ?? 0;
    const total = sess.reduce((n, x) => n + x.n, 0);
    const fc = (c: string) => fnd.find((x) => x.category === c)?.n ?? 0;
    return {
      at: now.toISOString(),
      killSwitch: !!(kill[0]?.value as { on?: boolean } | undefined)?.on,
      autopilotOn: s.enabled,
      projects: { active: pc('active'), paused: pc('paused'), closed: pc('closed') },
      authorizations: {
        pending: auths.filter((a) => a.status === 'pending').length,
        active: auths.filter((a) => stateOf(a, now) === 'approved').length,
        expiringSoon: auths
          .filter((a) => stateOf(a, now) === 'approved' && a.expiresAt.getTime() - now.getTime() < 7 * 86_400_000)
          .map((a) => ({ code: a.surveyOwner, expiresAt: a.expiresAt.toISOString() })),
      },
      jobs: {
        queued: jc('queued')?.n ?? 0,
        running: jc('running')?.n ?? 0,
        waiting: (jc('queued')?.waiting ?? 0) + (jc('running')?.waiting ?? 0),
        finished24h: jc('finished')?.recent ?? 0,
        failed24h: jc('failed')?.recent ?? 0,
        stopped24h: jc('stopped')?.recent ?? 0,
      },
      sessions24h: {
        total,
        complete: so('complete'),
        terminate: so('terminate'),
        other: total - so('complete') - so('terminate'),
      },
      findings7d: { range: fc('range'), logic: fc('logic'), routing: fc('routing'), top },
      spendTodayUsd: Number(spend[0]?.c ?? 0) / 1_000_000,
      budgetsOver80: budgets
        .map((b) => ({
          scope: `${b.period} ${b.scope}`,
          percent: b.limitMicros ? Math.round((b.spentMicros / b.limitMicros) * 100) : 0,
        }))
        .filter((b) => b.percent >= 80),
      recent: recent.map((a) => ({ kind: a.kind, title: a.title, at: a.at.toISOString() })),
    };
  }

  private async summaryPass(tx: Tx, tenantId: string, s: AutopilotSettings, now: Date, r: PassResult) {
    const clock = localClock(now, s.timezone);
    if (clock.hour < s.summaryHour) return;
    if (await this.done(tx, 'summary', { key: clock.date })) return;
    const out = await this.summary(tx, tenantId, s, now);
    await tx.insert(notifications).values({
      tenantId,
      kind: 'autopilot_summary',
      severity: 'info',
      title: `${out.title} · ${clock.date}`,
      body: out.body.slice(0, 2000),
      link: '/autopilot',
    });
    await this.act(tx, tenantId, 'summary', `Daily summary for ${clock.date}`, {
      detail: { key: clock.date, source: out.source, body: out.body.slice(0, 2000) },
    });
    r.summary = true;
  }

  /** The summary text: written by the chosen model when it stays within the facts, by rules otherwise. */
  async summary(tx: Tx, tenantId: string, s: AutopilotSettings, now = new Date()) {
    const f = await this.facts(tx, now);
    const lang: Lang = s.language;
    const base = summaryText(f, lang);
    if (s.connection) {
      const m = await this.gateway.write(tx, { tenantId }, s.connection, 'autopilot_summary', summaryPrompt(f, lang));
      if ('text' in m && groundedIn(m.text, f))
        return { title: base.title, body: m.text, source: 'model' as const, modelVersion: m.modelVersion };
    }
    return { ...base, source: 'rules' as const, modelVersion: null };
  }

  async ask(tx: Tx, tenantId: string, question: string, language: 'auto' | 'en' | 'hi') {
    const s = await this.settingsOf(tx);
    const f = await this.facts(tx);
    const lang = languageOf(question, language);
    const rules = ruleAnswer(question, f, lang);
    if (s.connection) {
      const m = await this.gateway.write(
        tx,
        { tenantId },
        s.connection,
        'autopilot_question',
        askPrompt(question, f, lang),
      );
      if ('text' in m && groundedIn(m.text, f, question))
        return {
          answer: m.text,
          language: lang,
          source: 'model' as const,
          modelVersion: m.modelVersion,
          fallback: null,
        };
      return {
        answer: rules,
        language: lang,
        source: 'rules' as const,
        modelVersion: null,
        fallback: 'failed' in m ? m.failed : 'ungrounded',
      };
    }
    return { answer: rules, language: lang, source: 'rules' as const, modelVersion: null, fallback: null };
  }
}
