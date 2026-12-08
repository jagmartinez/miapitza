import crypto from 'node:crypto';
import type { Request, Response, Router } from 'express';
import express from 'express';
import { SpikeStore } from './store';
import { logEvent } from './request-log';

export const CONFIRM_TTL_MS = 24 * 3600_000;
const KEY = 'confirmations';

interface ConfirmRec {
  summary: string;
  creadaEn: string;
  expira: number;
  estado: 'pendiente' | 'confirmada' | 'cancelada';
  decididaEn?: string;
  userAgent?: string;
}

const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Crea una confirmación pendiente (24 h). El token solo vive en el enlace; se guarda su hash. */
export function createConfirmation(store: SpikeStore, summary: string, baseUrl = ''): { token: string; url: string } {
  const token = crypto.randomBytes(32).toString('base64url');
  const rec: ConfirmRec = { summary, creadaEn: new Date(Date.now()).toISOString(), expira: Date.now() + CONFIRM_TTL_MS, estado: 'pendiente' };
  const now = Date.now();
  const vivas = Object.fromEntries(Object.entries(store.get<Record<string, ConfirmRec>>(KEY) ?? {}).filter(([, r]) => r.expira >= now));
  store.set(KEY, { ...vivas, [sha(token)]: rec });
  logEvent('confirmacion_creada', { ref: sha(token).slice(0, 12), summary });
  return { token, url: `${baseUrl}/confirmar/${token}` };
}

function page(res: Response, status: number, title: string, body: string): void {
  res.status(status).set({
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  }).send(
    `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>` +
    `<body style="font-family:sans-serif;max-width:24rem;margin:3rem auto;padding:0 1rem"><h1>${esc(title)}</h1>${body}</body></html>`
  );
}

function lookup(store: SpikeStore, req: Request, res: Response): { h: string; rec: ConfirmRec } | undefined {
  const token = String(req.params.token ?? '');
  const h = sha(token);
  const rec = store.get<Record<string, ConfirmRec>>(KEY)?.[h];
  if (!rec) { page(res, 404, 'Enlace no válido', '<p>Este enlace no existe.</p>'); return undefined; }
  if (rec.estado !== 'pendiente') { page(res, 410, 'Enlace ya usado', `<p>Esta solicitud ya fue ${rec.estado}.</p>`); return undefined; }
  if (rec.expira < Date.now()) { page(res, 410, 'Enlace vencido', '<p>Este enlace venció. Pide la decisión de nuevo.</p>'); return undefined; }
  return { h, rec };
}

export function confirmRouter(store: SpikeStore): Router {
  const r = express.Router();

  // GET no consume: las vistas previas de los mensajeros abren el enlace antes que la persona.
  r.get('/confirmar/:token', (req, res) => {
    const found = lookup(store, req, res);
    if (!found) return;
    logEvent('confirmacion_vista', { ref: found.h.slice(0, 12), userAgent: req.get('user-agent') });
    page(res, 200, 'Confirmar decisión',
      `<p>${esc(found.rec.summary)}</p>` +
      `<form method="post"><button type="submit" name="accion" value="confirmar">Confirmar</button> ` +
      `<button type="submit" name="accion" value="cancelar">Cancelar</button></form>`);
  });

  r.post('/confirmar/:token', (req, res) => {
    const found = lookup(store, req, res);
    if (!found) return;
    const accion = req.body?.accion;
    if (accion !== 'confirmar' && accion !== 'cancelar') { page(res, 400, 'Acción no válida', '<p>Usa los botones Confirmar o Cancelar.</p>'); return; }
    const rec: ConfirmRec = { ...found.rec, estado: accion === 'confirmar' ? 'confirmada' : 'cancelada', decididaEn: new Date(Date.now()).toISOString(), userAgent: req.get('user-agent') };
    store.set(KEY, { ...(store.get<Record<string, ConfirmRec>>(KEY) ?? {}), [found.h]: rec });
    logEvent('confirmacion_decidida', { ref: found.h.slice(0, 12), estado: rec.estado, decididaEn: rec.decididaEn, userAgent: rec.userAgent });
    page(res, 200, rec.estado === 'confirmada' ? 'Decisión confirmada' : 'Decisión cancelada',
      rec.estado === 'confirmada' ? '<p>Listo. Quedó confirmada (prueba, no se aplicó nada real).</p>' : '<p>Listo. No se hizo ningún cambio.</p>');
  });
  return r;
}
