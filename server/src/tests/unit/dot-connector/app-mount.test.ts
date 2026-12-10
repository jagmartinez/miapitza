import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import request from 'supertest';
import type { Express } from 'express';

const ENV_KEYS = [
    'DOT_CONNECTOR_ENABLED',
    'PUBLIC_BASE_URL',
    'DOT_CONNECTOR_ENC_KEY',
    'DOT_REDIRECT_URI_ALLOWLIST',
    'DOT_CIMD_HOST_ALLOWLIST',
    'CLIENT_URL',
] as const;
const saved: Record<string, string | undefined> = {};

interface Loaded {
    app: Express;
    prisma: any;
    dotConnector: { stop(): void } | null;
}

function loadApp(env: Record<string, string>): Loaded {
    for (const [k, v] of Object.entries(env)) process.env[k] = v;
    let loaded!: Loaded;
    jest.isolateModules(() => {
        const mod = require('../../../app');
        loaded = { app: mod.default, prisma: require('../../../utils/prisma').default, dotConnector: mod.dotConnector ?? null };
    });
    return loaded;
}

const ON = {
    DOT_CONNECTOR_ENABLED: 'true',
    PUBLIC_BASE_URL: 'https://dot.test',
    DOT_CONNECTOR_ENC_KEY: Buffer.alloc(32, 9).toString('base64'),
    DOT_REDIRECT_URI_ALLOWLIST: 'https://chatgpt.com/connector/oauth/cb',
    DOT_CIMD_HOST_ALLOWLIST: '',
    CLIENT_URL: 'http://localhost:5173',
};

// Cada prueba carga la app completa en un registro de módulos aislado: lento con la suite en paralelo.
jest.setTimeout(30_000);

