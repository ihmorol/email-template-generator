import assert from 'node:assert/strict';
import test from 'node:test';
import { autoTitle, TEMPLATES } from '../public/titles.mjs';

test('each email kind gets a title from the brand, the kind, the batch and the time', () => {
  assert.equal(autoTitle({ kind: 'live', batches: ['Batch 82'], start: '2026-12-01T21:00' }), 'Rimons IELTS Live Class · Batch 82 · 9 PM, 1 Dec');
  assert.equal(autoTitle({ kind: 'live', batches: ['Batch 82'], start: '2026-12-01T19:45' }), 'Rimons IELTS Live Class · Batch 82 · 7:45 PM, 1 Dec');
  assert.equal(autoTitle({ kind: 'test', batches: ['Batch 82'], start: '2026-12-06T10:00' }), 'Rimons IELTS Mock Test · Batch 82 · 10 AM, 6 Dec');
  assert.equal(autoTitle({ kind: 'recorded', batches: ['Batch 82'], day: '2026-11-29' }), 'Rimons IELTS Class Recording · Batch 82 · 29 Nov');
  assert.equal(autoTitle({ kind: 'resources', batches: ['Batch 82'], day: '2026-11-30' }), 'Rimons IELTS Class Resources · Batch 82 · 30 Nov');
  assert.equal(autoTitle({ kind: 'message', batches: ['Batch 82'], day: '2026-11-30' }), 'Rimons IELTS Notice · Batch 82 · 30 Nov');
  assert.equal(autoTitle({ kind: 'message', batches: ['Batch 82'], day: '2026-11-30', topic: 'Class Time Changed' }), 'Rimons IELTS Class Time Changed · Batch 82 · 30 Nov');
  assert.equal(autoTitle({ kind: 'live', batches: ['Batch 82'] }), 'Rimons IELTS Live Class · Batch 82'); // pasted invitation: no time known
  assert.equal(autoTitle({ kind: 'live', batches: [] }), 'Rimons IELTS Live Class');
  assert.equal(autoTitle({ kind: 'live', start: '2026-12-01T00:30' }), 'Rimons IELTS Live Class · 12:30 AM, 1 Dec');
});

test('several batches stay short in the title', () => {
  assert.equal(autoTitle({ kind: 'live', batches: ['Batch 82', 'Batch 83'], start: '2026-12-01T21:00' }), 'Rimons IELTS Live Class · Batch 82 & Batch 83 · 9 PM, 1 Dec');
  assert.equal(autoTitle({ kind: 'live', batches: ['A', 'B', 'C'], start: '2026-12-01T12:00' }), 'Rimons IELTS Live Class · A + 2 more · 12 PM, 1 Dec');
});

test('message templates each have a title and a body, and mark what the teacher must fill in', () => {
  assert.ok(TEMPLATES.length >= 6);
  for (const t of TEMPLATES) {
    assert.match(t.id, /^[a-z-]+$/);
    assert.ok(t.label && t.topic && t.text.length > 40, t.id);
    assert.doesNotMatch(t.text, /!/, t.id + ': calm wording, no exclamation marks');
  }
  assert.ok(TEMPLATES.some(t => /\[[^\]]+\]/.test(t.text)), 'some templates ask for details in [brackets]');
  assert.deepEqual(new Set(TEMPLATES.map(t => t.id)).size, TEMPLATES.length);
});
