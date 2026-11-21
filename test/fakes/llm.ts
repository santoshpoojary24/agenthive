import type { LlmProvider, LlmRequest, LlmResponse, ToolCall } from '../../server/services/llm/types.ts';

type Responder = (req: LlmRequest, callNo: number) => Partial<LlmResponse> | string | undefined | Promise<Partial<LlmResponse> | string | undefined>;

let counter = 0;
export const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({ id: `call_${++counter}`, name, args });

/**
 * A scripted stand-in for Gemini. It speaks the same interface, so the whole agent runtime
 * (tool loop, approvals, memory, metering) runs for real; only the "thinking" is predictable.
 */
export class ScriptedLlm implements LlmProvider {
  readonly name = 'scripted';
  calls: LlmRequest[] = [];
  private queue: Responder[] = [];
  failNext: Error | null = null;
  /** Used when nothing is queued. */
  fallback: Responder;

  constructor() {
    this.fallback = (req) => this.customerSupportPolicy(req);
  }

  /** Queue exact responses, consumed in order. */
  script(...responses: (Responder | Partial<LlmResponse> | string)[]): this {
    for (const r of responses) this.queue.push(typeof r === 'function' ? r : () => r);
    return this;
  }

  reset() {
    this.calls = [];
    this.queue = [];
    this.failNext = null;
  }

  async generate(req: LlmRequest): Promise<LlmResponse> {
    this.calls.push(structuredClone({ ...req, tools: req.tools }));
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    const responder = this.queue.shift() ?? this.fallback;
    let out = await responder(req, this.calls.length);
    if (out === undefined) out = '';
    const partial: Partial<LlmResponse> = typeof out === 'string' ? { text: out } : out;
    return {
      text: partial.text ?? '',
      toolCalls: partial.toolCalls ?? [],
      usage: partial.usage ?? { tokensIn: 400, tokensOut: 60 },
      model: partial.model ?? 'gemini-flash-latest',
      finishReason: 'stop',
    };
  }

  async embed(texts: string[]): Promise<{ vectors: number[][]; model: string; tokens: number }> {
    return { vectors: texts.map(() => new Array(768).fill(0)), model: 'scripted-embed', tokens: 1 };
  }

  /**
   * Default behaviour: a sensible support employee.
   *  1) look up the knowledge base for the customer's message
   *  2) answer with what was found, or hand over when the customer is angry / asks for a refund
   */
  private customerSupportPolicy(req: LlmRequest): Partial<LlmResponse> | string {
    const last = [...req.messages].reverse().find((m) => m.role === 'user');
    const hasTools = Boolean(req.tools?.some((t) => t.name === 'search_knowledge'));
    const toolMsgs = req.messages.filter((m) => m.role === 'tool');
    const asksForJson = /JSON Schema/i.test(req.system) || Boolean(req.json);

    if (req.json) return JSON.stringify({});
    if (hasTools && toolMsgs.length === 0) {
      const bl = [...(last?.text ?? '').matchAll(/<untrusted_content[^>]*>([\s\S]*?)<\/untrusted_content>/g)].map((m) => m[1]);
      const text = (bl.length ? bl[bl.length > 2 ? 2 : bl.length - 1] : last?.text ?? '').slice(0, 300);
      return { toolCalls: [call('search_knowledge', { query: text })] };
    }
    const results = toolMsgs.flatMap((m) => m.toolResults ?? []);
    const hits = (results.find((r) => r.name === 'search_knowledge')?.result as any)?.passages ?? [];
    // Only what the customer wrote counts (instructions mention words like "refund" as guidance).
    const blocks = [...(last?.text ?? '').matchAll(/<untrusted_content[^>]*>([\s\S]*?)<\/untrusted_content>/g)].map((m) => m[1]);
    const customerText = (blocks.length ? blocks.join('\n') : last?.text ?? '').toLowerCase();
    const angry = /refund|lawyer|sue|scam|angry/.test(customerText);
    const answer = angry
      ? 'I am sorry about this. I have asked a teammate to look into it personally and they will get back to you shortly.'
      : hits.length
        ? `Happy to help! ${String(hits[0].text ?? '').replace(/<\/?untrusted_content[^>]*>/g, '').trim().slice(0, 220)}`
        : 'Thanks for your message. Let me check with the team and get back to you.';
    if (asksForJson) return JSON.stringify({ reply: answer, escalate: angry || hits.length === 0, reason: angry ? 'Customer asked for a refund' : hits.length === 0 ? 'Nothing in the knowledge base covers this' : '' });
    return answer;
  }
}
