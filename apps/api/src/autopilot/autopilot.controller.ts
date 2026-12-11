import { Body, Controller, Get, HttpCode, Inject, Post, Put, Query } from '@nestjs/common';
import { AUDIT_CATEGORIES, AutopilotAsk, AutopilotSettings } from '@si/contracts';
import { aiProjects, autopilotActions, autopilotFindings, providerConfigurations, withTenant, type Db } from '@si/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { actorOf, AuditService } from '../audit/audit.service.js';
import type { RequestContext } from '../common/context.js';
import { Ctx, RequirePermissions } from '../common/decorators.js';
import { problem } from '../common/problem.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { DB } from '../db/db.module.js';
import { AutopilotService } from './autopilot.service.js';

const FindingsQuery = z.object({
  projectId: z.uuid().optional(),
  category: z.enum(AUDIT_CATEGORIES).optional(),
});

/** SampIntel Autopilot: settings, its activity feed, response-audit findings, run-now, summary and questions. */
@Controller('autopilot')
export class AutopilotController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly autopilot: AutopilotService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @RequirePermissions('qa_projects.read')
  overview(@Ctx() ctx: RequestContext) {
    return withTenant(this.db, ctx.tenantId, async (tx) => {
      const [settings, facts, actions, connections] = await Promise.all([
        this.autopilot.settingsOf(tx),
        this.autopilot.facts(tx),
        tx.select().from(autopilotActions).orderBy(desc(autopilotActions.at)).limit(60),
        tx
          .select({
            id: providerConfigurations.provider,
            label: providerConfigurations.label,
            kind: providerConfigurations.kind,
            model: providerConfigurations.model,
          })
          .from(providerConfigurations),
      ]);
      return {
        settings,
        facts,
        connections: connections.filter((c) => c.kind !== 'fixture'),
        actions: actions.map((a) => ({ ...a, at: a.at.toISOString() })),
        limits: [
          'A person approves every survey-owner authorization; the Autopilot never does.',
          'The Autopilot runs only sandbox and approved test environments. Live runs are started by a person.',
          'Every session is synthetic QA. Nothing it runs is, or can be counted as, a real complete.',
        ],
      };
    });
  }

  @Put('settings')
  @RequirePermissions('executions.run')
  save(@Ctx() ctx: RequestContext, @Body(new ZodPipe(AutopilotSettings)) b: AutopilotSettings) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: b.timezone });
    } catch {
      throw problem.badRequest('timezone_unknown', 'Use a time zone such as Asia/Kolkata');
    }
    return withTenant(this.db, ctx.tenantId, async (tx) => {
      if (b.connection) {
        const [c] = await tx
          .select({ kind: providerConfigurations.kind })
          .from(providerConfigurations)
          .where(eq(providerConfigurations.provider, b.connection));
        if (!c || c.kind === 'fixture')
          throw problem.badRequest('connection_unknown', 'Pick an AI from AI API Management, or none for plain rules');
      }
      const before = await this.autopilot.saveSettings(tx, ctx.tenantId, ctx.userId, b);
      await this.audit.write(tx, actorOf(ctx), {
        action: 'autopilot.settings_changed',
        targetType: 'settings',
        targetId: 'autopilot',
        details: { before, after: b },
      });
      return b;
    });
  }

  /** Runs one Autopilot pass for this workspace now, instead of waiting for the next one. */
  @Post('run')
  @HttpCode(200)
  @RequirePermissions('executions.run')
  async run(@Ctx() ctx: RequestContext) {
    const r = await this.autopilot.tick(new Date(), ctx.tenantId);
    await withTenant(this.db, ctx.tenantId, (tx) =>
      this.audit.write(tx, actorOf(ctx), {
        action: 'autopilot.run_now',
        targetType: 'settings',
        targetId: 'autopilot',
        details: { ...r },
      }),
    );
    return r;
  }

  @Get('findings')
  @RequirePermissions('results.read')
  findings(@Ctx() ctx: RequestContext, @Query() raw: unknown) {
    const q = new ZodPipe(FindingsQuery).transform(raw);
    return withTenant(this.db, ctx.tenantId, async (tx) => {
      const where = and(
        q.projectId ? eq(autopilotFindings.projectId, q.projectId) : undefined,
        q.category ? eq(autopilotFindings.category, q.category) : undefined,
      );
      const [rows, counts] = await Promise.all([
        tx
          .select({ f: autopilotFindings, code: aiProjects.code })
          .from(autopilotFindings)
          .innerJoin(aiProjects, eq(aiProjects.id, autopilotFindings.projectId))
          .where(where)
          .orderBy(desc(autopilotFindings.at))
          .limit(200),
        tx
          .select({
            category: autopilotFindings.category,
            severity: autopilotFindings.severity,
            n: sql<number>`count(*)::int`,
          })
          .from(autopilotFindings)
          .where(where)
          .groupBy(autopilotFindings.category, autopilotFindings.severity),
      ]);
      return {
        items: rows.map((r) => ({ ...r.f, at: r.f.at.toISOString(), projectCode: r.code })),
        counts,
      };
    });
  }

  @Get('summary')
  @RequirePermissions('qa_projects.read')
  summary(@Ctx() ctx: RequestContext) {
    return withTenant(this.db, ctx.tenantId, async (tx) =>
      this.autopilot.summary(tx, ctx.tenantId, await this.autopilot.settingsOf(tx)),
    );
  }

  /** Read-only questions in Hindi or English, answered from this workspace's own facts. */
  @Post('ask')
  @HttpCode(200)
  @RequirePermissions('qa_projects.read')
  ask(@Ctx() ctx: RequestContext, @Body(new ZodPipe(AutopilotAsk)) b: AutopilotAsk) {
    return withTenant(this.db, ctx.tenantId, (tx) => this.autopilot.ask(tx, ctx.tenantId, b.question, b.language));
  }
}
