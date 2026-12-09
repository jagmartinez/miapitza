import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { pinnedLookup, readCappedStream, safeFetchText, type LookupFn } from '../../../dot-connector/net/safe-fetch';

const URL_OK = 'https://chatgpt.com/oauth/client.json';
const PUBLIC_IP = [{ address: '104.18.32.47', family: 4 }];

type FakeRes = { status: number; headers?: Record<string, string>; body?: string[] } | 'never';

let captured: Array<Record<string, any>>;
let destroyed: number;

function fakeHttps(res: FakeRes) {
    jest.spyOn(https, 'request').mockImplementation(((options: Record<string, any>, cb: (r: any) => void) => {
        captured.push(options);
        const req: any = new EventEmitter();
        req.destroy = (err?: Error) => {
            destroyed += 1;
            if (err) process.nextTick(() => req.emit('error', err));
            return req;
        };
        req.end = () => {
            if (res === 'never') return req;
            process.nextTick(() => {
                const stream: any = Readable.from((res.body ?? []).map(s => Buffer.from(s)));
                stream.statusCode = res.status;
                stream.headers = res.headers ?? {};
                cb(stream);
            });
            return req;
        };
        return req;
    }) as never);
}

const okLookup: LookupFn = async () => PUBLIC_IP;

beforeEach(() => {
    captured = [];
    destroyed = 0;
});

