import crypto from 'node:crypto';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { SpikeStore } from './store';
import { decodeSecret, signWebhook } from './webhook-sign';
import { logEvent } from './request-log';
import { readCapped } from './http-util';

/**
 * Extensión de eventos de MCP para dots de ChatGPT (doc: developers.openai.com/plugins/build/mcp-events).
 * Las suscripciones viven en el store (sobreviven redeploys); los handlers se registran por sesión.
 */
export const EVENT_NAME = 'prueba';
export const CALLBACK_TIMEOUT_MS = 10_000;
/** Una suscripción ya verificada con el mismo secreto no repite el challenge durante 24 h. */
export const VERIFY_CACHE_MS = 24 * 60 * 60_000;
const CALLBACK_MAX_BODY = 4096;
const HEADER_ALLOWLIST = ['content-type', 'retry-after', 'x-request-id', 'server', 'date'];
export const DEFAULT_TTL_MS = 24 * 60 * 60_000;
export const MIN_TTL_MS = 60_000;
export const MAX_TTL_MS = 7 * 24 * 60 * 60_000;
/** Código documentado para fallo de verificación del callback. */
export const CALLBACK_ENDPOINT_ERROR = -32015;
const KEY = 'eventSubscriptions';

export interface Subscription {
  id: string;
  principal: string;
  name: string;
  arguments: Record<string, unknown>;
  url: string;
  secret: string;
  cursor: null;
  refreshBefore: string | null;
  estado: 'activa' | 'terminada';
  creadaEn: string;
  actualizadaEn: string;
  motivoFin?: string;
  /** Última verificación por challenge (ISO). */
  verificadaEn?: string;
}

export interface DeliveryResult {
  subscriptionId: string;
  host: string;
  eventId: string;
  status: number;
  ok: boolean;
  latencyMs: number;
  error?: string;
}

const EVENT_DEF = {
  name: EVENT_NAME,
  description: 'Evento de prueba del servidor de MiaPitza; se emite a mano desde /spike/emitir.',
  delivery: ['webhook'],
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  payloadSchema: {
    type: 'object',
    properties: {
      secuencia: { type: 'integer', description: 'Número del evento dentro de la ráfaga' },
      emitidoEn: { type: 'string', format: 'date-time', description: 'Hora del servidor al emitir (ISO)' },
      mensaje: { type: 'string' },
    },
    required: ['emitidoEn'],
  },
};

// ── store ──────────────────────────────────────────────────────────────────
const readAll = (store: SpikeStore) => store.get<Record<string, Subscription>>(KEY) ?? {};
export function listSubscriptions(store: SpikeStore): Subscription[] {
  return Object.values(readAll(store));
}
function saveSub(store: SpikeStore, sub: Subscription) {
  store.set(KEY, { ...readAll(store), [sub.id]: sub });
}
function deleteSub(store: SpikeStore, id: string): boolean {
  const all = readAll(store);
  if (!all[id]) return false;
  const { [id]: _gone, ...rest } = all;
  store.set(KEY, rest);
  return true;
}

// ── utilidades ─────────────────────────────────────────────────────────────
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Id determinista: principal + callback + evento + argumentos canónicos. */
export function subscriptionId(principal: string, url: string, name: string, args: Record<string, unknown>): string {
  const h = crypto.createHash('sha256').update(canonical([principal, url, name, args])).digest('hex');
  return `sub_${h.slice(0, 24)}`;
}

const hostOf = (u: unknown): string | undefined => {
  try { return new URL(String(u)).host; } catch { return undefined; }
};
const sha = (s: string) => crypto.createHash('sha256').update(s).digest();
const safeEqual = (a: string, b: string) => crypto.timingSafeEqual(sha(a), sha(b));

interface PostResult { status: number; latencyMs: number; headers: Record<string, string>; text: string; error?: string; cuerpo?: string }

/** POST firmado al callback: timeout 10 s, sin seguir redirects (3xx = fallo), cuerpo leído hasta 4 KiB. */
async function signedPost(url: string, secret: string, subId: string, msgId: string, body: string): Promise<PostResult> {
  const ts = Math.floor(Date.now() / 1000);
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        'webhook-id': msgId,
        'webhook-timestamp': String(ts),
        'webhook-signature': signWebhook(secret, msgId, ts, body),
        'x-mcp-subscription-id': subId,
      },
      body,
    });
    const headers: Record<string, string> = {};
    for (const k of HEADER_ALLOWLIST) { const v = res.headers.get(k); if (v !== null) headers[k] = v; }
    // Un cuerpo enorme o roto no cambia el status (un 410 sigue terminando la suscripción).
    let text = '';
    let cuerpo: string | undefined;
    try { text = await readCapped(res, CALLBACK_MAX_BODY); } catch (e: any) {
      cuerpo = /demasiado grande/.test(String(e?.message)) ? 'demasiado_grande' : 'error_lectura';
    }
    return { status: res.status, latencyMs: Math.round(performance.now() - t0), headers, text, cuerpo };
  } catch (e: any) {
    const error = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : String(e?.cause?.code ?? e);
    return { status: 0, latencyMs: Math.round(performance.now() - t0), headers: {}, text: '', error };
  }
}

