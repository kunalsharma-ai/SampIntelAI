import { describe, expect, it } from 'vitest';
import { auditSession, routingDivergence, type AuditRecord } from './audit.js';

const rec = (o: Partial<AuditRecord>): AuditRecord => ({
  seq: 1,
  stage: 'client',
  questionId: 'Q1',
  inputKind: 'radio',
  answer: 'a',
  validation: 'accepted',
  minValue: null,
  maxValue: null,
  ...o,
});

describe('autopilot response audit', () => {
  it('finds range errors in both directions', () => {
    const f = auditSession({
      objective: 'any',
      outcome: 'complete',
      quality: [],
      records: [
        rec({ questionId: 'C8', inputKind: 'number', answer: 11, minValue: 0, maxValue: 10 }),
        rec({
          seq: 2,
          questionId: 'G2',
          inputKind: 'number',
          answer: 30,
          minValue: 1,
          maxValue: 120,
          validation: 'rejected:Enter a number',
        }),
        rec({
          seq: 3,
          questionId: 'G2',
          inputKind: 'number',
          answer: 121,
          minValue: 1,
          maxValue: 120,
          validation: 'rejected:Enter a number',
        }),
      ],
    });
    expect(f.map((x) => [x.category, x.kind, x.questionId])).toEqual([
      ['range', 'range_accepted', 'C8'],
      ['range', 'range_edge_rejected', 'G2'],
    ]);
  });

  it('finds logic errors and maps the runner findings without duplicates', () => {
    const f = auditSession({
      objective: 'any',
      outcome: 'complete',
      records: [rec({ questionId: 'C2', inputKind: 'checkbox', answer: ['none', 'produce'] })],
      quality: [
        { kind: 'inconsistent_age', questionId: 'G3', detail: 'Age 30, band 55+' },
        { kind: 'validation_missing', questionId: 'C8', detail: 'Accepted 11' },
        { kind: 'repetition', questionId: 'C6' },
      ],
    });
    expect(f.map((x) => x.kind).sort()).toEqual(['exclusive_option_combined', 'inconsistent_age', 'range_accepted']);
  });

  it('finds routing errors against the scenario objective', () => {
    const records = [rec({ questionId: 'G1' }), rec({ seq: 2, questionId: 'G2' })];
    expect(auditSession({ objective: 'complete_path', outcome: 'terminate', records, quality: [] })[0]).toMatchObject({
      category: 'routing',
      kind: 'unexpected_terminate',
      questionId: 'G2',
    });
    expect(auditSession({ objective: 'terminate_path', outcome: 'complete', records, quality: [] })[0]?.kind).toBe(
      'unexpected_complete',
    );
    expect(auditSession({ objective: 'complete_path', outcome: 'complete', records, quality: [] })).toEqual([]);
    expect(auditSession({ objective: 'complete_path', outcome: 'quota_full', records, quality: [] })).toEqual([]);
  });

  it('flags routing that differs for identical answers', () => {
    const path = (next: string) => [rec({ questionId: 'A', answer: 'x' }), rec({ seq: 2, questionId: next })];
    const r = routingDivergence([
      { sessionId: 's1', records: path('B') },
      { sessionId: 's2', records: path('B') },
      { sessionId: 's3', records: path('C') },
    ]);
    expect(r).toEqual([
      {
        sessionId: 's3',
        finding: expect.objectContaining({ kind: 'routing_diverged', questionId: 'A', category: 'routing' }),
      },
    ]);
    const other = [rec({ questionId: 'A', answer: 'y' }), rec({ seq: 2, questionId: 'C' })];
    expect(
      routingDivergence([
        { sessionId: 's1', records: path('B') },
        { sessionId: 's2', records: other },
      ]),
    ).toEqual([]);
  });
});
