import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { dotResponseLogger, logDot, redact } from '../../../dot-connector/log';

let lines: string[];

beforeEach(() => {
    lines = [];
    jest.spyOn(console, 'log').mockImplementation((line: unknown) => {
        lines.push(String(line));
    });
});

describe('redact', () => {
    it('redact cubre claves anidadas', () => {
        const input = {
            password: 'p1',
            nivel: {
                Code: 'c1',
                code_verifier: 'v1',
                lista: [{ refresh_token: 'r1', access_token: 'a1' }, { client_secret: 's1' }],
                profundo: { token: 't1', csrf: 'x1', codigo: '123456', secret: 'z1', normal: 'visible' },
            },
        };
        const out = JSON.stringify(redact(input));
        for (const secret of ['p1', 'c1', 'v1', 'r1', 'a1', 's1', 't1', 'x1', '123456', 'z1']) {
            expect(out).not.toContain(`"${secret}"`);
        }
        expect(out).toContain('visible');
        expect(out).toContain('[REDACTED]');
    });

    it('no revienta con ciclos', () => {
        const a: Record<string, unknown> = { nombre: 'a' };
        a.self = a;
        expect(() => JSON.stringify(redact(a))).not.toThrow();
    });

    it('un objeto compartido sin ciclo se muestra completo', () => {
        const shared = { nombre: 'x', token: 't' };
        expect(redact({ a: shared, b: shared })).toEqual({
            a: { nombre: 'x', token: '[REDACTED]' },
            b: { nombre: 'x', token: '[REDACTED]' },
        });
    });
});

describe('logDot', () => {
    it('una línea JSON con evento y datos redactados', () => {
        logDot('prueba', { client_id: 'c', token: 'nunca' });
        expect(lines).toHaveLength(1);
        const parsed = JSON.parse(lines[0]);
        expect(parsed.event).toBe('prueba');
        expect(parsed.client_id).toBe('c');
        expect(lines[0]).not.toContain('nunca');
    });
});

describe('dotResponseLogger', () => {
    it('dotResponseLogger no imprime Location ni Authorization', () => {
        const req: any = {
            method: 'GET',
            originalUrl: '/authorize?code=SECRETO-Q&state=s',
            headers: { authorization: 'Bearer SECRETO-A', cookie: 'sid=SECRETO-C' },
            body: { password: 'SECRETO-B' },
        };
        const res: any = new EventEmitter();
        const headers: Record<string, string> = {
            location: 'https://chatgpt.com/connector/oauth/cb?code=SECRETO-L',
            'www-authenticate': 'Bearer error="invalid_token"',
        };
        res.statusCode = 302;
        res.writableFinished = true;
        res.getHeader = (name: string) => headers[name.toLowerCase()];
        res.getHeaders = () => headers;
        const next = jest.fn();
        dotResponseLogger(req, res, next);
        expect(next).toHaveBeenCalledTimes(1);
        res.emit('finish');
        res.emit('close');
        expect(lines).toHaveLength(1);
        const out = lines[0];
        expect(out).not.toMatch(/SECRETO/);
        expect(out.toLowerCase()).not.toContain('location');
        expect(out.toLowerCase()).not.toContain('authorization');
        const parsed = JSON.parse(out);
        expect(parsed).toMatchObject({ event: 'respuesta', method: 'GET', path: '/authorize', status: 302 });
        expect(parsed.wwwAuthenticate).toBe('Bearer error="invalid_token"');
    });
});