describe('montaje del conector en app.ts', () => {
    let logs: string[];
    let handle: { stop(): void } | null = null;

    beforeEach(() => {
        for (const k of ENV_KEYS) saved[k] = process.env[k];
        logs = [];
        jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
        handle?.stop();
        handle = null;
        for (const k of ENV_KEYS) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
    });

    function on(): Loaded {
        const l = loadApp(ON);
        handle = l.dotConnector;
        return l;
    }

    it('consent POST con Origin propio no pasa por el CORS de /api', async () => {
        const { app, prisma } = on();
        const find = jest.spyOn(prisma.oAuthAuthorizationRequest, 'findUnique').mockResolvedValue(null as never);
        const r = await request(app)
            .post('/authorize/consent')
            .set('Origin', 'https://dot.test')
            .type('form')
            .send({ req: 'r'.repeat(43), csrf: 'c'.repeat(43), usuario: 'u', password: 'p' });
        expect(r.status).not.toBe(500);
        // Llegó al manejador del consentimiento (origen aceptado, solicitud no encontrada).
        expect(r.status).toBe(400);
        expect(find).toHaveBeenCalledTimes(1);
        expect(r.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('el límite de 4 KB del consentimiento aplica (el parser global de 1 MB no corre antes)', async () => {
        const { app } = on();
        const r = await request(app)
            .post('/authorize/consent')
            .set('Origin', 'https://dot.test')
            .type('form')
            .send({ req: 'r', csrf: 'c', usuario: 'u', password: 'x'.repeat(6000) });
        expect(r.status).toBe(413);
        expect(r.text).not.toMatch(/at .+\.(js|ts):\d+/);
    });

    it('preflight OPTIONS /mcp desde http://localhost:6274 → 204 y ACAO *', async () => {
        const { app } = on();
        const r = await request(app)
            .options('/mcp')
            .set('Origin', 'http://localhost:6274')
            .set('Access-Control-Request-Method', 'POST')
            .set('Access-Control-Request-Headers', 'authorization, content-type, mcp-protocol-version');
        expect(r.status).toBe(204);
        expect(r.headers['access-control-allow-origin']).toBe('*');
        expect(r.headers['access-control-allow-credentials']).toBeUndefined();
        expect(r.headers['access-control-allow-headers']).toBe('authorization, content-type, mcp-protocol-version, last-event-id');
    });

    it('401 de /mcp con Origin ajeno lleva ACAO * y expone www-authenticate', async () => {
        const { app } = on();
        const r = await request(app).post('/mcp').set('Origin', 'https://evil.test').send({});
        expect(r.status).toBe(401);
        expect(r.headers['access-control-allow-origin']).toBe('*');
        expect(r.headers['access-control-expose-headers']).toMatch(/www-authenticate/i);
        expect(r.headers['www-authenticate']).toContain('resource_metadata="https://dot.test/.well-known/oauth-protected-resource/mcp"');
    });

    it.each(['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp'])(
        '%s con Origin ajeno → 200 y ACAO * (no pasa por el CORS de /api)',
        async path => {
            const { app } = on();
            const r = await request(app).get(path).set('Origin', 'https://evil.test');
            expect(r.status).toBe(200);
            expect(r.headers['access-control-allow-origin']).toBe('*');
            expect(r.headers['access-control-allow-credentials']).toBeUndefined();
        },
    );

    it('helmet no pisa los headers de /authorize (CSP del consentimiento, Referrer-Policy same-origin)', async () => {
        const { app } = on();
        const r = await request(app).get('/authorize');
        expect(r.headers['content-security-policy']).toBe(
            "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com; frame-ancestors 'none'; base-uri 'none'",
        );
        // Con no-referrer (default de helmet) el POST del formulario llevaría `Origin: null`.
        expect(r.headers['referrer-policy']).toBe('same-origin');
        expect(r.headers['x-frame-options']).toBe('DENY');
        expect(r.headers['cache-control']).toBe('no-store');
        // ChatGPT abre el login en una ventana emergente: se conserva window.opener.
        expect(r.headers['cross-origin-opener-policy']).toBe('unsafe-none');
    });

    it('/api/health con Origin ajeno sigue sin ACAO; /api/dot-connector pasa por auth y CSRF de /api', async () => {
        const { app } = on();
        const r = await request(app).get('/api/health').set('Origin', 'https://evil.test');
        expect(r.headers['access-control-allow-origin']).toBeUndefined();
        const ok = await request(app).get('/api/health').set('Origin', 'http://localhost:5173');
        expect(ok.status).toBe(200);
        expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
        expect(ok.headers['access-control-allow-credentials']).toBe('true');
        // El router del conector no toca rutas ajenas (sin línea de log dot).
        expect(logs.some(l => l.includes('"scope":"dot"'))).toBe(false);

        // API web del conector: sin sesión → 401; POST sin token CSRF → 403 del CSRF de /api.
        expect((await request(app).get('/api/dot-connector/status')).status).toBe(401);
        for (const path of ['/api/dot-connector/revoke', '/api/dot-connector/pre-authorizations']) {
            const r2 = await request(app).post(path).set('Cookie', 'token=x').send({});
            expect(r2.status).toBe(403);
            expect(r2.body.message).toBe('CSRF token inválido');
        }
    });

    it('apagado → /mcp y /.well-known/oauth-authorization-server dan 404; /api/dot-connector montado sin cargar el resto del conector', async () => {
        const NO_CARGAR = ['repo', 'consent', 'maintenance', 'config', 'index', 'eligibility'];
        let loaded!: Loaded;
        jest.isolateModules(() => {
            for (const [k, v] of Object.entries({ ...ON, DOT_CONNECTOR_ENABLED: 'false' })) process.env[k] = v;
            for (const m of NO_CARGAR) jest.doMock(`../../../dot-connector/${m}`, () => { throw new Error(`no debe cargarse: ${m}`); });
            const mod = require('../../../app');
            loaded = { app: mod.default, prisma: null, dotConnector: mod.dotConnector ?? null };
        });
        for (const m of NO_CARGAR) jest.dontMock(`../../../dot-connector/${m}`);
        const { app, dotConnector } = loaded;
        expect(dotConnector).toBeNull();
        expect((await request(app).get('/api/dot-connector/status')).status).toBe(401);
        expect((await request(app).post('/mcp').send({})).status).toBe(404);
        expect((await request(app).get('/.well-known/oauth-authorization-server')).status).toBe(404);
        expect((await request(app).options('/mcp').set('Origin', 'http://localhost:6274')).headers['access-control-allow-origin']).toBeUndefined();
    });

    let soltarVigilados: () => void = () => undefined;
    afterEach(() => { soltarVigilados(); soltarVigilados = () => undefined; });

    /** Carga la app apagada con `emit` y los detectores vigilados: anota quién los carga y devuelve la fachada de ganchos. */
    function cargarApagadoVigilado(): { cargados: string[]; ganchos: typeof import('../../../dot-connector/novedades/ganchos'); app: Express } {
        const VIGILADOS = ['novedades/emit', 'novedades/detectores'];
        const cargados: string[] = [];
        let app!: Express;
        let ganchos!: typeof import('../../../dot-connector/novedades/ganchos');
        jest.isolateModules(() => {
            for (const [k, v] of Object.entries({ ...ON, DOT_CONNECTOR_ENABLED: 'false' })) process.env[k] = v;
            for (const m of VIGILADOS) jest.doMock(`../../../dot-connector/${m}`, () => { cargados.push(m); return {}; });
            app = require('../../../app').default;
            ganchos = require('../../../dot-connector/novedades/ganchos');
        });
        // Los mocks siguen activos: los ganchos cargan `emit` tarde (en `setImmediate`), fuera del registro aislado.
        soltarVigilados = () => { for (const m of VIGILADOS) jest.dontMock(`../../../dot-connector/${m}`); };
        return { cargados, ganchos, app };
    }

    it('apagado: cargar app y llamar los tres ganchos no carga emit ni los detectores', async () => {
        const { cargados, ganchos } = cargarApagadoVigilado();
        ganchos.dotNovedades.solicitudRh(1, 'HORAS_EXTRA', 1);
        ganchos.dotNovedades.cajaDescuadrada(1, 1, { diferencia: -100, tolerancia: 10, forzado: true });
        ganchos.dotNovedades.clienteInconforme(1, 1, 1, 2);
        await new Promise<void>((r) => setImmediate(r));
        await ganchos.esperarNovedadesPendientes();
        expect(cargados).toEqual([]);
    });

    it('apagado: esperarNovedadesPendientes(2000) resuelve al instante y no carga emit', async () => {
        const { cargados, ganchos } = cargarApagadoVigilado();
        const t0 = Date.now();
        await ganchos.esperarNovedadesPendientes(2000);
        expect(Date.now() - t0).toBeLessThan(500);
        expect(cargados).toEqual([]);
    });

    it('DOT_CONNECTOR_ENABLED=TRUE o 1 enciende el conector (mismo criterio que la validación del entorno)', async () => {
        for (const on of ['TRUE', '1']) {
            const { app, dotConnector } = loadApp({ ...ON, DOT_CONNECTOR_ENABLED: on });
            handle = dotConnector;
            expect(dotConnector).not.toBeNull();
            expect((await request(app).get('/.well-known/oauth-authorization-server')).status).toBe(200);
            handle?.stop();
            handle = null;
        }
        const off = loadApp({ ...ON, DOT_CONNECTOR_ENABLED: '0' });
        expect(off.dotConnector).toBeNull();
    }, 90_000); // Carga la app completa tres veces.

    it('apagado no carga la configuración (sin variables del conector no falla)', async () => {
        const { app, dotConnector } = loadApp({ DOT_CONNECTOR_ENABLED: 'false', PUBLIC_BASE_URL: '', DOT_CONNECTOR_ENC_KEY: '' });
        expect(dotConnector).toBeNull();
        expect((await request(app).get('/health')).status).toBe(200);
    });
});
