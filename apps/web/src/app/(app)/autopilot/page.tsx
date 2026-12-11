'use client';
import { AUDIT_CATEGORY_LABELS, AUDIT_KIND_LABELS, type AuditCategory, type AutopilotSettings } from '@si/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlarmClock,
  BellRing,
  Bot,
  Brain,
  CalendarClock,
  CheckCircle2,
  FileSearch,
  GitBranch,
  Hand,
  Languages,
  ListChecks,
  Lock,
  MessageCircleQuestion,
  Play,
  RefreshCcw,
  Ruler,
  Send,
  Sparkles,
  Wand2,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { CountUp } from '@/components/fun/count-up';
import { FunSwitch } from '@/components/fun/fun-switch';
import { FunTabs } from '@/components/fun/fun-tabs';
import { Tilt } from '@/components/fun/tilt';
import { Field, SyntheticBanner, Table, Td, errMsg, when } from '@/components/qa/kit';
import { useCan } from '@/components/session';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Input, Select } from '@/components/ui/input';
import { Loading, NoPermission } from '@/components/ui/states';
import { api } from '@/lib/api';
import { cn } from '@/lib/cn';

interface Facts {
  killSwitch: boolean;
  projects: { active: number };
  authorizations: { pending: number; active: number };
  jobs: { queued: number; running: number; waiting: number; finished24h: number; failed24h: number };
  sessions24h: { total: number; complete: number };
  findings7d: { range: number; logic: number; routing: number };
}
interface Action {
  id: string;
  kind: string;
  title: string;
  at: string;
  projectId: string | null;
  jobId: string | null;
}
interface Overview {
  settings: AutopilotSettings;
  facts: Facts;
  connections: { id: string; label: string; kind: string; model: string }[];
  actions: Action[];
  limits: string[];
}
interface Finding {
  id: string;
  at: string;
  projectCode: string;
  category: AuditCategory;
  kind: string;
  severity: 'low' | 'medium' | 'high';
  questionId: string;
  detail: string;
}
interface Reply {
  answer: string;
  language: 'en' | 'hi' | 'hinglish';
  source: 'model' | 'rules';
  modelVersion: string | null;
}

const TINT = {
  violet: 'from-violet-500 to-fuchsia-500',
  sky: 'from-sky-400 to-indigo-500',
  mint: 'from-emerald-400 to-teal-500',
  sun: 'from-amber-400 to-orange-500',
  pink: 'from-pink-400 to-rose-500',
} as const;

const ACTION_ICON: Record<string, [LucideIcon, keyof typeof TINT]> = {
  enabled: [Bot, 'mint'],
  disabled: [Bot, 'pink'],
  scenarios_created: [Wand2, 'violet'],
  range_probe_created: [Ruler, 'violet'],
  job_scheduled: [CalendarClock, 'sky'],
  job_retried: [RefreshCcw, 'sun'],
  retry_exhausted: [RefreshCcw, 'pink'],
  waiting_for_person: [Hand, 'sun'],
  audit: [FileSearch, 'mint'],
  alert: [BellRing, 'pink'],
  summary: [Sparkles, 'sky'],
};

function Tile({ icon: Icon, tint, className }: { icon: LucideIcon; tint: keyof typeof TINT; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'grid size-10 shrink-0 place-items-center rounded-2xl bg-gradient-to-br text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.4),0_3px_0_rgb(0_0_0/0.15),0_10px_18px_-8px_rgb(0_0_0/0.4)]',
        TINT[tint],
        className,
      )}
    >
      <Icon className="size-5" />
    </span>
  );
}

