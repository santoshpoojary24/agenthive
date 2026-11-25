import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { activeRole, answersToSend, backoffMs, buildBlocks, buildWebsitePreviewHtml, createWorkflowStep, downloadName, filesTouched, insertWorkflowStep, isLive, liveActivity, mergeEvents, moveWorkflowStep, normalizeCode, removeWorkflowStep, sizeLabel, statusLabel, toggleWorkflowStep, type EngEvent } from '../../web/src/lib/engineer.ts';

const ev = (id: number, kind: string, agent = 'Developer', turn = 1, text = '', data: any = null): EngEvent => ({ id, turn, agent, kind, text, data, createdAt: '2026-01-01T00:00:00Z' });

describe('the AI Engineer chat model (web)', () => {
  it('merges events by id, in order, without showing one twice', () => {
    const a = [ev(1, 'user', 'You'), ev(2, 'thinking')];
    assert.equal(mergeEvents(a, []), a, 'nothing new returns the same list');
    assert.equal(mergeEvents(a, [ev(2, 'thinking')]), a, 'a repeat is ignored');
    const b = mergeEvents(a, [ev(4, 'file'), ev(3, 'status')]);
    assert.deepEqual(b.map((e) => e.id), [1, 2, 3, 4]);
  });

  it('shows the live "now doing" line only while running and only when it is the latest event', () => {
    const evs = [ev(1, 'user', 'You'), ev(2, 'status', 'Developer', 1, 'Writing src/a.ts (1 of 2)…')];
    assert.equal(liveActivity(evs, 'running'), 'Writing src/a.ts (1 of 2)…');
    assert.equal(liveActivity(evs, 'awaiting_answer'), null);
    assert.equal(liveActivity(evs, 'done'), null);
    assert.equal(liveActivity([...evs, ev(3, 'file')], 'running'), null, 'a later real event replaces it');
    assert.equal(liveActivity([], 'running'), null);
  });

  it('groups consecutive events of one role and leaves out the "now doing" lines', () => {
    const blocks = buildBlocks([
      ev(1, 'user', 'You', 1, 'Build a slugify helper'),
      ev(2, 'status', 'Analyst'),
      ev(3, 'thinking', 'Analyst', 1, 'Clear enough.'),
      ev(4, 'message', 'Analyst', 1, 'A helper.'),
      ev(5, 'plan', 'Architect', 1, 'Small'),
      ev(6, 'thinking', 'Developer'),
      ev(7, 'file', 'Developer'),
      ev(8, 'file', 'Developer'),
      ev(9, 'review', 'Reviewer'),
      ev(10, 'done', 'Reviewer'),
    ]);
    assert.deepEqual(blocks.map((b) => [b.who, b.agent, b.events.length]), [['you', 'You', 1], ['team', 'Analyst', 2], ['team', 'Architect', 1], ['team', 'Developer', 3], ['team', 'Reviewer', 2]]);
  });

  it('does not join a role across turns, and shows errors as system blocks', () => {
    const blocks = buildBlocks([ev(1, 'file', 'Developer', 1), ev(2, 'user', 'You', 2, 'now add tests'), ev(3, 'file', 'Developer', 2), ev(4, 'error', 'Developer', 2, 'The model is busy')]);
    assert.deepEqual(blocks.map((b) => b.who), ['team', 'you', 'team', 'system']);
  });

  it('lists the files written, in order, counting how often each changed', () => {
    const files = filesTouched([ev(1, 'file', 'Developer', 1, '', { path: 'src/a.ts' }), ev(2, 'file', 'Developer', 1, '', { path: 'src/b.ts' }), ev(3, 'file', 'Developer', 1, '', { path: 'src/a.ts' }), ev(4, 'file', 'Developer', 1, '', {}), ev(5, 'thinking')]);
    assert.deepEqual(files, [{ path: 'src/a.ts', times: 2 }, { path: 'src/b.ts', times: 1 }]);
  });

  it('says in plain words where the chat is', () => {
    assert.equal(statusLabel({ status: 'running', stage: 'manager' }), 'Manager replying');
    assert.equal(statusLabel({ status: 'awaiting_answer', stage: 'clarify' }), 'Needs your answers');
    assert.equal(statusLabel({ status: 'running', stage: 'code' }), 'Writing code');
    assert.equal(statusLabel({ status: 'failed', stage: 'code' }), 'Stopped');
    assert.equal(statusLabel({ status: 'done', stage: 'done' }), 'Finished');
    assert.equal(isLive('running'), true);
    assert.equal(isLive('awaiting_answer'), true);
    assert.equal(isLive('done'), false);
    assert.equal(isLive(undefined), false);
    assert.equal(activeRole('manager', 'running'), 'Manager');
    assert.equal(activeRole('plan', 'running'), 'Architect');
    assert.equal(activeRole('plan', 'done'), null);
    assert.equal(activeRole('code', 'running', 'Tester'), 'Tester');
    assert.equal(activeRole('fix', 'running'), 'Developer');
  });

  it('makes safe download names and readable sizes', () => {
    assert.equal(downloadName('src/deep/slug.ts'), 'slug.ts');
    assert.equal(downloadName('../../.bashrc'), '_bashrc');
    assert.equal(downloadName('a/b/we ird<>name?.ts'), 'we ird_name_.ts');
    assert.equal(downloadName(''), 'file.txt');
    assert.equal(downloadName('x'.repeat(300)).length, 80);
    assert.equal(sizeLabel(512), '512 B');
    assert.equal(sizeLabel(1536), '1.5 KB');
    assert.equal(sizeLabel(150_000), '146 KB');
    assert.equal(sizeLabel(3 * 1024 * 1024), '3.0 MB');
  });

  it('sends only the questions that were answered', () => {
    const qs = [{ id: 'q1', question: 'a?' }, { id: 'q2', question: 'b?' }, { id: 'q3', question: 'c?' }];
    assert.deepEqual(answersToSend(qs, { q1: '  Postgres ', q2: '   ', zzz: 'ignored' }), [{ id: 'q1', answer: 'Postgres' }]);
    assert.deepEqual(answersToSend(qs, {}), []);
    assert.equal(answersToSend(qs, { q1: 'x'.repeat(5000) })[0]!.answer.length, 1000);
  });

  it('never floods the server when asking for news', () => {
    assert.equal(backoffMs(0, true), 0);
    assert.equal(backoffMs(0, false), 400);
    assert.equal(backoffMs(1, false), 1500);
    assert.equal(backoffMs(2, true), 3000);
    assert.equal(backoffMs(20, false), 15_000);
  });

  it('reads the pairing code from a link', () => {
    assert.equal(normalizeCode('bcdf-2345'), 'BCDF-2345');
    assert.equal(normalizeCode(' BCDF 2345 '), 'BCDF-2345');
    assert.equal(normalizeCode('BCDF23'), null);
    assert.equal(normalizeCode('BCDF-23456'), null);
    assert.equal(normalizeCode(null), null);
    assert.equal(normalizeCode('<script>'), null);
  });

  it('bundles static website HTML, CSS, and JS files into a single preview document', () => {
    assert.equal(buildWebsitePreviewHtml([{ path: 'src/index.ts', content: 'export const x = 1;' }]), null);
    const out = buildWebsitePreviewHtml([
      {
        path: 'index.html',
        content: '<!DOCTYPE html><html><head><link rel="stylesheet" href="./styles.css"></head><body><h1>Site</h1><script src="app.js"></script></body></html>',
      },
      { path: 'styles.css', content: 'body { color: navy; }' },
      { path: 'app.js', content: 'console.log("</script>");' },
    ]);
    assert.ok(out);
    assert.equal(out.entryPath, 'index.html');
    assert.match(out.html, /<style data-file="styles\.css">\s*body \{ color: navy; \}/);
    assert.match(out.html, /<script data-file="app\.js">\s*console\.log\("<\\\/script>"\);/);
  });

  it('adds, edits, reorders, toggles, and deletes AI Engineers in a workflow while keeping at least one active', () => {
    const dev = createWorkflowStep('Developer', { id: 'dev_1', name: 'Frontend Dev' });
    const rev = createWorkflowStep('Reviewer', { id: 'rev_1', name: 'Reviewer' });
    const added = insertWorkflowStep([dev], rev);
    assert.deepEqual(added.map((s) => s.id), ['dev_1', 'rev_1']);

    const moved = moveWorkflowStep(added, 1, -1);
    assert.deepEqual(moved.map((s) => s.id), ['rev_1', 'dev_1']);

    // Cannot disable both active steps or remove the last active step
    const onePaused = toggleWorkflowStep(moved, 'rev_1');
    assert.equal(onePaused.find((s) => s.id === 'rev_1')!.enabled, false);
    assert.equal(toggleWorkflowStep(onePaused, 'dev_1'), onePaused, 'refuses to disable the last active engineer');
    assert.equal(removeWorkflowStep(onePaused, 'dev_1'), onePaused, 'refuses to delete the last active engineer');

    const revDeleted = removeWorkflowStep(onePaused, 'rev_1');
    assert.deepEqual(revDeleted.map((s) => s.id), ['dev_1']);
  });
});