const is2xx = (s: number) => s >= 200 && s < 300;

/** Challenge de verificación: el callback debe responder 2xx con `{"challenge": "<mismo valor>"}`. */
async function verifyCallback(url: string, secret: string, subId: string): Promise<void> {
  const challenge = crypto.randomBytes(24).toString('base64url');
  const r = await signedPost(url, secret, subId, `msg_${crypto.randomUUID()}`, JSON.stringify({ type: 'verification', challenge }));
  let echoed: string | undefined;
  let forma = 'ninguna';
  try {
    const j = JSON.parse(r.text);
    if (j && typeof j.challenge === 'string') { echoed = j.challenge; forma = 'json'; }
  } catch { /* no es JSON */ }
  if (echoed === undefined && r.text) { echoed = r.text.trim(); forma = 'texto'; }
  const coincide = echoed !== undefined && safeEqual(echoed, challenge);
  const reason = r.error === 'timeout' ? 'timeout'
    : r.error ? 'network_error'
    : r.status >= 300 && r.status < 400 ? 'redirect'
    : !is2xx(r.status) ? 'http_status'
    : !coincide ? 'challenge_failed' : undefined;
  logEvent('events_challenge', {
    subscriptionId: subId, host: hostOf(url), status: r.status, latencyMs: r.latencyMs, forma, coincide,
    responseHeaders: r.headers, cuerpo: r.cuerpo, error: r.error, resultado: reason ?? 'ok',
  });
  if (reason) throw new McpError(CALLBACK_ENDPOINT_ERROR, 'No se pudo verificar el callback de la suscripción', { reason, status: r.status });
}

// ── handlers ───────────────────────────────────────────────────────────────
const anyParams = z.record(z.string(), z.unknown()).optional();

const SubscribeParams = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.object({ mode: z.string(), url: z.string(), secret: z.string() }),
  cursor: z.string().nullable().optional(),
  ttlMs: z.number().nullable().optional(),
});
const UnsubscribeParams = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.object({ mode: z.string().optional(), url: z.string() }),
});

const invalid = (msg: string) => new McpError(ErrorCode.InvalidParams, msg);

function principalOf(extra: { authInfo?: { clientId: string } }): string {
  const p = extra.authInfo?.clientId;
  if (!p) throw new McpError(ErrorCode.InvalidRequest, 'Falta la identidad del token');
  return p;
}

