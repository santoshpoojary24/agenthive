import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../../lib/api';
import { backoffMs, isLive, mergeEvents, type EngEvent, type EngFileMeta, type EngQuestion, type EngSession, type EngStage, type EngStatus } from '../../lib/engineer';
import { useWs } from '../../lib/session';

interface EventsReply {
  events: EngEvent[];
  lastId: number;
  status: EngStatus;
  stage: EngStage;
  activeStepIndex?: number | null;
  activeStepName?: string | null;
  questions: EngQuestion[];
}
const PAGE = 200; // the server sends at most this many events at once

/**
 * Follows one AI Engineer chat: loads what has happened so far, then keeps asking the server "anything new?" (a long poll,
 * so news arrives at once) for as long as the chat is running or waiting for answers. When the chat is finished it stops
 * asking. `restart` starts asking again after the person answers, replies, or retries.
 */
export function useThread(sid: string) {
  const { api } = useWs();
  const [events, setEvents] = useState<EngEvent[]>([]);
  const [session, setSession] = useState<EngSession | null>(null);
  const [files, setFiles] = useState<EngFileMeta[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [tick, setTick] = useState(0);
  const after = useRef(0);
  const known = useRef<{ status?: EngStatus; stage?: EngStage; activeStepIndex?: number | null }>({});

  const refresh = useCallback(async () => {
    const r = await api.get<{ session: EngSession; files: EngFileMeta[] }>(`/engineer/sessions/${sid}`);
    known.current = { status: r.session.status, stage: r.session.stage, activeStepIndex: r.session.activeStepIndex ?? null };
    setSession(r.session);
    setFiles(r.files);
    return r.session;
  }, [api, sid]);

  // A different chat: forget everything about the old one.
  useEffect(() => {
    after.current = 0;
    known.current = {};
    setEvents([]);
    setSession(null);
    setFiles([]);
    setError(null);
    setTick(0);
  }, [sid]);

  useEffect(() => {
    let dead = false;
    let wakeSleep: (() => void) | null = null;
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(t);
          wakeSleep = null;
          resolve();
        };
        const t = setTimeout(finish, ms);
        wakeSleep = finish;
      });
    const onVisible = () => {
      if (dead || document.visibilityState !== 'visible') return;
      // Returning from another browser tab: immediately wake any backoff sleep and sync state.
      wakeSleep?.();
      if (isLive(known.current.status)) void refresh().catch(() => {});
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisible);
    }

    void (async () => {
      let fails = 0;
      let first = after.current === 0;
      try {
        await refresh();
      } catch (e) {
        if (!dead) setError(e);
        return;
      }
      while (!dead) {
        let got = false;
        try {
          const r = await api.get<EventsReply>(`/engineer/sessions/${sid}/events?after=${after.current}&wait=${first ? 0 : 20}`);
          if (dead) return;
          first = false;
          fails = 0;
          after.current = r.lastId;
          got = r.events.length > 0;
          if (got) setEvents((cur) => mergeEvents(cur, r.events));
          const changed =
            r.status !== known.current.status ||
            r.stage !== known.current.stage ||
            (r.activeStepIndex ?? null) !== (known.current.activeStepIndex ?? null);
          if (changed || (got && r.events.some((e) => e.kind === 'file' || e.kind === 'done' || e.kind === 'error'))) await refresh();
          if (dead) return;
          if (r.events.length >= PAGE) continue; // there is more waiting; fetch it straight away
          if (!isLive(r.status)) return;
        } catch (e) {
          if (dead) return;
          if (e instanceof ApiError && (e.status === 404 || e.status === 403)) {
            setError(e);
            return;
          }
          fails++;
        }
        const wait = backoffMs(fails, got);
        if (wait) await sleep(wait);
      }
    })();
    return () => {
      dead = true;
      wakeSleep?.();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisible);
      }
    };
  }, [api, sid, tick, refresh]);

  const restart = useCallback(() => setTick((t) => t + 1), []);
  /** Use the session the server returned after an action, then start following again. */
  const adopt = useCallback(
    (s: EngSession) => {
      known.current = { status: s.status, stage: s.stage };
      setSession(s);
      restart();
    },
    [restart],
  );

  return { events, session, files, error, restart, adopt, refresh };
}
