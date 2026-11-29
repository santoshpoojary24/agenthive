import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHarness, type Client, type Harness } from '../helpers/harness.ts';
import { LlmError } from '../../server/services/llm/types.ts';

/** The AI Assistant and the AI Engineer when the model is busy, slow or silent: they must recover or say so, never hang. */
let h: Harness;
let c: Client;
let w: (p: string) => string;

async function ask(conversationId: string, text: string, timeoutMs = 20_000) {
  const sent = await c.post(w(`/assistant/conversations/${conversationId}/messages`), { text });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  return h.waitFor(async () => {
    const conv = (await c.get(w(`/assistant/conversations/${conversationId}`))).body;
    const last = conv.messages.at(-1);
    return last?.role === 'assistant' && last.status !== 'working' ? conv : undefined;
  }, 'the Assistant to finish', timeoutMs);
}
const newConversation = async () => (await c.post(w('/assistant/conversations'), {})).body.conversation.id as string;

describe('AI backends survive a busy or silent model', () => {
  before(async () => {
    h = await createHarness();
    ({ client: c, w } = await h.workspace());
    h.svc.assistant.retryBaseMs = 10;
  });
  after(async () => h.close());

  it('Assistant: a busy model (429) is retried and the person still gets an answer', async () => {
    h.llm.reset();
    h.llm.failNext = new LlmError('The model is busy.', 'rate_limit', 429);
    h.llm.script('Here is my answer after a short wait.');
    const id = await newConversation();
    const conv = await ask(id, 'Hello, what can you do?');
    assert.equal(conv.messages.at(-1).status, 'done');
    assert.match(conv.messages.at(-1).text, /after a short wait/);
    assert.equal(h.llm.calls.length, 2, 'one failed try and one that worked');
  });

  it('Assistant: a model that keeps failing ends with a clear message after a few tries, not a hang', async () => {
    h.llm.reset();
    let n = 0;
    h.llm.script(...Array.from({ length: 6 }, () => () => { n++; throw new LlmError('Still busy.', 'unavailable', 503); }));
    const id = await newConversation();
    const conv = await ask(id, 'Hello again');
    assert.equal(conv.messages.at(-1).status, 'error');
    assert.ok(conv.messages.at(-1).text.length > 10);
    assert.equal(n, 3, 'three tries, then it stops');
  });

  it('Assistant: a wrong key is not retried (it would never work)', async () => {
    h.llm.reset();
    let n = 0;
    h.llm.script(() => { n++; throw new LlmError('The key was rejected.', 'auth', 401); });
    const conv = await ask(await newConversation(), 'Hi');
    assert.equal(conv.messages.at(-1).status, 'error');
    assert.equal(n, 1);
  });

  it('AI gateway: a provider that never answers is cut off, so callers never hang', async () => {
    h.llm.reset();
    h.svc.llm.callTimeoutMs = 80;
    h.llm.script(() => new Promise<undefined>(() => undefined)); // never resolves
    const started = Date.now();
    await assert.rejects(
      h.svc.llm.generate({ workspaceId: (await c.get('/api/workspaces')).body.workspaces[0].id, purpose: 'test' }, { system: 's', messages: [{ role: 'user', text: 'hi' }], tier: 'economy' }),
      (e: any) => e instanceof LlmError && e.retryable && /did not answer in time/.test(e.message),
    );
    assert.ok(Date.now() - started < 3000);
    h.svc.llm.callTimeoutMs = 100_000;
  });

  it('Assistant: a silent model ends the answer with an error message instead of leaving it “working”', async () => {
    h.llm.reset();
    h.svc.llm.callTimeoutMs = 60;
    h.llm.script(...Array.from({ length: 4 }, () => () => new Promise<undefined>(() => undefined)));
    const conv = await ask(await newConversation(), 'Anybody there?', 20_000);
    assert.equal(conv.messages.at(-1).status, 'error');
    h.svc.llm.callTimeoutMs = 100_000;
  });
});
