// Apply the saved theme before first paint so there is no flash. Loaded as a file (not inline) to satisfy the CSP.
try {
  var t = localStorage.getItem('ah.theme') || 'system';
  var dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.dataset.density = localStorage.getItem('ah.density') || 'comfortable';
} catch (e) {}