function Stat({
  label,
  value,
  icon,
  tint,
  delay,
}: {
  label: string;
  value: number;
  icon: LucideIcon;
  tint: keyof typeof TINT;
  delay: number;
}) {
  return (
    <Tilt className="fun-pop" style={{ ['--d' as string]: `${delay}ms` }}>
      <Card className="fun-wiggle flex h-full items-center gap-3 p-4">
        <Tile icon={icon} tint={tint} />
        <div>
          <p className="text-2xl font-extrabold tracking-tight">
            <CountUp value={value} />
          </p>
          <p className="text-xs font-semibold tracking-wide text-muted uppercase">{label}</p>
        </div>
      </Card>
    </Tilt>
  );
}

/** The robot mascot: CSS only, decorative, and still when motion is off. */
function Robot({ on }: { on: boolean }) {
  return (
    <div aria-hidden className="relative mx-auto grid h-40 w-40 place-items-center [perspective:700px]">
      <div className="fun-spin absolute inset-0 rounded-full border-[5px] border-dashed border-violet-400/50 [transform:rotateX(65deg)]" />
      <div className={cn('fun-float relative', !on && 'opacity-70 grayscale')}>
        <div className="mx-auto h-4 w-1 rounded bg-violet-500">
          <span
            className={cn(
              'absolute -top-2 left-1/2 size-3 -translate-x-1/2 rounded-full',
              on ? 'animate-pulse bg-emerald-400' : 'bg-slate-400',
            )}
          />
        </div>
        <div className="grid h-20 w-24 place-items-center rounded-3xl bg-gradient-to-br from-violet-500 to-fuchsia-500 shadow-[inset_0_2px_0_rgb(255_255_255/0.4),0_6px_0_rgb(0_0_0/0.15),0_18px_30px_-12px_rgb(124_58_237/0.7)]">
          <div className="flex gap-3">
            <span className="size-4 rounded-full bg-white shadow-inner" />
            <span className="size-4 rounded-full bg-white shadow-inner" />
          </div>
          <span className="-mt-3 h-1.5 w-8 rounded-full bg-white/80" />
        </div>
      </div>
    </div>
  );
}

function SettingRow({
  icon,
  tint,
  title,
  hint,
  children,
}: {
  icon: LucideIcon;
  tint: keyof typeof TINT;
  title: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className="fun-wiggle flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-surface-2/60 p-3">
      <Tile icon={icon} tint={tint} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold">{title}</p>
        <p className="text-xs text-muted">{hint}</p>
      </div>
      {children}
    </div>
  );
}

