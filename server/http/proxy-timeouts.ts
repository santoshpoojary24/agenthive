import type http from 'node:http';

/**
 * Connection timeouts that suit running behind a hosting proxy (Render, Fly, a load balancer).
 *
 * Node closes an idle connection after 5 seconds by default, but those proxies keep theirs open for about a minute.
 * When the proxy reuses a connection Node has just closed, the visitor gets a "502 Bad Gateway" at random.
 * Keeping ours open longer than the proxy's idle limit removes that failure. headersTimeout has to be larger still.
 */
export const KEEP_ALIVE_MS = 65_000;

export function tuneServer(server: http.Server): void {
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  server.headersTimeout = KEEP_ALIVE_MS + 5_000;
  server.requestTimeout = 60_000;
}
