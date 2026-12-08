import type { Server } from 'node:http';
import { SpikeStore } from './store';
import { logEvent } from './request-log';

const count = (store: SpikeStore, key: string) => Object.keys(store.get<Record<string, unknown>>(key) ?? {}).length;

/**
 * Sonda de arranque: escribe `bootAt` en el volumen (si no se puede escribir, lanza y el proceso cae)
 * y registra cuántos clientes, suscripciones y grants (refresh tokens) sobrevivieron el reinicio.
 */
export function bootProbe(store: SpikeStore): void {
  try {
    store.set('bootAt', new Date().toISOString());
  } catch (e) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'arranque_error', error: String(e) }));
    throw e;
  }
  logEvent('arranque', { clientes: count(store, 'clients'), clientes_cimd: count(store, 'cimdClients'), suscripciones: count(store, 'eventSubscriptions'), tokens: count(store, 'refresh') });
}

type Proc = Pick<NodeJS.Process, 'on' | 'exit'>;

/** SIGTERM/SIGINT (redeploy de Railway): detiene el barrido MCP, cierra el servidor y sale con 0. */
export function installShutdown(server: Pick<Server, 'close' | 'closeAllConnections'>, stopSweep: () => void, proc: Proc = process): void {
  let closing = false;
  const onSignal = (signal: string) => {
    if (closing) return;
    closing = true;
    logEvent('apagado', { signal });
    stopSweep();
    server.close(() => proc.exit(0));
    server.closeAllConnections(); // los streams SSE abiertos impedirían que close() termine
    setTimeout(() => proc.exit(0), 5000).unref();
  };
  proc.on('SIGTERM', () => onSignal('SIGTERM'));
  proc.on('SIGINT', () => onSignal('SIGINT'));
}
