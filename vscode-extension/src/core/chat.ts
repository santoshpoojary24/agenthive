import { AgentHiveApi, ApiError } from './api.ts';
import { applyPage, emptyView, isLive, viewFromSession, type ChatView } from './reducer.ts';
import type { ChatContext, ProposedFile, Session } from './types.ts';

export interface ChatHooks {
  /** Called whenever the view changes (new events, a new status, going offline). */
  onView(view: ChatView): void;
  /** The server no longer accepts the saved sign-in. */
  onSignedOut(): void;
  /** Wait for this many milliseconds (replaced in tests). */
  sleep?: (ms: number) => Promise<void>;
  /** How long one "anything new?" request may wait on the server (seconds). */
  waitSec?: number;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const settled = (s: string) => s === 'done' || s === 'failed' || s === 'cancelled';

/**
 * One chat with the AI Engineer: sends what the developer writes, and keeps asking the server "anything new?" so every
 * role's work appears live. It carries on where it left off after a network drop, and stops when the chat is finished.
 */
export class ChatController {
  view: ChatView = emptyView();
  private run = 0;
  private abort: AbortController | null = null;
  private disposed = false;

  constructor(private readonly api: AgentHiveApi, private readonly wid: string, private readonly hooks: ChatHooks) {}

  private set(v: ChatView) {
    this.view = v;
    if (!this.disposed) this.hooks.onView(v);
  }

  /** Starts a brand-new chat from a first prompt. */
  async start(prompt: string, context?: ChatContext): Promise<void> {
    await this.guard(async () => {
      const s = await this.api.createSession(this.wid, prompt, context);
      this.begin(s);
    });
  }

  /** Opens an earlier chat and replays everything in it. */
  async open(id: string): Promise<void> {
    await this.guard(async () => {
      const { session } = await this.api.getSession(this.wid, id);
      this.begin(session);
    });
  }

  /** A follow-up in the same chat. */
  async send(text: string, context?: ChatContext): Promise<void> {
    if (!this.view.sessionId) return this.start(text, context);
    if (this.view.status === 'running' || this.view.status === 'awaiting_answer') throw new ApiError(409, 'busy', this.view.status === 'running' ? 'The team is still working. Wait for it to finish, or press Stop.' : 'The team asked you some questions first. Answer them, or press Stop.');
    await this.guard(async () => {
      const s = await this.api.message(this.wid, this.view.sessionId!, text);
      this.set({ ...this.view, status: s.status, stage: s.stage, error: null, questions: [] });
      this.pump();
    });
  }

  async answer(answers: { id: string; answer: string }[]): Promise<void> {
    await this.guard(async () => {
      const s = await this.api.answer(this.wid, this.view.sessionId!, answers);
      this.set({ ...this.view, status: s.status, stage: s.stage, questions: [] });
      this.pump();
    });
  }

  async retry(): Promise<void> {
    await this.guard(async () => {
      const s = await this.api.retry(this.wid, this.view.sessionId!);
      this.set({ ...this.view, status: s.status, stage: s.stage, error: null });
      this.pump();
    });
  }

  async stop(): Promise<void> {
    await this.guard(async () => {
      const s = await this.api.cancel(this.wid, this.view.sessionId!);
      this.set({ ...this.view, status: s.status, activity: null });
    });
  }

  /** The files the team proposed, in full. */
  files(): Promise<ProposedFile[]> {
    return this.api.files(this.wid, this.view.sessionId!);
  }

  dispose() {
    this.disposed = true;
    this.run++;
    this.abort?.abort();
  }

  /** Forget the current chat (for "New chat"). */
  reset() {
    this.run++;
    this.abort?.abort();
    this.set(emptyView());
  }

  private begin(s: Session) {
    this.run++;
    this.abort?.abort();
    this.set(viewFromSession(s));
    this.pump();
  }

  private async guard(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      if (e instanceof ApiError && e.signedOut) this.hooks.onSignedOut();
      throw e;
    }
  }

  /** The "anything new?" loop. Starts a fresh one every time, and any older loop notices and stops. */
  private pump(): void {
    const mine = ++this.run;
    const sleep = this.hooks.sleep ?? realSleep;
    const ac = new AbortController();
    this.abort?.abort();
    this.abort = ac;
    void (async () => {
      let backoff = 1000;
      const id = this.view.sessionId;
      while (id && !this.disposed && this.run === mine) {
        try {
          const page = await this.api.events(this.wid, id, this.view.lastId, this.hooks.waitSec ?? 25, ac.signal);
          if (this.run !== mine) return;
          backoff = 1000;
          const before = this.view.lastId;
          this.set(applyPage(this.view, page));
          if (settled(page.status) && this.view.lastId === before) return; // finished and nothing left to read
        } catch (e) {
          if (this.run !== mine || (e as Error)?.name === 'AbortError') return;
          if (e instanceof ApiError && e.signedOut) return void this.hooks.onSignedOut();
          if (e instanceof ApiError && e.code === 'unreachable') {
            this.set({ ...this.view, connection: 'offline' });
            await sleep(backoff);
            backoff = Math.min(backoff * 2, 15_000);
            continue;
          }
          this.set({ ...this.view, error: e instanceof Error ? e.message : 'Something went wrong.', activity: null });
          return;
        }
      }
    })();
  }
}

export { isLive };
