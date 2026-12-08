import crypto from 'node:crypto';

/** Decodifica un secreto `whsec_<base64>`; devuelve undefined si no es válido (24–64 bytes según el doc). */
export function decodeSecret(secret: string): Buffer | undefined {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_')) return undefined;
  const b64 = secret.slice('whsec_'.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return undefined;
  const key = Buffer.from(b64, 'base64');
  return key.length >= 24 && key.length <= 64 ? key : undefined;
}

/** Firma Standard Webhooks: HMAC-SHA256 sobre `${msgId}.${timestampSec}.${body}`, base64, prefijo `v1,`. */
export function signWebhook(secret: string, msgId: string, timestampSec: number, body: string): string {
  const key = decodeSecret(secret);
  if (!key) throw new Error('Secreto de webhook inválido');
  const mac = crypto.createHmac('sha256', key).update(`${msgId}.${timestampSec}.${body}`).digest('base64');
  return `v1,${mac}`;
}