function Settings({ data, canRun }: { data: Overview; canRun: boolean }) {
  const qc = useQueryClient();
  const [s, setS] = useState(data.settings);
  useEffect(() => setS(data.settings), [data.settings]);
  const save = useMutation({
    mutationFn: (v: AutopilotSettings) => api<AutopilotSettings>('/autopilot/settings', { method: 'PUT', body: v }),
    onSuccess: (v) => {
      toast.success(v.enabled ? 'Autopilot settings saved' : 'Autopilot is off');
      void qc.invalidateQueries({ queryKey: ['autopilot'] });
    },
    onError: (e) => toast.error(errMsg(e)),
  });
  const set = <K extends keyof AutopilotSettings>(k: K, v: AutopilotSettings[K], now = true) => {
    const next = { ...s, [k]: v };
    setS(next);
    if (now) save.mutate(next);
  };
  const sw = (
    k: 'autoScenarios' | 'autoSchedule' | 'autoRetry' | 'auditResponses' | 'dailySummary' | 'alerts',
    label: string,
  ) =>
    canRun ? (
      <FunSwitch checked={s[k]} onCheckedChange={(v) => set(k, v)} label={label} />
    ) : (
      <Badge>{s[k] ? 'On' : 'Off'}</Badge>
    );
  return (
    <Card>
      <CardHeader
        title="What the Autopilot does"
        description="Each switch saves at once. It never does more than these."
      />
      <CardBody className="grid gap-3 md:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
        <SettingRow
          icon={Wand2}
          tint="violet"
          title="Create QA scenarios"
          hint="A starter set for each new QA project (complete, terminate, quota, German, Hindi), then a range probe once number questions are seen"
        >
          {sw('autoScenarios', 'Create')}
        </SettingRow>
        <SettingRow
          icon={CalendarClock}
          tint="sky"
          title="Schedule jobs"
          hint={`Sandbox and approved test environments only, ${s.sessionsPerScenario} sessions per scenario`}
        >
          {sw('autoSchedule', 'Schedule')}
        </SettingRow>
        <SettingRow
          icon={RefreshCcw}
          tint="sun"
          title="Retry failed jobs"
          hint={`Timeouts, rate limits and network errors, up to ${s.maxRetries} times with growing waits. Safety stops are never retried.`}
        >
          {sw('autoRetry', 'Retry')}
        </SettingRow>
        <SettingRow
          icon={FileSearch}
          tint="mint"
          title="Audit responses"
          hint="Logic, range and routing errors in every finished session"
        >
          {sw('auditResponses', 'Audit')}
        </SettingRow>
        <SettingRow
          icon={Sparkles}
          tint="pink"
          title="Daily summary"
          hint={`In the bell every day at ${String(s.summaryHour).padStart(2, '0')}:00, ${s.timezone}`}
        >
          {sw('dailySummary', 'Summary')}
        </SettingRow>
        <SettingRow
          icon={BellRing}
          tint="pink"
          title="Alerts"
          hint="Defects found, jobs that keep failing, authorizations about to expire, budgets above 80%, work waiting for you"
        >
          {sw('alerts', 'Alerts')}
        </SettingRow>
      </CardBody>
      <CardBody className="grid gap-3 border-t border-border sm:grid-cols-2 2xl:grid-cols-3">
        <Field label="AI for summaries and answers" htmlFor="ap-conn" hint="Plain rules work with no AI at all">
          <Select
            id="ap-conn"
            disabled={!canRun}
            value={s.connection ?? ''}
            onChange={(e) => set('connection', e.target.value || null)}
          >
            <option value="">Plain rules (no AI)</option>
            {data.connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label} · {c.model}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Summary language" htmlFor="ap-lang">
          <Select
            id="ap-lang"
            disabled={!canRun}
            value={s.language}
            onChange={(e) => set('language', e.target.value as 'en' | 'hi')}
          >
            <option value="en">English</option>
            <option value="hi">हिन्दी (Hindi)</option>
          </Select>
        </Field>
        <Field label="Summary hour" htmlFor="ap-hour">
          <Input
            id="ap-hour"
            type="number"
            min={0}
            max={23}
            disabled={!canRun}
            value={s.summaryHour}
            onChange={(e) => set('summaryHour', Number(e.target.value), false)}
            onBlur={() => save.mutate(s)}
          />
        </Field>
        <Field label="Sessions per scenario" htmlFor="ap-per">
          <Input
            id="ap-per"
            type="number"
            min={1}
            max={20}
            disabled={!canRun}
            value={s.sessionsPerScenario}
            onChange={(e) => set('sessionsPerScenario', Number(e.target.value), false)}
            onBlur={() => save.mutate(s)}
          />
        </Field>
        <Field label="Max retries" htmlFor="ap-retries">
          <Input
            id="ap-retries"
            type="number"
            min={0}
            max={5}
            disabled={!canRun}
            value={s.maxRetries}
            onChange={(e) => set('maxRetries', Number(e.target.value), false)}
            onBlur={() => save.mutate(s)}
          />
        </Field>
      </CardBody>
    </Card>
  );
}

const SUGGESTIONS = [
  'Aaj kitne jobs chale?',
  'Range errors kitne mile?',
  'कौन सी authorization मंज़ूरी का इंतज़ार कर रही है?',
  'Which jobs failed today?',
  'How much did the AI cost today?',
];

