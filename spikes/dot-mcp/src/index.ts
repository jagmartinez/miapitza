import path from 'node:path';
import { SpikeStore } from './store';
import { createApp } from './app';
import { DEFAULT_TZ } from './mcp';
import { bootProbe, installShutdown } from './boot';

const password = process.env.SPIKE_PASSWORD;
const baseUrl = process.env.PUBLIC_BASE_URL;
if (!password || !baseUrl) {
  console.error('Faltan SPIKE_PASSWORD o PUBLIC_BASE_URL');
  process.exit(1);
}
const dataDir = process.env.SPIKE_DATA_DIR ?? './data';
const port = Number(process.env.PORT ?? 3000);
const tz = process.env.SPIKE_TZ || DEFAULT_TZ;
const adminKey = process.env.SPIKE_ADMIN_KEY || undefined;
const forzarEnlace = process.env.SPIKE_FORZAR_ENLACE === '1';
const elicitParsed = Number.parseInt(process.env.SPIKE_ELICIT_TIMEOUT_MS ?? '', 10);
const elicitTimeoutMs = Number.isFinite(elicitParsed) && elicitParsed > 0 ? elicitParsed : undefined;

const store = new SpikeStore(path.join(dataDir, 'state.json'));
try {
  bootProbe(store); // si el volumen no se puede escribir, el servicio no arranca
} catch {
  console.error(`No se pudo escribir en ${dataDir}; revisa el volumen (SPIKE_DATA_DIR).`);
  process.exit(1);
}
const app = createApp({ store, password, baseUrl: baseUrl.replace(/\/+$/, ''), tz, adminKey, forzarEnlace, elicitTimeoutMs });
const server = app.listen(port, () => console.log(JSON.stringify({
  event: 'listening', port, baseUrl, tz, dataDir, emitir: adminKey ? 'activo' : 'desactivado', forzarEnlace, elicitTimeoutMs: elicitTimeoutMs ?? 'por_defecto',
})));
installShutdown(server, () => app.locals.mcp.stop());
