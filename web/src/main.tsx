import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import './styles.css';
import { App } from './App';
import { PrefsProvider } from './lib/prefs';
import { SessionProvider } from './lib/session';
import { ToastProvider } from './ui/toast';
import { ConfirmProvider } from './ui/overlay';
import { ApiError, api, wapi } from './lib/api';

const client = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: true,
      retry: (n, e) => !(e instanceof ApiError && e.status >= 400 && e.status < 500) && n < 2,
    },
  },
});

// Start the two requests every screen needs (who is signed in, and the workspace summary) right now, while the
// rest of the app is still being read, instead of after the first screen has drawn. Errors are handled by the screens.
void client.prefetchQuery({ queryKey: ['me'], queryFn: () => api.get('/auth/me'), staleTime: 60_000 });
const openWorkspace = /^\/w\/([^/]+)/.exec(window.location.pathname)?.[1];
if (openWorkspace) void client.prefetchQuery({ queryKey: ['w', openWorkspace, 'head'], queryFn: () => wapi(openWorkspace).get(''), staleTime: 10_000 });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <PrefsProvider>
        <ToastProvider>
          <ConfirmProvider>
            <BrowserRouter>
              <SessionProvider>
                <App />
              </SessionProvider>
            </BrowserRouter>
          </ConfirmProvider>
        </ToastProvider>
      </PrefsProvider>
    </QueryClientProvider>
  </StrictMode>,
);

// Lets the app be installed on a phone or computer. The worker stores nothing (see public/sw.js).
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  });
}
