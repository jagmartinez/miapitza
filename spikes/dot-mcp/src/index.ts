import path from 'node:path';
import { SpikeStore } from './store';
import { createApp } from './app';
import { DEFAULT_TZ } from './mcp';

const password = process.env.SPIKE_PASSWORD;
const baseUrl = process.env.PUBLIC_BASE_URL;
if (!password || !baseUrl) {
  console.error('Faltan SPIKE_PASSWORD o PUBLIC_BASE_URL');
  process.exit(1);
}
const dataDir = process.env.SPIKE_DATA_DIR ?? './data';
const port = Number(process.env.PORT ?? 3000);
const tz = process.env.SPIKE_TZ || DEFAULT_TZ;
const app = createApp({ store: new SpikeStore(path.join(dataDir, 'state.json')), password, baseUrl: baseUrl.replace(/\/+$/, ''), tz });
app.listen(port, () => console.log(JSON.stringify({ event: 'listening', port, baseUrl, tz })));
