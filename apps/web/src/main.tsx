import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './styles/tokens.css';
import './styles/base.css';
import { createCrewboardClient } from '@crewboard/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createApi } from './api.ts';
import { rereadMembership, watchMembership } from './membership.ts';
import { createAppRouter } from './router.tsx';
import { applyTheme, loadTheme } from './theme-dom.ts';

// The board's composition root: everything it uses is created here and passed down.
applyTheme(loadTheme());

// The SDK already retries what is safe to retry; Query retrying too would multiply attempts.
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const api = createApi(
  createCrewboardClient({
    baseUrl: window.location.origin,
    fetch: watchMembership(
      // eslint-disable-next-line no-restricted-globals -- the SDK calls it; this only reads answers.
      (request) => fetch(request),
      () => void rereadMembership(queryClient, router),
    ),
  }),
);
const router = createAppRouter({ queryClient, api });

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('index.html has no #root element.');
}
createRoot(rootElement).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
