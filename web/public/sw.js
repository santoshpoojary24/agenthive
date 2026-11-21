/*
 * AgentHive service worker. It exists so the app can be installed on a phone or computer.
 * It deliberately stores NOTHING: no pages, no API answers, no sign-in data. Every request goes to the network, so
 * what you see is always live and nothing private is ever kept on the device by this file.
 * The only thing it adds is a friendly page when the device has no connection.
 */
const OFFLINE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline</title><body style="font:16px system-ui;display:grid;place-items:center;min-height:100vh;margin:0;background:#f6f5f2;color:#1c1b19;text-align:center;padding:1rem"><div><h1 style="font-size:1.3rem">You are offline</h1><p>AgentHive needs an internet connection. Check your connection and try again.</p><button onclick="location.reload()" style="font:inherit;padding:.6rem 1.2rem;border-radius:10px;border:0;background:#0b6e6e;color:#fff">Try again</button></div></body>`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.mode !== 'navigate') return; // everything else is left to the browser, untouched
  event.respondWith(fetch(req).catch(() => new Response(OFFLINE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } })));
});
