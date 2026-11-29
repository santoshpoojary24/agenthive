import dns from 'node:dns';
import net from 'node:net';

/**
 * Outgoing connection settings, applied once at start-up (import this first).
 *
 * Many hosts, the free ones especially, have an IPv6 route that looks fine but goes nowhere. Node tries the IPv6 address
 * first and waits only 250 ms per address, so on a slow or half-broken network every address "times out" and the caller
 * sees nothing more than "fetch failed". Asking for IPv4 first and allowing each address a realistic window removes the
 * most common cause of that. IPv6 is still used when it is the only thing that works.
 * Set AGENTHIVE_IPV6_FIRST=1 to switch this off.
 */
export function applyNetworkDefaults(env: NodeJS.ProcessEnv = process.env): { ipv4First: boolean; attemptTimeoutMs: number } {
  const optOut = env.AGENTHIVE_IPV6_FIRST === '1';
  try {
    if (!optOut) dns.setDefaultResultOrder('ipv4first');
  } catch {
    /* older runtimes: keep their default */
  }
  const attemptTimeoutMs = 2500;
  try {
    net.setDefaultAutoSelectFamily(true);
    net.setDefaultAutoSelectFamilyAttemptTimeout(attemptTimeoutMs);
  } catch {
    /* older runtimes: keep their default */
  }
  return { ipv4First: !optOut, attemptTimeoutMs };
}

applyNetworkDefaults();