describe('safeFetchText', () => {
    it('host fuera de la lista → host_no_permitido sin llamar lookup', async () => {
        const lookup = jest.fn(async () => PUBLIC_IP);
        await expect(
            safeFetchText('https://evil.example/x.json', { allowHosts: ['chatgpt.com'], timeoutMs: 1000, maxBytes: 5120, lookup }),
        ).rejects.toThrow('host_no_permitido');
        expect(lookup).not.toHaveBeenCalled();
    });

    it.each([
        ['http://chatgpt.com/x.json'],
        ['https://chatgpt.com:8443/x.json'],
        ['https://u:p@chatgpt.com/x.json'],
        ['no es url'],
    ])('URL no https/443 → host_no_permitido (%s)', async url => {
        const lookup = jest.fn(async () => PUBLIC_IP);
        await expect(
            safeFetchText(url, { allowHosts: ['chatgpt.com'], timeoutMs: 1000, maxBytes: 5120, lookup }),
        ).rejects.toThrow('host_no_permitido');
        expect(lookup).not.toHaveBeenCalled();
    });

    it('lookup a 10.0.0.5 → ip_bloqueada', async () => {
        fakeHttps({ status: 200, body: ['{}'] });
        const lookup = jest.fn(async () => [{ address: '10.0.0.5', family: 4 }]);
        await expect(
            safeFetchText(URL_OK, { allowHosts: ['chatgpt.com'], timeoutMs: 1000, maxBytes: 5120, lookup }),
        ).rejects.toThrow('ip_bloqueada');
        expect(https.request).not.toHaveBeenCalled();
    });

    it('cualquier IP bloqueada entre varias aborta', async () => {
        fakeHttps({ status: 200, body: ['{}'] });
        const lookup = jest.fn(async () => [...PUBLIC_IP, { address: '::1', family: 6 }]);
        await expect(
            safeFetchText(URL_OK, { allowHosts: ['chatgpt.com'], timeoutMs: 1000, maxBytes: 5120, lookup }),
        ).rejects.toThrow('ip_bloqueada');
        expect(https.request).not.toHaveBeenCalled();
    });

    it('fija la IP resuelta, servername = host, sin agente compartido', async () => {
        fakeHttps({ status: 200, body: ['{"a":', '1}'] });
        const text = await safeFetchText(URL_OK, { allowHosts: ['chatgpt.com'], timeoutMs: 1000, maxBytes: 5120, lookup: okLookup });
        expect(text).toBe('{"a":1}');
        expect(captured).toHaveLength(1);
        const opts = captured[0];
        expect(opts.servername).toBe('chatgpt.com');
        expect(opts.host).toBe('chatgpt.com');
        expect(opts.port).toBe(443);
        expect(opts.path).toBe('/oauth/client.json');
        expect(opts.agent).toBe(false);
        expect(opts.method).toBe('GET');
        await new Promise<void>((resolve, reject) => {
            opts.lookup('cualquier-host', {}, (err: Error | null, address: string, family: number) => {
                try {
                    expect(err).toBeNull();
                    expect(address).toBe('104.18.32.47');
                    expect(family).toBe(4);
                    resolve();
                } catch (e) { reject(e); }
            });
        });
    });

    it('redirección 3xx → redireccion', async () => {
        fakeHttps({ status: 302, headers: { location: 'https://169.254.169.254/' } });
        await expect(
            safeFetchText(URL_OK, { allowHosts: ['chatgpt.com'], timeoutMs: 1000, maxBytes: 5120, lookup: okLookup }),
        ).rejects.toThrow('redireccion');
    });

    it('no-2xx → http_<n>', async () => {
        fakeHttps({ status: 500, body: ['x'] });
        await expect(
            safeFetchText(URL_OK, { allowHosts: ['chatgpt.com'], timeoutMs: 1000, maxBytes: 5120, lookup: okLookup }),
        ).rejects.toThrow('http_500');
    });

    it('content-length mayor al máximo → demasiado_grande', async () => {
        fakeHttps({ status: 200, headers: { 'content-length': '6000' }, body: ['x'] });
        await expect(
            safeFetchText(URL_OK, { allowHosts: ['chatgpt.com'], timeoutMs: 1000, maxBytes: 5120, lookup: okLookup }),
        ).rejects.toThrow('demasiado_grande');
    });

    it('cuerpo mayor al máximo → demasiado_grande', async () => {
        fakeHttps({ status: 200, body: ['a'.repeat(3000), 'b'.repeat(3000)] });
        await expect(
            safeFetchText(URL_OK, { allowHosts: ['chatgpt.com'], timeoutMs: 1000, maxBytes: 5120, lookup: okLookup }),
        ).rejects.toThrow('demasiado_grande');
    });

    it('sin respuesta → tiempo_agotado y destruye la petición', async () => {
        fakeHttps('never');
        await expect(
            safeFetchText(URL_OK, { allowHosts: ['chatgpt.com'], timeoutMs: 30, maxBytes: 5120, lookup: okLookup }),
        ).rejects.toThrow('tiempo_agotado');
        expect(destroyed).toBeGreaterThan(0);
    });

    it('DNS lento también cuenta para el tiempo límite', async () => {
        const lookup = jest.fn(() => new Promise<Array<{ address: string; family: number }>>(() => undefined));
        await expect(
            safeFetchText(URL_OK, { allowHosts: ['chatgpt.com'], timeoutMs: 30, maxBytes: 5120, lookup }),
        ).rejects.toThrow('tiempo_agotado');
    });
});

describe('pinnedLookup', () => {
    it('responde con forma simple y con forma all:true', async () => {
        const fn = pinnedLookup('2606:4700::1', 6);
        const simple = await new Promise<unknown[]>(resolve =>
            fn('x', {}, (...args: unknown[]) => resolve(args)));
        expect(simple).toEqual([null, '2606:4700::1', 6]);
        const all = await new Promise<unknown[]>(resolve =>
            fn('x', { all: true }, (...args: unknown[]) => resolve(args)));
        expect(all).toEqual([null, [{ address: '2606:4700::1', family: 6 }]]);
    });
});

describe('readCappedStream', () => {
    it('readCappedStream con 6000 bytes y máximo 5120 → demasiado_grande', async () => {
        const s = Readable.from([Buffer.alloc(3000, 97), Buffer.alloc(3000, 98)]);
        await expect(readCappedStream(s, 5120)).rejects.toThrow('demasiado_grande');
    });

    it('lee hasta el máximo exacto', async () => {
        const s = Readable.from([Buffer.alloc(5000, 97), Buffer.from('ñ')]);
        const text = await readCappedStream(s, 5120);
        expect(text.endsWith('ñ')).toBe(true);
        expect(Buffer.byteLength(text)).toBe(5002);
    });
});