function Ask() {
  const [q, setQ] = useState('');
  const [lang, setLang] = useState<'auto' | 'en' | 'hi'>('auto');
  const [log, setLog] = useState<{ q: string; r: Reply }[]>([]);
  const ask = useMutation({
    mutationFn: (question: string) =>
      api<Reply>('/autopilot/ask', { method: 'POST', body: { question, language: lang } }),
    onSuccess: (r, question) => {
      setLog((l) => [{ q: question, r }, ...l].slice(0, 6));
      setQ('');
    },
    onError: (e) => toast.error(errMsg(e)),
  });
  const send = (text: string) => text.trim().length >= 2 && ask.mutate(text.trim());
  return (
    <Card className="flex flex-col">
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            <MessageCircleQuestion className="size-4 text-accent" aria-hidden /> Ask the Autopilot
          </span>
        }
        description="Hindi, English or Hinglish. Read-only: it answers from this workspace's own numbers."
      />
      <CardBody className="flex flex-1 flex-col gap-3">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            send(q);
          }}
        >
          <label htmlFor="ap-q" className="sr-only">
            Your question
          </label>
          <Input
            id="ap-q"
            value={q}
            maxLength={500}
            placeholder="Kya chal raha hai aaj?"
            onChange={(e) => setQ(e.target.value)}
          />
          <label htmlFor="ap-ql" className="sr-only">
            Answer language
          </label>
          <Select
            id="ap-ql"
            className="w-28"
            value={lang}
            onChange={(e) => setLang(e.target.value as 'auto' | 'en' | 'hi')}
          >
            <option value="auto">Auto</option>
            <option value="en">English</option>
            <option value="hi">हिन्दी</option>
          </Select>
          <Button type="submit" variant="primary" disabled={ask.isPending} aria-label="Ask">
            <Send />
          </Button>
        </form>
        <div className="flex flex-wrap gap-1.5">
          {SUGGESTIONS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => send(s)}
              className="fun-wiggle rounded-full border border-border bg-surface-2 px-3 py-1 text-xs hover:border-accent/60 hover:bg-surface-3"
            >
              {s}
            </button>
          ))}
        </div>
        <ul className="space-y-3" aria-live="polite">
          {log.map((x, i) => (
            <li key={i} className="fun-pop space-y-1.5">
              <p className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-sm bg-gradient-to-r from-violet-500 to-fuchsia-500 px-3 py-2 text-sm text-white">
                {x.q}
              </p>
              <div className="flex max-w-[92%] gap-2">
                <Tile icon={Bot} tint="mint" className="size-8 rounded-xl" />
                <div className="rounded-2xl rounded-tl-sm border border-border bg-surface-2 px-3 py-2 text-sm">
                  <p className="whitespace-pre-line">{x.r.answer}</p>
                  <p className="mt-1 text-[11px] text-muted">
                    {x.r.source === 'model' ? `Written by ${x.r.modelVersion}` : 'From the rules (no AI)'} ·{' '}
                    {x.r.language === 'hi' ? 'हिन्दी' : x.r.language === 'hinglish' ? 'Hinglish' : 'English'}
                  </p>
                </div>
              </div>
            </li>
          ))}
        </ul>
      </CardBody>
    </Card>
  );
}