export function registerEventHandlers(server: McpServer, store: SpikeStore): void {
  // El doc pide `events: {}` en capabilities (nivel superior, junto a `tools`).
  server.server.registerCapabilities({ events: {} } as any);

  server.server.setRequestHandler(z.object({ method: z.literal('events/list'), params: anyParams }), async () => {
    logEvent('events_list', {});
    return { events: [EVENT_DEF] };
  });

  server.server.setRequestHandler(z.object({ method: z.literal('events/subscribe'), params: anyParams }), async (req, extra) => {
    const raw = (req.params ?? {}) as any;
    // El host se registra siempre, también si la suscripción se rechaza.
    const host = hostOf(raw?.delivery?.url);
    const base = { host, principal: extra.authInfo?.clientId, name: raw?.name, ttlMs: raw?.ttlMs, cursor: raw?.cursor };
    try {
      const principal = principalOf(extra);
      const p = SubscribeParams.safeParse(raw);
      if (!p.success) throw invalid('Parámetros de suscripción inválidos');
      const { name, delivery } = p.data;
      const args = p.data.arguments ?? {};
      if (name !== EVENT_NAME) throw invalid(`Evento desconocido: ${name}`);
      if (delivery.mode !== 'webhook') throw invalid('Solo se admite delivery.mode = webhook');
      let u: URL;
      try { u = new URL(delivery.url); } catch { throw invalid('URL de callback inválida'); }
      if (u.protocol !== 'https:') throw invalid('Solo se aceptan callbacks https');
      if (!decodeSecret(delivery.secret)) throw invalid('Secreto inválido: debe ser whsec_ + base64 de 24 a 64 bytes');
      const ttl = p.data.ttlMs;
      const refreshBefore = ttl === null ? null
        : new Date(Date.now() + (ttl === undefined ? DEFAULT_TTL_MS : Math.max(MIN_TTL_MS, Math.min(ttl, MAX_TTL_MS)))).toISOString();

      const id = subscriptionId(principal, u.href, name, args);
      const prev = readAll(store)[id];
      const now = new Date().toISOString();
      const verificadaMs = prev?.verificadaEn ? Date.parse(prev.verificadaEn) : NaN;
      const enCache = !!prev && prev.estado === 'activa' && safeEqual(prev.secret, delivery.secret)
        && Number.isFinite(verificadaMs) && Date.now() - verificadaMs < VERIFY_CACHE_MS;
      if (!enCache) await verifyCallback(u.href, delivery.secret, id);
      saveSub(store, {
        id, principal, name, arguments: args, url: u.href, secret: delivery.secret, cursor: null,
        refreshBefore, estado: 'activa', creadaEn: prev?.creadaEn ?? now, actualizadaEn: now,
        verificadaEn: enCache ? prev!.verificadaEn : now,
      });
      logEvent('events_subscribe', { ...base, id, refreshBefore, renovada: !!prev, verificacion: enCache ? 'cache' : 'challenge', resultado: 'activa' });
      return { id, refreshBefore, cursor: null, truncated: false };
    } catch (e) {
      logEvent('events_subscribe', { ...base, resultado: 'rechazado', code: (e as any)?.code, motivo: (e as any)?.message, reason: (e as any)?.data?.reason });
      throw e;
    }
  });

  server.server.setRequestHandler(z.object({ method: z.literal('events/unsubscribe'), params: anyParams }), async (req, extra) => {
    const raw = (req.params ?? {}) as any;
    const principal = principalOf(extra);
    const p = UnsubscribeParams.safeParse(raw);
    if (!p.success) {
      logEvent('events_unsubscribe', { host: hostOf(raw?.delivery?.url), principal, resultado: 'rechazado' });
      throw invalid('Parámetros de baja inválidos');
    }
    let href = p.data.delivery.url;
    try { href = new URL(href).href; } catch { /* se compara tal cual */ }
    const id = subscriptionId(principal, href, p.data.name, p.data.arguments ?? {});
    const borrada = deleteSub(store, id);
    logEvent('events_unsubscribe', { host: hostOf(href), principal, id, borrada });
    return {};
  });
}

/** Conteo de suscripciones activas vigentes y activas vencidas (refreshBefore pasado). */
export function countSubscriptions(store: SpikeStore, name: string = EVENT_NAME, now = Date.now()): { activas: number; expiradas: number } {
  const subs = listSubscriptions(store).filter(s => s.name === name && s.estado === 'activa');
  const activas = subs.filter(s => s.refreshBefore === null || Date.parse(s.refreshBefore) > now).length;
  return { activas, expiradas: subs.length - activas };
}

// ── emisión ────────────────────────────────────────────────────────────────
/** Entrega un evento a cada suscripción activa y vigente. Sin reintentos (spike). 410 termina la suscripción. */
export async function emit(store: SpikeStore, name: typeof EVENT_NAME, data: object): Promise<DeliveryResult[]> {
  const now = Date.now();
  const subs = listSubscriptions(store).filter(s => s.name === name && s.estado === 'activa');
  const vigentes = subs.filter(s => s.refreshBefore === null || Date.parse(s.refreshBefore) > now);
  for (const s of subs) if (!vigentes.includes(s)) logEvent('events_expirada', { subscriptionId: s.id, host: hostOf(s.url), refreshBefore: s.refreshBefore });

  return Promise.all(vigentes.map(async (s): Promise<DeliveryResult> => {
    const eventId = `evt_${crypto.randomUUID()}`;
    const body = JSON.stringify({ eventId, name, timestamp: new Date().toISOString(), data, cursor: null });
    const r = await signedPost(s.url, s.secret, s.id, eventId, body);
    const ok = is2xx(r.status);
    if (r.status === 410) {
      const cur = readAll(store)[s.id];
      if (cur) saveSub(store, { ...cur, estado: 'terminada', motivoFin: 'callback_410', actualizadaEn: new Date().toISOString() });
    }
    const host = hostOf(s.url) ?? '';
    logEvent('events_entrega', {
      subscriptionId: s.id, host, eventId, status: r.status, ok, latencyMs: r.latencyMs,
      responseHeaders: r.headers, cuerpo: r.cuerpo, error: r.error ?? (r.status >= 300 && r.status < 400 ? 'redirect' : undefined),
      terminada: r.status === 410 || undefined,
    });
    return { subscriptionId: s.id, host, eventId, status: r.status, ok, latencyMs: r.latencyMs, ...(r.error ? { error: r.error } : {}) };
  }));
}
