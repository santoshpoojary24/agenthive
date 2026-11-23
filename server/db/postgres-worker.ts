import { Client, types } from 'pg';
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';

if (!parentPort) throw new Error('PostgreSQL worker must run in a worker thread.');

const port = workerData.port as MessagePort;
const state = new Int32Array(workerData.state as SharedArrayBuffer);
const client = new Client({
  connectionString: String(workerData.databaseUrl),
  connectionTimeoutMillis: 15_000,
  application_name: 'agenthive',
});
let connectionFailure: unknown;
client.on('error', (error) => {
  connectionFailure = error;
});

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

try {
  await client.connect();
  await client.query('CREATE SCHEMA IF NOT EXISTS agenthive_app');
  await client.query('SET search_path TO agenthive_app');
  respond(0, { ready: true });
} catch (error) {
  respond(0, { error: serializeError(error) });
}

port.on('message', async (request: { seq: number; sql?: string; params?: unknown[]; op?: string }) => {
  try {
    if (request.op === 'close') {
      await client.end();
      respond(request.seq, { closed: true });
      return;
    }
    if (connectionFailure) throw connectionFailure;
    const params = (request.params ?? []).map((value) => (value instanceof Uint8Array ? Buffer.from(value) : value));
    const result = params.length
      ? await client.query(request.sql ?? '', params)
      : await client.query(request.sql ?? '');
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
