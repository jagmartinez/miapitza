import crypto from 'node:crypto';
import type { DotConfig } from './config';

type KeyConfig = Pick<DotConfig, 'encKey' | 'encKeyVersion'>;

export function sha256Hex(s: string): string {
    return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Token opaco de 256 bits en base64url (43 caracteres). */
export function newOpaqueToken(): string {
    return crypto.randomBytes(32).toString('base64url');
}

/** AES-256-GCM. Formato `v{n}.{iv}.{tag}.{ct}` (base64url). */
export function encryptSecret(plain: string, cfg: KeyConfig): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', cfg.encKey, iv);
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v${cfg.encKeyVersion}.${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
}

export function decryptSecret(enc: string, cfg: KeyConfig): string {
    const parts = enc.split('.');
    if (parts.length !== 4) throw new Error('Secreto cifrado con formato inválido');
    const [versionPart, ivPart, tagPart, ctPart] = parts;
    const match = /^v(\d+)$/.exec(versionPart);
    if (!match || Number(match[1]) !== cfg.encKeyVersion) {
        throw new Error('Secreto cifrado con una versión de clave desconocida');
    }
    const iv = Buffer.from(ivPart, 'base64url');
    const tag = Buffer.from(tagPart, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) throw new Error('Secreto cifrado con formato inválido');
    const decipher = crypto.createDecipheriv('aes-256-gcm', cfg.encKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(ctPart, 'base64url')), decipher.final()]).toString('utf8');
}
