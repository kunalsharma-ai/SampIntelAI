import { z } from 'zod';
import { ConnectionId } from './qa.js';

/**
 * SampIntel Autopilot: the built-in assistant that runs synthetic QA by itself. It creates scenarios for new QA
 * projects, schedules and retries jobs, audits the synthetic responses, writes a daily summary, raises alerts and
 * answers questions in Hindi or English.
 *
 * Fixed limits, not settings:
 * - It never approves, records or widens a survey-owner authorization. A person does that.
 * - It only schedules jobs for sandbox and approved test environments. Live runs are always started by a person.
 * - Everything it produces is synthetic QA. Nothing it does is, or can be counted as, a real complete.
 */
export const AutopilotSettings = z.object({
  enabled: z.boolean().default(false),
  /** Create a starter scenario set for each new QA project, and a range probe once number questions are seen. */
  autoScenarios: z.boolean().default(true),
  /** Queue a job for the scenarios it created (sandbox and test environments only). */
  autoSchedule: z.boolean().default(true),
  sessionsPerScenario: z.number().int().min(1).max(20).default(2),
  /** Retry jobs that failed for a passing reason (timeout, rate limit, network, provider error). */
  autoRetry: z.boolean().default(true),
  maxRetries: z.number().int().min(0).max(5).default(3),
  /** Check finished sessions for logic, range and routing errors. */
  auditResponses: z.boolean().default(true),
  dailySummary: z.boolean().default(true),
  summaryHour: z.number().int().min(0).max(23).default(9),
  timezone: z.string().min(1).max(64).default('Asia/Kolkata'),
  alerts: z.boolean().default(true),
  /** The AI connection that writes summaries and answers questions. Null means plain rules, no model. */
  connection: ConnectionId.nullable().default(null),
  /** Language of the daily summary. */
  language: z.enum(['en', 'hi']).default('en'),
});
export type AutopilotSettings = z.infer<typeof AutopilotSettings>;
export const AUTOPILOT_DEFAULTS: AutopilotSettings = AutopilotSettings.parse({});

export const AutopilotAsk = z.object({
  question: z.string().trim().min(2).max(500),
  /** auto answers in the language of the question (Devanagari means Hindi). */
  language: z.enum(['auto', 'en', 'hi']).default('auto'),
});
export type AutopilotAsk = z.infer<typeof AutopilotAsk>;

export const AUDIT_CATEGORIES = ['logic', 'range', 'routing'] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];
export const AUDIT_CATEGORY_LABELS: Record<AuditCategory, string> = {
  logic: 'Logic error',
  range: 'Range error',
  routing: 'Routing error',
};

export const AUDIT_KIND_LABELS: Record<string, string> = {
  range_accepted: 'Answer outside the declared range was accepted',
  range_edge_rejected: 'A value inside the declared range was rejected',
  inconsistent_age: 'Age and age band disagree',
  ranking_invalid: 'Ranking repeats an item',
  exclusive_option_combined: '"None" chosen together with other options',
  straightlining: 'Every grid row got the same answer',
  unexpected_terminate: 'Ended in terminate where a complete was expected',
  unexpected_complete: 'Completed where a terminate was expected',
  routing_diverged: 'Same answers, different next question',
};

export const AUTOPILOT_ACTION_KINDS = [
  'enabled',
  'disabled',
  'scenarios_created',
  'range_probe_created',
  'job_scheduled',
  'job_retried',
  'retry_exhausted',
  'waiting_for_person',
  'audit',
  'alert',
  'summary',
] as const;
export type AutopilotActionKind = (typeof AUTOPILOT_ACTION_KINDS)[number];