function Findings() {
  const f = useQuery({
    queryKey: ['autopilot', 'findings'],
    queryFn: () => api<{ items: Finding[] }>('/autopilot/findings'),
  });
  const items = f.data?.items ?? [];
  const table = (rows: Finding[]) => (
    <Table
      head={['When', 'Project', 'Type', 'Question', 'What was wrong', 'Severity']}
      empty={
        !rows.length && (
          <p className="p-5 text-sm text-muted">Nothing found. The Autopilot audits every finished session.</p>
        )
      }
    >
      {rows.slice(0, 50).map((x) => (
        <tr key={x.id}>
          <Td className="text-xs whitespace-nowrap">{when(x.at)}</Td>
          <Td className="font-mono text-xs">{x.projectCode}</Td>
          <Td>
            <Badge tone={x.category === 'range' ? 'accent' : x.category === 'logic' ? 'warning' : 'danger'}>
              {AUDIT_CATEGORY_LABELS[x.category]}
            </Badge>
          </Td>
          <Td className="font-mono text-xs">{x.questionId || '—'}</Td>
          <Td className="text-xs">
            <p className="font-medium">{AUDIT_KIND_LABELS[x.kind] ?? x.kind}</p>
            <p className="text-muted">{x.detail}</p>
          </Td>
          <Td>
            <Badge tone={x.severity === 'high' ? 'danger' : x.severity === 'medium' ? 'warning' : 'neutral'}>
              {x.severity}
            </Badge>
          </Td>
        </tr>
      ))}
    </Table>
  );
  const of = (c: AuditCategory) => items.filter((x) => x.category === c);
  return (
    <Card>
      <CardHeader
        title="Response audit"
        description="Survey defects the Autopilot found in synthetic sessions, for a person to review"
      />
      {f.isLoading ? (
        <Loading />
      ) : (
        <FunTabs
          label="Audit findings"
          tabs={[
            {
              value: 'all',
              label: 'All',
              icon: ListChecks,
              tint: TINT.violet,
              count: items.length,
              content: table(items),
            },
            {
              value: 'range',
              label: 'Range',
              icon: Ruler,
              tint: TINT.sky,
              count: of('range').length,
              content: table(of('range')),
            },
            {
              value: 'logic',
              label: 'Logic',
              icon: Brain,
              tint: TINT.sun,
              count: of('logic').length,
              content: table(of('logic')),
            },
            {
              value: 'routing',
              label: 'Routing',
              icon: GitBranch,
              tint: TINT.pink,
              count: of('routing').length,
              content: table(of('routing')),
            },
          ]}
        />
      )}
    </Card>
  );
}

