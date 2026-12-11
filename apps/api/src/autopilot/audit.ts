import type { AuditCategory } from '@si/contracts';

/**
 * The Autopilot's response audit. It reads what a synthetic session recorded and reports survey defects in three
 * groups: range (a page accepted or refused numbers against its own declared range), logic (answers that contradict
 * each other or the question's rules) and routing (the survey went somewhere the scenario or another session says
 * it should not). Findings are for a person to review; nothing is rejected automatically.
 */

export interface AuditRecord {
  seq: number;
  stage: string;
  questionId: string;
  inputKind: string;
  answer: unknown;
  validation: string;
  minValue: number | null;
  maxValue: number | null;
}

export interface AuditFinding {
  category: AuditCategory;
  kind: string;
  severity: 'low' | 'medium' | 'high';
  questionId: string;
  detail: string;
}

export interface AuditInput {
  objective: string;
  outcome: string;
  records: AuditRecord[];
  /** The runner's own quality findings for the session (kind and question). */
  quality: { kind: string; questionId?: string; detail?: string }[];
}

const outside = (v: number, r: AuditRecord) =>
  (r.minValue !== null && v < r.minValue) || (r.maxValue !== null && v > r.maxValue);

export function auditSession(i: AuditInput): AuditFinding[] {
  const out: AuditFinding[] = [];
  const add = (f: AuditFinding) => {
    if (!out.some((x) => x.kind === f.kind && x.questionId === f.questionId)) out.push(f);
  };

  for (const r of i.records) {
    const accepted = r.validation === 'accepted';
    if (typeof r.answer === 'number' && (r.minValue !== null || r.maxValue !== null)) {
      if (accepted && outside(r.answer, r))
        add({
          category: 'range',
          kind: 'range_accepted',
          severity: 'high',
          questionId: r.questionId,
          detail: `Accepted ${r.answer}; the page says ${r.minValue ?? '−∞'} to ${r.maxValue ?? '∞'}`,
        });
      if (r.validation.startsWith('rejected') && Number.isInteger(r.answer) && !outside(r.answer, r))
        add({
          category: 'range',
          kind: 'range_edge_rejected',
          severity: 'medium',
          questionId: r.questionId,
          detail: `Refused ${r.answer}, which is inside ${r.minValue} to ${r.maxValue}`,
        });
    }
    if (
      accepted &&
      r.inputKind === 'checkbox' &&
      Array.isArray(r.answer) &&
      r.answer.includes('none') &&
      r.answer.length > 1
    )
      add({
        category: 'logic',
        kind: 'exclusive_option_combined',
        severity: 'high',
        questionId: r.questionId,
        detail: `Accepted "none" with ${r.answer.length - 1} other option(s)`,
      });
  }

  for (const q of i.quality) {
    const qid = q.questionId ?? '';
    if (q.kind === 'validation_missing')
      add({ category: 'range', kind: 'range_accepted', severity: 'high', questionId: qid, detail: q.detail ?? '' });
    if (q.kind === 'inconsistent_age')
      add({ category: 'logic', kind: 'inconsistent_age', severity: 'high', questionId: qid, detail: q.detail ?? '' });
    if (q.kind === 'ranking_invalid')
      add({ category: 'logic', kind: 'ranking_invalid', severity: 'medium', questionId: qid, detail: q.detail ?? '' });
    if (q.kind === 'straightlining')
      add({ category: 'logic', kind: 'straightlining', severity: 'low', questionId: qid, detail: q.detail ?? '' });
  }

  const last = [...i.records].reverse().find((r) => r.validation === 'accepted')?.questionId ?? '';
  // A full quota is the survey working as designed, so only a terminate counts against a complete path.
  if (i.objective === 'complete_path' && i.outcome === 'terminate')
    add({
      category: 'routing',
      kind: 'unexpected_terminate',
      severity: 'high',
      questionId: last,
      detail: `Expected a complete, ended in terminate after ${last || 'the first page'}`,
    });
  if (i.objective === 'terminate_path' && i.outcome === 'complete')
    add({
      category: 'routing',
      kind: 'unexpected_complete',
      severity: 'high',
      questionId: last,
      detail: 'Expected a terminate, but the survey completed',
    });
  return out;
}

/**
 * Routing should be a function of the answers. When two sessions gave the same answers to the same questions in the
 * same order but were then shown different next pages, the survey's routing is not deterministic. Returns one
 * finding per session that diverged from an earlier one.
 */
export function routingDivergence(
  sessions: { sessionId: string; records: AuditRecord[] }[],
): { sessionId: string; finding: AuditFinding }[] {
  const next = new Map<string, { sessionId: string; questionId: string }>();
  const out: { sessionId: string; finding: AuditFinding }[] = [];
  for (const s of sessions) {
    const accepted = s.records.filter((r) => r.validation === 'accepted').sort((a, b) => a.seq - b.seq);
    let key = '';
    for (let k = 0; k < accepted.length; k++) {
      const r = accepted[k]!;
      key += `|${r.stage}:${r.questionId}=${JSON.stringify(r.answer)}`;
      const after = accepted[k + 1];
      if (!after || after.stage !== r.stage) continue;
      const seen = next.get(key);
      if (!seen) next.set(key, { sessionId: s.sessionId, questionId: after.questionId });
      else if (seen.questionId !== after.questionId && seen.sessionId !== s.sessionId) {
        out.push({
          sessionId: s.sessionId,
          finding: {
            category: 'routing',
            kind: 'routing_diverged',
            severity: 'medium',
            questionId: r.questionId,
            detail: `After the same answers, went to ${after.questionId}; an earlier session went to ${seen.questionId}`,
          },
        });
        break;
      }
    }
  }
  return out;
}
