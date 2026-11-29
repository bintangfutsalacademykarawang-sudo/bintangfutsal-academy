import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import express from 'express';
import path from 'path';
import { defineConfig } from 'vite';
import { createBackendRouter } from './src/server/backendRouter';
import {
  FirestoreBackendStore,
  LEGACY_PROJECT_ID,
  LEGACY_DATABASE_ID,
  EMULATOR_PROJECT_ID,
} from './src/server/firestoreBackendStore';
import { runWithOidcRequestHeaders } from './src/server/keylessWifSigner';

export default defineConfig(({ mode }) => {
  const isExplicitEmulator =
    mode === 'emulator' ||
    process.argv.includes('--emulator') ||
    process.env.VITE_DEV_TARGET === 'emulator' ||
    process.env.VITE_USE_EMULATOR === 'true';

  const targetProject = isExplicitEmulator ? EMULATOR_PROJECT_ID : LEGACY_PROJECT_ID;
  const envMode = isExplicitEmulator ? 'emulator' : 'legacy';

  return {
    define: {
      'import.meta.env.VITE_USE_STAGING': JSON.stringify('false'),
      'import.meta.env.VITE_FIREBASE_ENV': JSON.stringify(envMode),
      'import.meta.env.VITE_FIREBASE_PROJECT_ID': JSON.stringify(targetProject),
      'import.meta.env.VITE_USE_EMULATOR': JSON.stringify(isExplicitEmulator ? 'true' : 'false'),
    },
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'bfa-backend-api-middleware',
        configureServer(server) {
          const jsonParser = express.json();
          let router: any = null;
          let initError: string | null = null;
          try {
            const store = new FirestoreBackendStore(targetProject);
            router = createBackendRouter({ store, env: envMode });
          } catch (err: any) {
            initError = err?.message || 'FirestoreBackendStore gagal diinisialisasi';
          }

          server.middlewares.use('/api', (req: any, res: any, next: any) => {
            jsonParser(req, res, (err: any) => {
              if (err) {
                res.statusCode = 400;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ success: false, error: { code: 'INVALID_JSON', message: 'Format JSON permintaan tidak valid.' } }));
                return;
              }
              if (!router) {
                res.setHeader('Content-Type', 'application/json');
                if (req.url === '/health') {
                  res.statusCode = 503;
                  res.end(JSON.stringify({
                    status: 'DEGRADED',
                    service: 'bfa-hub-trusted-backend',
                    environment: envMode,
                    projectId: targetProject,
                    databaseId: isExplicitEmulator ? '(default)' : LEGACY_DATABASE_ID,
                    firebaseAdminInitialized: false,
                    firestoreAccessible: false,
                    error: initError,
                    timestamp: new Date().toISOString(),
                  }));
                  return;
                }
                res.statusCode = 500;
                res.end(JSON.stringify({
                  success: false,
                  error: {
                    code: 'BACKEND_UNCONFIGURED',
                    message: `Layanan backend Firestore belum siap pada ${targetProject}: ${initError}`,
                  },
                }));
                return;
              }
              runWithOidcRequestHeaders(req.headers, () => router(req, res, next));
            });
          });
        }
      }
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
