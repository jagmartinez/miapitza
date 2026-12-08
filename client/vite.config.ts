import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

// Identificador de esta compilación: la app lo compara con /version.json para avisar cuando hay una versión nueva
// (una tablet que deja el plano abierto todo el día nunca recarga la página por sí sola).
const APP_BUILD = process.env.RAILWAY_DEPLOYMENT_ID || process.env.RAILWAY_GIT_COMMIT_SHA || String(Date.now());

function appVersionFile(): Plugin {
    return {
        name: 'app-version-file',
        apply: 'build',
        generateBundle() {
            this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ build: APP_BUILD }) });
        },
    };
}

export default defineConfig({
    plugins: [react(), appVersionFile()],
    define: { __APP_BUILD__: JSON.stringify(APP_BUILD) },
    resolve: {
        alias: { '@/ui': fileURLToPath(new URL('./src/ui', import.meta.url)) },
    },
    server: {
        // Bind on both IPv4 and IPv6 (Windows sometimes resolves localhost to 127.0.0.1
        // instead of ::1, which would otherwise refuse the connection).
        host: '127.0.0.1',
        port: Number(process.env.VITE_DEV_PORT ?? 5173),
        strictPort: true,
        // Put HMR on its own dedicated port so it can never collide with the /api
        // proxy upgrade path. 24678 is Vite's default.
        hmr: {
            protocol: 'ws',
            host: '127.0.0.1',
            port: Number(process.env.VITE_HMR_PORT ?? 24678),
            clientPort: Number(process.env.VITE_HMR_PORT ?? 24678),
        },
        // Cursor/VSCode on Windows uses "atomic save" (write-temp-then-rename),
        // which chokidar's native fs events sometimes miss. Polling guarantees
        // every save fires an HMR update.
        watch: {
            usePolling: true,
            interval: 300,
        },
        proxy: {
            // The application WebSocket connects directly to ws://localhost:3000
            // (see VITE_WS_URL), so we intentionally do NOT enable ws: true here.
            '/api': {
                target: 'http://localhost:3000',
                changeOrigin: true,
                secure: false
            },
            '/uploads': {
                target: 'http://localhost:3000',
                changeOrigin: true,
                secure: false
            }
        }
    },
    preview: {
        host: true,
        port: parseInt(process.env.PORT ?? '4173', 10)
    },
    build: {
        chunkSizeWarningLimit: 900
    }
});