export default function AutopilotPage() {
  const can = useCan('qa_projects.read');
  const canRun = useCan('executions.run');
  const qc = useQueryClient();
  const o = useQuery({
    queryKey: ['autopilot'],
    queryFn: () => api<Overview>('/autopilot'),
    enabled: can,
    refetchInterval: 15_000,
  });
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      api('/autopilot/settings', { method: 'PUT', body: { ...o.data!.settings, enabled } }),
    onSuccess: (_, enabled) => {
      toast.success(enabled ? 'Autopilot is on. It takes over from the next pass.' : 'Autopilot is off');
      void qc.invalidateQueries({ queryKey: ['autopilot'] });
    },
    onError: (e) => toast.error(errMsg(e)),
  });
  const run = useMutation({
    mutationFn: () =>
      api<{ scenarios: number; jobs: number; retries: number; audited: number; findings: number; alerts: number }>(
        '/autopilot/run',
        { method: 'POST' },
      ),
    onSuccess: (r) => {
      toast.success(
        `Done: ${r.scenarios} scenarios, ${r.jobs} jobs, ${r.retries} retries, ${r.audited} sessions audited, ${r.findings} findings`,
      );
      void qc.invalidateQueries({ queryKey: ['autopilot'] });
    },
    onError: (e) => toast.error(errMsg(e)),
  });
  if (!can) return <NoPermission permission="qa_projects.read" />;
  if (o.isLoading || !o.data) return <Loading />;
  const { settings: s, facts: f, actions, limits } = o.data;
  const findings = f.findings7d.range + f.findings7d.logic + f.findings7d.routing;
  return (
    <>
      <section className="fun-pop relative mb-6 overflow-hidden rounded-3xl border border-border bg-surface px-6 py-6 md:px-8">
        <div
          aria-hidden
          className="fun-shine absolute inset-0 bg-[linear-gradient(110deg,rgb(52_211_153/0.2),rgb(56_189_248/0.2),rgb(167_139_250/0.22),rgb(244_114_182/0.18))]"
        />
        <div className="relative grid items-center gap-4 md:grid-cols-[1.4fr_1fr]">
          <div>
            <Badge tone="accent" className="gap-1.5">
              <Bot className="size-3" aria-hidden /> SampIntel Autopilot
            </Badge>
            <h1 className="mt-3 text-3xl font-extrabold tracking-tight md:text-4xl">
              Your QA runs{' '}
              <span className="bg-gradient-to-r from-emerald-700 via-sky-700 to-violet-700 bg-clip-text text-transparent">
                by itself
              </span>
            </h1>
            <p className="mt-2 max-w-xl text-sm text-muted">
              It writes scenarios, queues and retries jobs, audits every response for logic, range and routing errors,
              sends a daily summary and alerts, and answers your questions in Hindi or English.
            </p>
            <div className="mt-4 flex flex-wrap items-center gap-3">
              {canRun ? (
                <FunSwitch
                  checked={s.enabled}
                  onCheckedChange={(v) => toggle.mutate(v)}
                  label={s.enabled ? 'Autopilot is ON' : 'Autopilot is OFF'}
                />
              ) : (
                <Badge tone={s.enabled ? 'success' : 'neutral'}>{s.enabled ? 'On' : 'Off'}</Badge>
              )}
              {canRun && (
                <Button variant="primary" disabled={!s.enabled || run.isPending} onClick={() => run.mutate()}>
                  <Play /> {run.isPending ? 'Working…' : 'Run now'}
                </Button>
              )}
              {f.killSwitch && <Badge tone="danger">Emergency stop is on</Badge>}
            </div>
          </div>
          <Robot on={s.enabled} />
        </div>
      </section>

      <SyntheticBanner>The Autopilot never creates real completes.</SyntheticBanner>

      <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Jobs running" value={f.jobs.running + f.jobs.queued} icon={AlarmClock} tint="sky" delay={0} />
        <Stat label="Sessions, 24 h" value={f.sessions24h.total} icon={CheckCircle2} tint="mint" delay={60} />
        <Stat label="Findings, 7 days" value={findings} icon={FileSearch} tint="sun" delay={120} />
        <Stat label="Need a person" value={f.authorizations.pending} icon={Hand} tint="pink" delay={180} />
      </div>

      <div className="mb-6 grid gap-6 xl:grid-cols-[1.3fr_1fr]">
        <Settings data={o.data} canRun={canRun} />
        <Ask />
      </div>

      <div className="mb-6 grid gap-6 xl:grid-cols-[1.3fr_1fr]">
        <Findings />
        <div className="space-y-6">
          <Card>
            <CardHeader title="What it did" description="Newest first. Every step is logged." />
            <ul
              className="max-h-[28rem] divide-y divide-border overflow-y-auto"
              tabIndex={0}
              aria-label="Autopilot activity"
            >
              {!actions.length && (
                <li className="p-5 text-sm text-muted">Nothing yet. Turn the Autopilot on and press Run now.</li>
              )}
              {actions.map((a) => {
                const [Icon, tint] = ACTION_ICON[a.kind] ?? [Bot, 'violet'];
                return (
                  <li key={a.id} className="flex items-start gap-3 px-5 py-3">
                    <Tile icon={Icon} tint={tint} className="size-8 rounded-xl" />
                    <div className="min-w-0">
                      <p className="text-sm">{a.title}</p>
                      <p className="text-[11px] text-muted">{when(a.at)}</p>
                    </div>
                  </li>
                );
              })}
            </ul>
          </Card>
          <Card>
            <CardHeader title="What it never does" description="Fixed rules, not settings" />
            <ul className="space-y-2 p-5 text-sm">
              {limits.map((l) => (
                <li key={l} className="flex items-start gap-2">
                  <Lock className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
                  {l}
                </li>
              ))}
              <li className="flex items-start gap-2">
                <Languages className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
                Answers come only from this workspace's own numbers. If an AI reply has a number that is not in them,
                the plain-rules answer is shown instead.
              </li>
            </ul>
          </Card>
        </div>
      </div>
    </>
  );
}
