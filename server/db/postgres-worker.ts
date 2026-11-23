import { Client, types } from 'pg';
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';

if (!parentPort) throw new Error('PostgreSQL worker must run in a worker thread.');

const port = workerData.port as MessagePort;
const state = new Int32Array(workerData.state as SharedArrayBuffer);

types.setTypeParser(20, Number);
types.setTypeParser(1700, Number);

function respond(seq: number, value: Record<string, unknown>) {
  port.postMessage({ seq, value });
  Atomics.store(state, 0, seq);
  Atomics.notify(state, 0);
}

function serializeError(error: unknown) {
  const e = error as { message?: string; code?: string; detail?: string; constraint?: string };
  return {
    message: e.message ?? String(error),
    code: e.code,
    detail: e.detail,
    constraint: e.constraint,
  };
}

let client: Client | null = null;
let connectionFailure: unknown = null;

async function ensureConnected(): Promise<Client> {
  if (client && !connectionFailure) return client;
  if (client) {
    try {
      client.removeAllListeners();
      await client.end().catch(() => {});
    } catch {}
    client = null;
  }
  const c = new Client({
    connectionString: String(workerData.databaseUrl),
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    application_name: 'agenthive',
  });
  c.on('error', (error) => {
    connectionFailure = error;
  });
  await c.connect();
  await c.query('CREATE SCHEMA IF NOT EXISTS agenthive_app');
  await c.query('SET search_path TO agenthive_app');
  connectionFailure = null;
  client = c;
  return client;
}

try {
  await ensureConnected();
  respond(0, { ready: true });
} catch (error) {
  respond(0, { error: serializeError(error) });
}

port.on('message', async (request: { seq: number; sql?: string; params?: unknown[]; op?: string }) => {
  try {
    if (request.op === 'close') {
      if (client) {
        await client.end().catch(() => {});
        client = null;
      }
      respond(request.seq, { closed: true });
      return;
    }
    const activeClient = await ensureConnected();
    const params = (request.params ?? []).map((value) => (value instanceof Uint8Array ? Buffer.from(value) : value));
    let result;
    try {
      result = params.length
        ? await activeClient.query(request.sql ?? '', params)
        : await activeClient.query(request.sql ?? '');
    } catch (queryErr: any) {
      const msg = String(queryErr?.message ?? '');
      const code = String(queryErr?.code ?? '');
      const isConnErr = code.startsWith('08') || code.startsWith('57') ||
        msg.includes('Connection terminated') ||
        msg.includes('socket closed') ||
        msg.includes('connection error');
      if (isConnErr) {
        connectionFailure = queryErr;
        const freshClient = await ensureConnected();
        result = params.length
          ? await freshClient.query(request.sql ?? '', params)
          : await freshClient.query(request.sql ?? '');
      } else {
        throw queryErr;
      }
    }
    const finalResult = Array.isArray(result) ? result[result.length - 1] : result;
    respond(request.seq, {
      rows: finalResult?.rows ?? [],
      rowCount: finalResult?.rowCount ?? 0,
      command: finalResult?.command,
    });
  } catch (error) {
    respond(request.seq, { error: serializeError(error) });
  }
});
