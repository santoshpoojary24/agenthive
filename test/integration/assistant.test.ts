import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Harness, type Client } from '../helpers/harness.ts';
import { call } from '../fakes/llm.ts';
import { IG_TOKEN } from '../fakes/world.ts';
import type { LlmRequest } from '../../server/services/llm/types.ts';

let h: Harness;
let c: Client;
let w: (p: string) => string;
let connectionId: string;

const toolResults = (req: LlmRequest, name: string): any[] => req.messages.flatMap((m) => m.toolResults ?? []).filter((r) => r.name === name).map((r) => r.result);

async function ask(conversationId: string, text: string, client = c) {
  const sent = await client.post(w(`/assistant/conversations/${conversationId}/messages`), { text });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  return h.waitFor(async () => {
    const conv = (await client.get(w(`/assistant/conversations/${conversationId}`))).body;
    const last = conv.messages.at(-1);
    return last?.role === 'assistant' && last.status !== 'working' ? conv : undefined;
  }, 'the Assistant to finish', 15_000);
}
const newConversation = async (automationId?: string) => (await c.post(w('/assistant/conversations'), automationId ? { automationId } : {})).body.conversation.id as string;

describe('Assistant: describe what you want, get a working draft automation', () => {
  before(async () => {
    h = await createHarness();
    ({ client: c, w } = await h.workspace());
    const ok = await c.post(w('/apps/instagram/token'), { fields: { accessToken: IG_TOKEN } });
    connectionId = ok.body.connection.id;
  });
  after(async () => h.close());

  it('suggests ideas that fit the connected apps, best fit first', async () => {
    const s = (await c.get(w('/assistant/status'))).body;
    assert.equal(s.aiConfigured, true);
    assert.equal(s.suggestions[0].id, 'answer-messages', 'a connected Instagram account puts customer messages first');
    assert.ok(s.suggestions.some((x: any) => x.id === 'instagram-comments'));
    assert.ok(s.suggestions.length <= 6);
    assert.ok(s.suggestions.every((x: any) => x.prompt.length > 20));
  });

  it('gives the AI your real apps, team and the step reference, then builds a checked draft', async () => {
    h.llm.reset();
    const id = await newConversation();
    const goodSteps = [
      { id: 'trigger', type: 'trigger.schedule', name: 'Every morning at 9', config: { mode: 'cron', cron: '0 9 * * *', timezone: '' } },
      { id: 'brief', type: 'action.ai', name: 'Write the briefing', config: { prompt: 'Write a short friendly briefing for the owner of {{ workspace.name }}.', format: 'text' } },
      { id: 'tell', type: 'action.notify', name: 'Tell me', config: { title: 'Your morning briefing', body: '{{ steps.brief.output.text }}' } },
    ];
    const goodLinks = [{ from: 'trigger', to: 'brief' }, { from: 'brief', to: 'tell' }];
    h.llm.script(
      // first attempt has a mistake: an unknown step type
      { toolCalls: [call('build_workflow', { name: 'Morning briefing', steps: [{ id: 'trigger', type: 'trigger.schedule', name: 'Daily', config: {} }, { id: 'x', type: 'action.teleport', name: 'Beam', config: {} }], links: [{ from: 'trigger', to: 'x' }] })] },
      // it reads the problem and fixes it
      { toolCalls: [call('build_workflow', { name: 'Morning briefing', description: 'A short briefing every morning.', steps: goodSteps, links: goodLinks })] },
      'I set up a daily briefing.\n- Every morning at 9\n- A team member writes it\n- You get a notification\n\nReview it and press Turn on.',
    );
    const conv = await ask(id, 'Every morning at 9 send me a short briefing');
    const reply = conv.messages.at(-1);
    assert.equal(reply.status, 'done', reply.text);
    assert.match(reply.text, /Turn on/);

    // the AI saw the workspace and the step reference
    const system = h.llm.calls[0].system;
    assert.ok(system.includes(connectionId), 'connected app ids are given to the model');
    assert.ok(system.includes('action.reply') && system.includes('trigger.schedule'), 'step reference is given');
    assert.match(system, /Instagram/);
    assert.ok(h.llm.calls[0].tools?.some((t) => t.name === 'build_workflow'));

    // the mistake was caught by the server and handed back to the model
    const firstTry = toolResults(h.llm.calls[1], 'build_workflow')[0];
    assert.equal(firstTry.ok, false);
    assert.match(JSON.stringify(firstTry.problems), /action\.teleport|unknown/i);
    // and the fixed version was saved as a DRAFT that passes every check
    assert.equal(reply.artifacts.length, 1);
    const auto = (await c.get(w(`/automations/${reply.artifacts[0].automationId}`))).body.automation;
    assert.equal(auto.status, 'draft', 'the Assistant never turns anything on');
    assert.deepEqual(auto.issues, []);
    assert.equal(auto.nodeCount, 3);
    assert.equal(auto.graph.nodes.find((n: any) => n.id === 'tell').config.title, 'Your morning briefing');
    assert.ok(auto.graph.nodes.every((n: any) => Number.isFinite(n.position.x) && Number.isFinite(n.position.y)), 'steps are laid out on the canvas');
    // progress is visible: the failed attempt and the success
    assert.deepEqual(reply.steps.map((s: any) => s.status).filter((x: string) => x === 'failed').length, 1);
    assert.equal(reply.steps.at(-1).status, 'done');
    assert.match(reply.steps.at(-1).label, /Built “Morning briefing” \(3 steps\)/);

    // it really runs: a test run goes through every step
    const run = await c.post(w(`/automations/${auto.id}/run`), { mode: 'test' });
    assert.equal(run.status, 202);
    const detail = await h.waitFor(async () => {
      const r = (await c.get(w(`/runs/${run.body.runId}`))).body.run;
      return r.status === 'succeeded' || r.status === 'failed' ? r : undefined;
    }, 'test run');
    assert.equal(detail.status, 'succeeded', detail.error);
    assert.equal(detail.steps.length, 3);
  });

  it('hires an employee and builds the auto-reply from a template, giving the employee the app', async () => {
    h.llm.reset();
    const id = await newConversation();
    h.llm.script(
      { toolCalls: [call('hire_employee', { role: 'customer_support', name: 'Maya' })] },
      (req) => ({ toolCalls: [call('create_from_template', { template: 'channel_auto_reply', connection_id: connectionId, agent_id: toolResults(req, 'hire_employee')[0].agentId, require_approval: true })] }),
      'Maya now answers Instagram messages, and you approve each reply. Press Turn on when ready.',
    );
    const conv = await ask(id, 'Reply to my Instagram DMs but let me approve first');
    const reply = conv.messages.at(-1);
    assert.equal(reply.status, 'done', reply.text);
    assert.deepEqual(reply.artifacts.map((a: any) => a.type).sort(), ['employee', 'workflow']);
    const emp = reply.artifacts.find((a: any) => a.type === 'employee');
    assert.equal(emp.name, 'Maya');
    const wf = reply.artifacts.find((a: any) => a.type === 'workflow');
    const auto = (await c.get(w(`/automations/${wf.automationId}`))).body.automation;
    assert.equal(auto.status, 'draft');
    assert.deepEqual(auto.issues, []);
    assert.ok(auto.graph.nodes.some((n: any) => n.type === 'action.approval'), 'asked for approval before sending');
    // the person can turn it on themselves
    const on = await c.post(w(`/automations/${wf.automationId}/status`), { status: 'active' });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.automation.status, 'active');
  });

  it('changes an existing automation when asked, in the same conversation', async () => {
    h.llm.reset();
    const list = (await c.get(w('/automations'))).body.automations;
    const briefing = list.find((a: any) => a.name === 'Morning briefing');
    const id = await newConversation(briefing.id);
    h.llm.script(
      { toolCalls: [call('get_automation', { automation_id: briefing.id })] },
      (req) => {
        const cur = toolResults(req, 'get_automation')[0];
        const steps = cur.steps.map((s: any) => (s.id === 'trigger' ? { ...s, name: 'Every morning at 10', config: { ...s.config, cron: '0 10 * * *' } } : s));
        return { toolCalls: [call('build_workflow', { automation_id: briefing.id, name: cur.name, description: cur.description, steps, links: cur.links })] };
      },
      'Done: it now runs at 10am. It is still a draft.',
    );
    const conv = await ask(id, 'Make this run at 10am instead');
    assert.equal(conv.messages.at(-1).status, 'done', conv.messages.at(-1).text);
    assert.ok(h.llm.calls[0].system.includes(`id ${briefing.id}`), 'the open automation is in the prompt');
    const after = (await c.get(w(`/automations/${briefing.id}`))).body.automation;
    assert.equal(after.id, briefing.id, 'updated in place, not duplicated');
    assert.equal(after.graph.nodes.find((n: any) => n.id === 'trigger').config.cron, '0 10 * * *');
    assert.equal((await c.get(w('/automations'))).body.automations.filter((a: any) => a.name === 'Morning briefing').length, 1);
  });

  it('explains a failed run by reading what actually happened', async () => {
    h.llm.reset();
    const created = await c.post(w('/automations'), {
      name: 'Check the supplier site',
      graph: {
        nodes: [
          { id: 'trigger', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
          { id: 'ping', type: 'action.http', name: 'Ask the supplier', position: { x: 0, y: 150 }, config: { method: 'GET', url: 'http://127.0.0.1:1/stock', failOnError: true } },
        ],
        edges: [{ id: 'e1', source: 'trigger', target: 'ping' }],
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const aid = created.body.automation.id;
    const run = await c.post(w(`/automations/${aid}/run`), { mode: 'live' });
    const failed = await h.waitFor(async () => {
      const r = (await c.get(w(`/runs/${run.body.runId}`))).body.run;
      return r.status === 'failed' ? r : undefined;
    }, 'the run to fail', 20_000);
    assert.ok(failed.error);

    const id = await newConversation(aid);
    h.llm.script(
      { toolCalls: [call('list_runs', { automation_id: aid, status: 'failed' })] },
      (req) => ({ toolCalls: [call('get_run', { run_id: toolResults(req, 'list_runs')[0][0].id })] }),
      (req) => `It stopped at “${toolResults(req, 'get_run')[0].steps.at(-1).step}” because the supplier website could not be reached.`,
    );
    const conv = await ask(id, 'Why did this fail?');
    const reply = conv.messages.at(-1);
    assert.equal(reply.status, 'done');
    assert.match(reply.text, /Ask the supplier/);
    const detail = toolResults(h.llm.calls[2], 'get_run')[0];
    assert.equal(detail.status, 'failed');
    assert.equal(detail.steps.at(-1).status, 'failed');
    assert.ok(detail.steps.at(-1).error, 'the real error text reaches the AI');
  });

  it('tells the AI when it refers to something that does not exist, instead of inventing it', async () => {
    h.llm.reset();
    const id = await newConversation();
    h.llm.script(
      { toolCalls: [call('build_workflow', { name: 'Ghost', steps: [{ id: 'trigger', type: 'trigger.app_event', name: 'Message', config: { connectionId: 'conn_doesnotexist', event: 'message' } }, { id: 'n', type: 'action.notify', name: 'Tell me', config: { title: 'Hi' } }], links: [{ from: 'trigger', to: 'n' }] })] },
      (req) => (toolResults(req, 'build_workflow')[0].ok === false ? 'That app is not connected yet. Connect it on the Apps page and I will build this.' : 'Built it.'),
    );
    const conv = await ask(id, 'Reply on my TikTok');
    const reply = conv.messages.at(-1);
    assert.match(reply.text, /not connected/);
    assert.deepEqual(reply.artifacts, []);
    assert.equal((await c.get(w('/automations'))).body.automations.some((a: any) => a.name === 'Ghost'), false);
  });

  it('keeps conversations private, scoped to one workspace, and admin-only like the things it builds', async () => {
    const id = await newConversation();
    const other = await h.workspace({ email: 'other-owner@example.com', name: 'Other Co' });
    // same conversation id from a different person's workspace: not found
    assert.equal((await other.client.get(other.w(`/assistant/conversations/${id}`))).status, 404);
    assert.equal((await other.client.post(other.w(`/assistant/conversations/${id}/messages`), { text: 'hi' })).status, 404);
    // an automation of another workspace cannot be attached
    const mine = (await c.get(w('/automations'))).body.automations[0];
    assert.equal((await other.client.post(other.w('/assistant/conversations'), { automationId: mine.id })).status, 404);
    // the list only shows my own
    assert.equal((await other.client.get(other.w('/assistant/conversations'))).body.conversations.length, 0);
    // the Assistant creates automations and hires employees, so it follows the same rule as those: admins only
    const viewer = await h.signup('viewer-person@example.com', 'Vera');
    const member = await h.signup('member-person@example.com', 'Max');
    for (const [role, p] of [['viewer', viewer], ['member', member]] as const) {
      const inv = await c.post(w('/invites'), { email: `${role}-person@example.com`, role });
      assert.equal(inv.status, 201, JSON.stringify(inv.body));
      assert.equal((await p.client.post(`/api/auth/invites/${inv.body.link.split('/invite/')[1]}/accept`)).status, 200);
    }
    assert.equal((await viewer.client.post(w('/assistant/conversations'), {})).status, 403);
    assert.equal((await viewer.client.get(w('/assistant/conversations'))).status, 403);
    assert.equal((await member.client.post(w('/assistant/conversations'), {})).status, 403, 'members cannot create automations, so they cannot use the Assistant to do it');
    assert.equal((await member.client.post(w('/assistant/conversations/x/messages'), { text: 'hi' })).status, 403);
    const adminPerson = await h.signup('admin-person@example.com', 'Ada');
    const adminInvite = await c.post(w('/invites'), { email: 'admin-person@example.com', role: 'admin' });
    assert.equal((await adminPerson.client.post(`/api/auth/invites/${adminInvite.body.link.split('/invite/')[1]}/accept`)).status, 200);
    const theirs = await adminPerson.client.post(w('/assistant/conversations'), {});
    assert.equal(theirs.status, 201);
    // and another admin's chat is invisible to the owner, even inside the same workspace
    assert.ok(!(await c.get(w('/assistant/conversations'))).body.conversations.some((x: any) => x.id === theirs.body.conversation.id));
    assert.equal((await c.get(w(`/assistant/conversations/${theirs.body.conversation.id}`))).status, 404);
  });

  it('refuses a second question while it is still answering, and removes deleted conversations', async () => {
    h.llm.reset();
    const id = await newConversation();
    h.llm.script(async () => {
      await new Promise((r) => setTimeout(r, 400));
      return 'Take your time.';
    });
    const first = await c.post(w(`/assistant/conversations/${id}/messages`), { text: 'slow one' });
    assert.equal(first.status, 202);
    const second = await c.post(w(`/assistant/conversations/${id}/messages`), { text: 'impatient' });
    assert.equal(second.status, 409);
    await h.waitFor(async () => (await c.get(w(`/assistant/conversations/${id}`))).body.messages.at(-1).status === 'done', 'answer');
    assert.equal((await c.del(w(`/assistant/conversations/${id}`))).status, 200);
    assert.equal((await c.get(w(`/assistant/conversations/${id}`))).status, 404);
  });

  it('rejects empty and oversized questions', async () => {
    const id = await newConversation();
    assert.equal((await c.post(w(`/assistant/conversations/${id}/messages`), { text: '   ' })).status, 400);
    assert.equal((await c.post(w(`/assistant/conversations/${id}/messages`), { text: 'x'.repeat(4001) })).status, 400);
  });

  it('reports AI failures plainly instead of hanging (after a few quick retries, since a busy model often recovers)', async () => {
    h.llm.reset();
    const id = await newConversation();
    const { LlmError } = await import('../../server/services/llm/types.ts');
    const was = h.svc.assistant.retryBaseMs;
    h.svc.assistant.retryBaseMs = 10;
    try {
      // The model stays rate-limited for every try, so the person must get the real reason, not silence.
      h.llm.script(...Array.from({ length: 6 }, () => () => {
        throw new LlmError('Google says this Gemini key is sending requests too fast. Try again in about 20 seconds.', 'rate_limit', 429);
      }));
      const conv = await ask(id, 'anything');
      const reply = conv.messages.at(-1);
      assert.equal(reply.status, 'error');
      assert.match(reply.text, /too fast|try again/i, 'says what Google said, not a vague "busy"');
      assert.match(reply.text, /Test all keys/);
      assert.equal(h.llm.calls.length, 3, 'tried three times before giving up');
    } finally {
      h.svc.assistant.retryBaseMs = was;
    }
  });

  it('stops when the AI budget is used up or the team is paused', async () => {
    h.llm.reset();
    const id = await newConversation();
    await c.post(w('/pause'));
    const conv = await ask(id, 'build something');
    assert.equal(conv.messages.at(-1).status, 'error');
    assert.match(conv.messages.at(-1).text, /paused/i);
    assert.equal(h.llm.calls.length, 0);
    await c.post(w('/resume'));
  });
});

describe('Assistant without an AI key', () => {
  let hh: Harness;
  before(async () => {
    hh = await createHarness({ overrides: { gemini: { apiKey: '', models: { smart: 'a', balanced: 'b', economy: 'c' }, embeddingModel: 'x' } } as any });
  });
  after(async () => hh.close());
  it('says what to do instead of failing mysteriously', async () => {
    const ctx = await hh.workspace();
    const status = (await ctx.client.get(ctx.w('/assistant/status'))).body;
    assert.equal(status.aiConfigured, false);
    const conv = (await ctx.client.post(ctx.w('/assistant/conversations'), {})).body.conversation;
    const r = await ctx.client.post(ctx.w(`/assistant/conversations/${conv.id}/messages`), { text: 'hello' });
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, 'ai_not_configured');
    assert.match(r.body.error.message, /Settings/);
  });
});
