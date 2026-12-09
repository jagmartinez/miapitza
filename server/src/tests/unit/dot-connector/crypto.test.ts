import { describe, expect, it } from '@jest/globals';
import { decryptSecret, encryptSecret, newOpaqueToken, sha256Hex } from '../../../dot-connector/crypto';

const cfg = { encKey: Buffer.alloc(32, 9), encKeyVersion: 1 };

describe('dot-connector crypto', () => {
    it('ida y vuelta', () => {
        const enc = encryptSecret('{"access":"a","refresh":"r"}', cfg);
        expect(enc).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
        expect(enc).not.toContain('access');
        expect(decryptSecret(enc, cfg)).toBe('{"access":"a","refresh":"r"}');
        expect(encryptSecret('x', cfg)).not.toBe(encryptSecret('x', cfg));
    });

    it('manipulado → lanza', () => {
        const enc = encryptSecret('secreto', cfg);
        const [v, iv, tag, ct] = enc.split('.');
        const flipped = Buffer.from(ct, 'base64url');
        flipped[0] ^= 1;
        expect(() => decryptSecret([v, iv, tag, flipped.toString('base64url')].join('.'), cfg)).toThrow();
        expect(() => decryptSecret(enc, { encKey: Buffer.alloc(32, 8), encKeyVersion: 1 })).toThrow();
        expect(() => decryptSecret('v1.abc', cfg)).toThrow();
    });

    it('versión desconocida → lanza /versión de clave/', () => {
        const enc = encryptSecret('secreto', cfg);
        expect(() => decryptSecret(enc, { ...cfg, encKeyVersion: 2 })).toThrow(/versión de clave/);
        expect(() => decryptSecret(enc.replace(/^v1/, 'vx'), cfg)).toThrow(/versión de clave/);
    });

    it('token de 43 chars base64url', () => {
        const t = newOpaqueToken();
        expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(newOpaqueToken()).not.toBe(t);
    });

    it('sha256Hex', () => {
        expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });
});
