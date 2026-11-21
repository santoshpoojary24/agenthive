/**
 * The one-line website snippet: <script src="https://YOUR-AGENTHIVE/embed.js" data-token="…" async></script>
 * It puts the booking page in a frame and makes the frame as tall as the page asks. It reads nothing from the host
 * website and sends nothing anywhere but to the frame it made.
 */
export const EMBED_JS = `(function () {
  var s = document.currentScript;
  if (!s) return;
  var token = s.getAttribute('data-token');
  if (!token || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) return;
  var origin;
  try { origin = new URL(s.src).origin; } catch (e) { return; }
  var f = document.createElement('iframe');
  f.src = origin + '/book/' + token + '?embed=1';
  f.title = s.getAttribute('data-title') || 'Book an appointment';
  f.setAttribute('loading', 'lazy');
  f.setAttribute('referrerpolicy', 'no-referrer');
  f.style.cssText = 'display:block;width:100%;max-width:' + (s.getAttribute('data-max-width') || '560px') + ';height:560px;border:0;background:transparent;color-scheme:normal';
  var target = s.getAttribute('data-target');
  var host = target ? document.querySelector(target) : null;
  if (host) host.appendChild(f); else s.parentNode.insertBefore(f, s);
  window.addEventListener('message', function (e) {
    if (e.source !== f.contentWindow || e.origin !== origin) return;
    var d = e.data;
    if (d && d.type === 'agenthive:height' && typeof d.height === 'number') f.style.height = Math.max(320, Math.min(2400, Math.ceil(d.height))) + 'px';
  });
})();
`;
