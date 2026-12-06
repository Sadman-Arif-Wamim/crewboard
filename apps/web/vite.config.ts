import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // The API answers on the same origin as the page, so the session cookie and the server's
    // Origin check work exactly as in production. Use localhost: passkeys are scoped to it.
    proxy: { '/v1': { target: 'http://localhost:8080' } },
  },
  build: {
    // Never inline assets as data: URLs; the Content-Security-Policy allows only 'self'.
    assetsInlineLimit: 0,
  },
});
