import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';

let currentUser: Record<string, unknown> | null = null;
jest.mock('../../../middlewares/auth', () => {
    const actual = jest.requireActual('../../../middlewares/auth') as Record<string, unknown>;
    return {
        ...actual,
        authMiddleware: (req: { user?: unknown }, res: { status(n: number): { json(b: unknown): void } }, next: () => void) => {
            if (!currentUser) {
                res.status(401).json({ success: false, message: 'Token no proporcionado' });
                return;
            }
            req.user = currentUser;
            next();
        },
    };
});
jest.mock('../../../services/auth-context.service', () => ({ buildAuthContext: jest.fn() }));

const prisma = require('../../../utils/prisma').default as any;
const authContext = require('../../../services/auth-context.service') as { buildAuthContext: jest.Mock };
const { buildDotWebRouter, MENSAJE_REVOCADO_SEGURIDAD, MENSAJE_INTENTOS_RECHAZADOS, MENSAJE_CANAL_CAIDO } =
    require('../../../dot-connector/web-routes') as typeof import('../../../dot-connector/web-routes');
const { errorHandler } = require('../../../middlewares/errorHandler') as typeof import('../../../middlewares/errorHandler');

const NOW = new Date('2026-12-09T18:00:00.000Z');
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const TZ = 'America/Mexico_City';
const COMPANY = 7;

const cfg = {
    publicBaseUrl: 'https://dot.test',
    resourceUrl: 'https://dot.test/mcp',
    publicOrigin: 'https://dot.test',
    webAppUrl: 'https://app.dot.test',
    redirectUriAllowlist: ['https://chatgpt.com/connector/oauth/cb'],
    cimdHostAllowlist: ['chatgpt.com'],
    encKey: Buffer.alloc(32, 1),
    encKeyVersion: 1,
    refreshGraceMs: 60_000,
};
const handle = { router: express.Router(), cfg, stop: () => undefined };

const user = (role: string, extra: Record<string, unknown> = {}) => ({
    userId: 11, companyId: COMPANY, role, roles: [role], permissions: [], timezone: TZ, ...extra,
});
const ADMIN = user('ADMIN');
const SUPER = user('SUPERADMIN');
const CAJERO = user('CAJERO');

function makeApp(on = true) {
    const app = express();
    app.use(express.json());
    app.use('/api/dot-connector', buildDotWebRouter(on ? (handle as any) : null, { now: () => NOW }));
    app.use(errorHandler);
    return app;
}

const grant = (over: Record<string, unknown> = {}) => ({
    id: 3, familyId: 'fam-activa', clientId: 'cli-1', userId: 11, companyId: COMPANY, scopes: ['dot:read'],
    resource: 'https://dot.test/mcp', authStamp: 'a'.repeat(64), revokedAt: null, revokedReason: null,
    lastUsedAt: ago(HOUR), createdAt: ago(3 * DAY), ...over,
});

interface DbState {
    active?: ReturnType<typeof grant> | null;
    lastRevoked?: ReturnType<typeof grant> | null;
    newerAfterRevoke?: number;
    rejectionsSince?: Array<{ id: number; kind: string; value: string; createdAt: Date }>;
    /** Última lectura de novedades del usuario de la conexión; por defecto reciente (hace 1 h). */
    lectura?: Date | null;
}

function mockDb(s: DbState = {}) {
    const grantFindFirst = jest.spyOn(prisma.oAuthGrant, 'findFirst').mockImplementation((async (args: any) => {
        if (args?.where?.revokedAt === null) return s.active ?? null;
        return s.lastRevoked ?? null;
    }) as never);
    const grantCount = jest.spyOn(prisma.oAuthGrant, 'count').mockResolvedValue((s.newerAfterRevoke ?? 0) as never);
    const userFind = jest.spyOn(prisma.user, 'findFirst').mockResolvedValue({ id: 11, name: 'Ana Admin' } as never);
    const clientFind = jest.spyOn(prisma.oAuthClient, 'findUnique').mockResolvedValue({
        id: 1, clientId: 'cli-1', kind: 'DCR', redirectUris: ['https://chatgpt.com/connector/oauth/cb'],
        clientName: '<script>no</script>', metadataFetchedAt: null, createdAt: ago(DAY), lastUsedAt: null,
    } as never);
    const rejFindFirst = jest.spyOn(prisma.dotRejectedAttempt, 'findFirst').mockImplementation((async () => {
        const rows = s.rejectionsSince ?? [];
        return rows.length > 0 ? rows[0] : null;
    }) as never);
    const lector = jest.spyOn(prisma.dotNovedadesLector, 'findUnique').mockImplementation((async () => {
        const l = s.lectura === undefined ? ago(HOUR) : s.lectura;
        return l === null ? null : { userId: 11, companyId: COMPANY, leidoEn: l, confirmadoEn: null };
    }) as never);
    return { grantFindFirst, grantCount, userFind, clientFind, rejFindFirst, lector };
}

/** Cliente de transacción simulado: el mismo prisma espiado, pero sin `$transaction` (como el real). */
const TX = new Proxy({}, {
    has: (_t, k) => k !== '$transaction' && k in prisma,
    get: (_t, k) => (k === '$transaction' ? undefined : prisma[k]),
});
function mockTx() {
    return jest.spyOn(prisma, '$transaction').mockImplementation((async (fn: (tx: unknown) => unknown) => fn(TX)) as never);
}

const savedTenancy = { mode: process.env.PLATFORM_TENANCY_MODE, company: process.env.PLATFORM_ADMIN_COMPANY_ID };

beforeEach(() => {
    currentUser = ADMIN;
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    // Modo de una sola empresa: el SUPERADMIN es el operador de la plataforma.
    process.env.PLATFORM_TENANCY_MODE = 'single';
    delete process.env.PLATFORM_ADMIN_COMPANY_ID;
});

afterAll(() => {
    for (const [k, v] of [['PLATFORM_TENANCY_MODE', savedTenancy.mode], ['PLATFORM_ADMIN_COMPANY_ID', savedTenancy.company]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

describe('GET /api/dot-connector/status', () => {
    it('status sin conexión → conexion null', async () => {
        const db = mockDb();
        const r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.status).toBe(200);
        expect(r.body).toEqual({
            habilitado: true,
            mcpUrl: 'https://dot.test/mcp',
            conexion: null,
            ultimaRevocacion: null,
            avisos: [],
            puedeVerRechazos: false,
        });
        // Aislamiento por empresa en cada consulta de familias.
        for (const call of db.grantFindFirst.mock.calls) expect((call[0] as any).where.companyId).toBe(COMPANY);
    });

    it('con conexión: datos exactos, cliente por host de la redirect URI y sin secretos', async () => {
        const db = mockDb({ active: grant() });
        const r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.status).toBe(200);
        expect(r.body.conexion).toEqual({
            conectadaEn: ago(3 * DAY).toISOString(),
            ultimaActividad: ago(HOUR).toISOString(),
            permisos: ['Leer informes y pendientes'],
            usuario: { id: 11, nombre: 'Ana Admin' },
            cliente: 'ChatGPT (chatgpt.com)',
            ultimaRevisionNovedades: ago(HOUR).toISOString(),
            venceEn: null,
            requiere2fa: false,
        });
        expect(Object.keys(r.body).sort()).toEqual(['avisos', 'conexion', 'habilitado', 'mcpUrl', 'puedeVerRechazos', 'ultimaRevocacion']);
        const raw = JSON.stringify(r.body);
        for (const secret of ['fam-activa', 'cli-1', 'a'.repeat(64), 'script']) expect(raw).not.toContain(secret);
        expect((db.userFind.mock.calls[0][0] as any).where).toEqual({ id: 11, companyId: COMPANY });
        // Conectada hace 3 días: sin aviso CONECTADO.
        expect(r.body.avisos).toEqual([]);
    });

    it('CONECTADO si la familia activa tiene menos de 24 h, con la fecha en la zona del usuario', async () => {
        mockDb({ active: grant({ createdAt: ago(2 * HOUR) }) });
        const r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos).toHaveLength(1);
        const aviso = r.body.avisos[0];
        expect(aviso.tipo).toBe('CONECTADO');
        expect(aviso.en).toBe(ago(2 * HOUR).toISOString());
        // 16:00 UTC = 10:00 en Ciudad de México.
        expect(aviso.mensaje).toBe('Se conectó ChatGPT el 09/12/2026 10:00. Si no fuiste tú, pulsa Revocar.');
    });

    it('avisos: REVOCADO_POR_SEGURIDAD tras SEGURIDAD; nada tras MANUAL', async () => {
        const revokedAt = ago(2 * DAY);
        mockDb({ lastRevoked: grant({ revokedAt, revokedReason: 'SEGURIDAD' }) });
        let r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.ultimaRevocacion).toEqual({ motivo: 'SEGURIDAD', en: revokedAt.toISOString() });
        expect(r.body.avisos).toEqual([{ tipo: 'REVOCADO_POR_SEGURIDAD', mensaje: MENSAJE_REVOCADO_SEGURIDAD, en: revokedAt.toISOString() }]);

        mockDb({ lastRevoked: grant({ revokedAt, revokedReason: 'MANUAL' }) });
        r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.ultimaRevocacion).toEqual({ motivo: 'MANUAL', en: revokedAt.toISOString() });
        expect(r.body.avisos).toEqual([]);
    });

    it('REUSO también avisa; no avisa con más de 7 días ni si hay una familia más nueva', async () => {
        mockDb({ lastRevoked: grant({ revokedAt: ago(DAY), revokedReason: 'REUSO' }) });
        let r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos.map((a: any) => a.tipo)).toEqual(['REVOCADO_POR_SEGURIDAD']);

        mockDb({ lastRevoked: grant({ revokedAt: ago(8 * DAY), revokedReason: 'SEGURIDAD' }) });
        r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos).toEqual([]);

        const db = mockDb({ lastRevoked: grant({ revokedAt: ago(DAY), revokedReason: 'SEGURIDAD' }), newerAfterRevoke: 1 });
        r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos).toEqual([]);
        expect((db.grantCount.mock.calls[0][0] as any).where).toEqual({ companyId: COMPANY, createdAt: { gt: ago(DAY) } });
    });

    it('permisos con \'Proponer decisiones…\' solo con el scope en la familia; venceEn de la familia', async () => {
        const vence = new Date(NOW.getTime() + 20 * DAY);
        mockDb({ active: grant({ scopes: ['dot:read', 'dot:hr.decide'], familyExpiresAt: vence }) });
        let r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.conexion.permisos).toEqual([
            'Leer informes y pendientes',
            'Proponer decisiones de horas extra y permisos',
        ]);
        expect(r.body.conexion.venceEn).toBe(vence.toISOString());

        mockDb({ active: grant({ scopes: ['dot:read'], familyExpiresAt: null }) });
        r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.conexion.permisos).toEqual(['Leer informes y pendientes']);
        expect(r.body.conexion.venceEn).toBeNull();
    });

    it('aviso CONEXION_VENCIDA tras VENCIDA, antes de CONECTADO; solo dentro de 7 días y sin familia más nueva', async () => {
        const revokedAt = ago(2 * HOUR);
        mockDb({
            active: grant({ createdAt: ago(HOUR) }),
            lastRevoked: grant({ revokedAt, revokedReason: 'VENCIDA' }),
            newerAfterRevoke: 0,
        });
        let r = await request(makeApp()).get('/api/dot-connector/status');
        // El mock permite las dos a la vez para fijar el orden (CONEXION_VENCIDA antes que CONECTADO).
        expect(r.body.avisos.map((a: any) => a.tipo)).toEqual(['CONEXION_VENCIDA', 'CONECTADO']);
        expect(r.body.avisos[0]).toEqual({
            tipo: 'CONEXION_VENCIDA',
            mensaje: 'La conexión del asistente con permiso para proponer decisiones venció a los 30 días. Conéctala de nuevo si quieres seguir usándola.',
            en: revokedAt.toISOString(),
        });

        // Con una familia más nueva, ya no avisa y CONECTADO va después de cualquier aviso previo.
        mockDb({ active: grant({ createdAt: ago(HOUR) }), lastRevoked: grant({ revokedAt, revokedReason: 'VENCIDA' }), newerAfterRevoke: 1 });
        r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos.map((a: any) => a.tipo)).toEqual(['CONECTADO']);

        mockDb({ lastRevoked: grant({ revokedAt: ago(8 * DAY), revokedReason: 'VENCIDA' }) });
        r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos).toEqual([]);
        expect(r.body.ultimaRevocacion.motivo).toBe('VENCIDA');
    });

    it('conexion.requiere2fa true solo con decisión y sin twoFactorEnabled; avisos nunca contiene SIN_2FA', async () => {
        const dec = grant({ scopes: ['dot:read', 'dot:hr.decide'], createdAt: ago(HOUR) });
        const spy = (twoFactorEnabled: boolean) => jest.spyOn(prisma.user, 'findFirst').mockResolvedValue({ id: 11, name: 'Ana Admin', twoFactorEnabled } as never);

        mockDb({ active: dec });
        spy(false);
        let r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.conexion.requiere2fa).toBe(true);
        expect(r.body.avisos.map((a: any) => a.tipo)).toEqual(['CONECTADO']);
        expect(JSON.stringify(r.body.avisos)).not.toContain('SIN_2FA');

        mockDb({ active: dec });
        spy(true);
        r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.conexion.requiere2fa).toBe(false);

        // Sin decisión, aunque no tenga 2FA, no se pide.
        mockDb({ active: grant() });
        spy(false);
        r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.conexion.requiere2fa).toBe(false);
    });

    it('INTENTOS_RECHAZADOS solo para SUPERADMIN', async () => {
        const rej = [{ id: 9, kind: 'REDIRECT_URI', value: 'https://evil.test/cb', createdAt: ago(HOUR) }];
        let db = mockDb({ rejectionsSince: rej });
        let r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos).toEqual([]);
        expect(db.rejFindFirst).not.toHaveBeenCalled();

        currentUser = SUPER;
        db = mockDb({ rejectionsSince: rej });
        r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos).toEqual([{ tipo: 'INTENTOS_RECHAZADOS', mensaje: MENSAJE_INTENTOS_RECHAZADOS, en: ago(HOUR).toISOString() }]);
        expect(JSON.stringify(r.body)).not.toContain('evil.test');
        expect((db.rejFindFirst.mock.calls[0][0] as any).where).toEqual({ createdAt: { gt: ago(DAY) } });
        expect(r.body.puedeVerRechazos).toBe(true);
    });

    it('multiempresa: SUPERADMIN de una empresa cliente no ve INTENTOS_RECHAZADOS; el operador de la plataforma sí', async () => {
        process.env.PLATFORM_TENANCY_MODE = 'multi';
        process.env.PLATFORM_ADMIN_COMPANY_ID = '999';
        const rej = [{ id: 9, kind: 'REDIRECT_URI', value: 'https://evil.test/cb', createdAt: ago(HOUR) }];
        currentUser = SUPER;
        let db = mockDb({ rejectionsSince: rej });
        let r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos).toEqual([]);
        expect(r.body.puedeVerRechazos).toBe(false);
        expect(db.rejFindFirst).not.toHaveBeenCalled();

        process.env.PLATFORM_ADMIN_COMPANY_ID = String(COMPANY);
        db = mockDb({ rejectionsSince: rej });
        r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos.map((a: any) => a.tipo)).toEqual(['INTENTOS_RECHAZADOS']);
        expect(r.body.puedeVerRechazos).toBe(true);
    });

    it('sin PLATFORM_TENANCY_MODE (configuración incompleta) nadie ve los rechazos; SUPERADMIN solo como rol secundario tampoco', async () => {
        delete process.env.PLATFORM_TENANCY_MODE;
        currentUser = SUPER;
        let db = mockDb({ rejectionsSince: [{ id: 9, kind: 'CLIENTE', value: 'x', createdAt: ago(HOUR) }] });
        let r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.puedeVerRechazos).toBe(false);
        expect(db.rejFindFirst).not.toHaveBeenCalled();

        process.env.PLATFORM_TENANCY_MODE = 'single';
        currentUser = user('ADMIN', { roles: ['ADMIN', 'SUPERADMIN'] });
        db = mockDb({ rejectionsSince: [{ id: 9, kind: 'CLIENTE', value: 'x', createdAt: ago(HOUR) }] });
        r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.puedeVerRechazos).toBe(false);
        expect(db.rejFindFirst).not.toHaveBeenCalled();
    });

    it('conexión de 25 h sin lecturas → CANAL_CAIDO, con el mensaje exacto y la fecha de la conexión', async () => {
        const db = mockDb({ active: grant({ createdAt: ago(25 * HOUR) }), lectura: null });
        const r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos).toEqual([{ tipo: 'CANAL_CAIDO', mensaje: MENSAJE_CANAL_CAIDO, en: ago(25 * HOUR).toISOString() }]);
        expect(MENSAJE_CANAL_CAIDO).toBe('El asistente IA no ha revisado novedades en 24 horas. Revisa en ChatGPT la tarea programada del dot.');
        expect(r.body.conexion.ultimaRevisionNovedades).toBeNull();
        expect((db.lector.mock.calls[0][0] as any).where).toEqual({ userId: 11 });
    });

    it('CANAL_CAIDO con una última lectura de hace más de 24 h; en = esa lectura', async () => {
        mockDb({ active: grant({ createdAt: ago(5 * DAY) }), lectura: ago(25 * HOUR) });
        const r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos).toEqual([{ tipo: 'CANAL_CAIDO', mensaje: MENSAJE_CANAL_CAIDO, en: ago(25 * HOUR).toISOString() }]);
        expect(r.body.conexion.ultimaRevisionNovedades).toBe(ago(25 * HOUR).toISOString());
    });

    it('lectura hace 2 h → sin aviso', async () => {
        mockDb({ active: grant({ createdAt: ago(5 * DAY) }), lectura: ago(2 * HOUR) });
        const r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos).toEqual([]);
        expect(r.body.conexion.ultimaRevisionNovedades).toBe(ago(2 * HOUR).toISOString());
    });

    it('conexión de 3 h sin lecturas → sin CANAL_CAIDO (solo CONECTADO)', async () => {
        mockDb({ active: grant({ createdAt: ago(3 * HOUR) }), lectura: null });
        const r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos.map((a: any) => a.tipo)).toEqual(['CONECTADO']);
    });

    it('sin conexión no hay CANAL_CAIDO ni se consulta al lector', async () => {
        const db = mockDb({ lectura: null });
        const r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos).toEqual([]);
        expect(db.lector).not.toHaveBeenCalled();
    });

    it('orden de avisos: REVOCADO_POR_SEGURIDAD, INTENTOS_RECHAZADOS, CONECTADO', async () => {
        currentUser = SUPER;
        // Familia revocada por seguridad y una activa reciente (creada antes de la revocación
        // de otra familia no es posible en la práctica; aquí se fuerza con newerAfterRevoke = 0).
        mockDb({
            active: grant({ createdAt: ago(3 * HOUR) }),
            lastRevoked: grant({ familyId: 'fam-vieja', revokedAt: ago(2 * HOUR), revokedReason: 'SEGURIDAD' }),
            newerAfterRevoke: 0,
            rejectionsSince: [{ id: 1, kind: 'CLIENTE', value: 'x', createdAt: ago(HOUR) }],
        });
        const r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos.map((a: any) => a.tipo)).toEqual(['REVOCADO_POR_SEGURIDAD', 'INTENTOS_RECHAZADOS', 'CONECTADO']);
    });

    it('orden de avisos: CONEXION_VENCIDA, CANAL_CAIDO, INTENTOS_RECHAZADOS (CONECTADO excluye a CANAL_CAIDO)', async () => {
        currentUser = SUPER;
        mockDb({
            active: grant({ createdAt: ago(2 * DAY) }),
            lastRevoked: grant({ familyId: 'fam-vieja', revokedAt: ago(3 * DAY), revokedReason: 'VENCIDA' }),
            newerAfterRevoke: 0,
            lectura: null,
            rejectionsSince: [{ id: 1, kind: 'CLIENTE', value: 'x', createdAt: ago(HOUR) }],
        });
        const r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos.map((a: any) => a.tipo)).toEqual(['CONEXION_VENCIDA', 'CANAL_CAIDO', 'INTENTOS_RECHAZADOS']);
        // El banner muestra avisos[0]: no lo desplaza ningún aviso nuevo.
        expect(r.body.avisos[0].tipo).toBe('CONEXION_VENCIDA');
    });

    it('orden de avisos: CONEXION_VENCIDA, INTENTOS_RECHAZADOS, CONECTADO', async () => {
        currentUser = SUPER;
        mockDb({
            active: grant({ createdAt: ago(HOUR) }),
            lastRevoked: grant({ familyId: 'fam-vieja', revokedAt: ago(2 * HOUR), revokedReason: 'VENCIDA' }),
            newerAfterRevoke: 0,
            rejectionsSince: [{ id: 1, kind: 'CLIENTE', value: 'x', createdAt: ago(HOUR) }],
        });
        const r = await request(makeApp()).get('/api/dot-connector/status');
        expect(r.body.avisos.map((a: any) => a.tipo)).toEqual(['CONEXION_VENCIDA', 'INTENTOS_RECHAZADOS', 'CONECTADO']);
    });

    it('roles: CAJERO → 403; sin sesión → 401', async () => {
        mockDb();
        currentUser = CAJERO;
        expect((await request(makeApp()).get('/api/dot-connector/status')).status).toBe(403);
        currentUser = null;
        expect((await request(makeApp()).get('/api/dot-connector/status')).status).toBe(401);
    });
});

describe('GET /api/dot-connector/rejected-attempts', () => {
    it('rejected-attempts da 403 a ADMIN; lineaEnv solo para chatgpt.com por https, el resto sospechoso', async () => {
        const rows = [
            { id: 3, kind: 'REDIRECT_URI', value: 'https://chatgpt.com/otra/cb', createdAt: ago(HOUR) },
            { id: 2, kind: 'CIMD_HOST', value: 'cdn.openai.com', createdAt: ago(2 * HOUR) },
            { id: 1, kind: 'CLIENTE', value: 'cliente-desconocido', createdAt: ago(3 * HOUR) },
            { id: 0, kind: 'REDIRECT_URI', value: 'https://a.test/cb,https://b.test/cb', createdAt: ago(4 * HOUR) },
            { id: -1, kind: 'CIMD_HOST', value: 'chatgpt.com', createdAt: ago(5 * HOUR) },
            { id: -2, kind: 'REDIRECT_URI', value: 'http://chatgpt.com/cb', createdAt: ago(6 * HOUR) },
            { id: -3, kind: 'REDIRECT_URI', value: 'https://chatgpt.com.evil.example/cb', createdAt: ago(7 * HOUR) },
            { id: -4, kind: 'REDIRECT_URI', value: 'https://evil.example/chatgpt.com', createdAt: ago(8 * HOUR) },
            { id: -5, kind: 'REDIRECT_URI', value: 'https://chatgpt.com:8443/cb', createdAt: ago(9 * HOUR) },
            { id: -6, kind: 'REDIRECT_URI', value: 'https://user@chatgpt.com/cb', createdAt: ago(10 * HOUR) },
        ];
        const find = jest.spyOn(prisma.dotRejectedAttempt, 'findMany').mockResolvedValue(rows as never);

        currentUser = ADMIN;
        expect((await request(makeApp()).get('/api/dot-connector/rejected-attempts')).status).toBe(403);
        expect(find).not.toHaveBeenCalled();

        currentUser = SUPER;
        const r = await request(makeApp()).get('/api/dot-connector/rejected-attempts');
        expect(r.status).toBe(200);
        expect(r.body).toEqual([
            { tipo: 'REDIRECT_URI', valor: 'https://chatgpt.com/otra/cb', en: ago(HOUR).toISOString(), lineaEnv: 'DOT_REDIRECT_URI_ALLOWLIST=https://chatgpt.com/otra/cb', sospechoso: false },
            { tipo: 'CIMD_HOST', valor: 'cdn.openai.com', en: ago(2 * HOUR).toISOString(), lineaEnv: null, sospechoso: true },
            { tipo: 'CLIENTE', valor: 'cliente-desconocido', en: ago(3 * HOUR).toISOString(), lineaEnv: null, sospechoso: false },
            // Un valor con coma añadiría más de una entrada a la lista: sin línea sugerida.
            { tipo: 'REDIRECT_URI', valor: 'https://a.test/cb,https://b.test/cb', en: ago(4 * HOUR).toISOString(), lineaEnv: null, sospechoso: true },
            { tipo: 'CIMD_HOST', valor: 'chatgpt.com', en: ago(5 * HOUR).toISOString(), lineaEnv: 'DOT_CIMD_HOST_ALLOWLIST=chatgpt.com', sospechoso: false },
            { tipo: 'REDIRECT_URI', valor: 'http://chatgpt.com/cb', en: ago(6 * HOUR).toISOString(), lineaEnv: null, sospechoso: true },
            { tipo: 'REDIRECT_URI', valor: 'https://chatgpt.com.evil.example/cb', en: ago(7 * HOUR).toISOString(), lineaEnv: null, sospechoso: true },
            { tipo: 'REDIRECT_URI', valor: 'https://evil.example/chatgpt.com', en: ago(8 * HOUR).toISOString(), lineaEnv: null, sospechoso: true },
            { tipo: 'REDIRECT_URI', valor: 'https://chatgpt.com:8443/cb', en: ago(9 * HOUR).toISOString(), lineaEnv: null, sospechoso: true },
            { tipo: 'REDIRECT_URI', valor: 'https://user@chatgpt.com/cb', en: ago(10 * HOUR).toISOString(), lineaEnv: null, sospechoso: true },
        ]);
        expect((find.mock.calls[0][0] as any).take).toBe(20);
    });

    it('CAJERO → 403', async () => {
        currentUser = CAJERO;
        expect((await request(makeApp()).get('/api/dot-connector/rejected-attempts')).status).toBe(403);
    });

    it('multiempresa: SUPERADMIN de una empresa cliente → 403; operador de la plataforma → 200', async () => {
        const find = jest.spyOn(prisma.dotRejectedAttempt, 'findMany').mockResolvedValue([] as never);
        process.env.PLATFORM_TENANCY_MODE = 'multi';
        process.env.PLATFORM_ADMIN_COMPANY_ID = '999';
        currentUser = SUPER;
        expect((await request(makeApp()).get('/api/dot-connector/rejected-attempts')).status).toBe(403);
        expect(find).not.toHaveBeenCalled();
        process.env.PLATFORM_ADMIN_COMPANY_ID = String(COMPANY);
        expect((await request(makeApp()).get('/api/dot-connector/rejected-attempts')).status).toBe(200);
    });
});

describe('POST /api/dot-connector/pre-authorizations', () => {
    const eligible = () => authContext.buildAuthContext.mockResolvedValue({
        ok: true,
        ctx: { userId: 11, role: 'ADMIN', roles: ['ADMIN'], companyId: COMPANY, timezone: TZ, permissions: [], passwordChangeRequired: false, companyActive: true, authStamp: 's' },
    } as never);

    it('CAJERO → 403 en pre-authorizations', async () => {
        currentUser = CAJERO;
        const create = jest.spyOn(prisma.oAuthPreAuthorization, 'create');
        const r = await request(makeApp()).post('/api/dot-connector/pre-authorizations').send({});
        expect(r.status).toBe(403);
        expect(create).not.toHaveBeenCalled();
        expect(authContext.buildAuthContext).not.toHaveBeenCalled();
    });

    it('no elegible → 403 DOT_NO_ELEGIBLE', async () => {
        authContext.buildAuthContext.mockResolvedValue({
            ok: true,
            ctx: { userId: 11, role: 'ADMIN', roles: ['ADMIN'], companyId: COMPANY, timezone: TZ, permissions: [], passwordChangeRequired: true, companyActive: true, authStamp: 's' },
        } as never);
        const create = jest.spyOn(prisma.oAuthPreAuthorization, 'create');
        const r = await request(makeApp()).post('/api/dot-connector/pre-authorizations').send({});
        expect(r.status).toBe(403);
        expect(r.body).toEqual({ code: 'DOT_NO_ELEGIBLE', message: 'Debe cambiar su contraseña en MiaPitza antes de conectar dot.' });
        expect(create).not.toHaveBeenCalled();
        expect(authContext.buildAuthContext).toHaveBeenCalledWith(11);
    });

    it('conexión activa sin reemplazar → 409', async () => {
        eligible();
        mockDb({ active: grant() });
        const create = jest.spyOn(prisma.oAuthPreAuthorization, 'create');
        const r = await request(makeApp()).post('/api/dot-connector/pre-authorizations').send({});
        expect(r.status).toBe(409);
        expect(r.body.code).toBe('DOT_CONEXION_ACTIVA');
        expect(typeof r.body.message).toBe('string');
        expect(create).not.toHaveBeenCalled();

        // `reemplazar` debe ser exactamente true.
        const r2 = await request(makeApp()).post('/api/dot-connector/pre-authorizations').send({ reemplazar: 'true' });
        expect(r2.status).toBe(400);
        expect(create).not.toHaveBeenCalled();
    });

    it('pre-autorización de 30 min, mcpUrl === \'https://dot.test/mcp\', anula las previas', async () => {
        eligible();
        const db = mockDb({ active: grant() });
        mockTx();
        const invalidate = jest.spyOn(prisma.oAuthPreAuthorization, 'updateMany').mockResolvedValue({ count: 2 } as never);
        const create = jest.spyOn(prisma.oAuthPreAuthorization, 'create').mockImplementation((async (args: any) => ({ id: 5, ...args.data })) as never);
        const grantUpdate = jest.spyOn(prisma.oAuthGrant, 'updateMany');
        const r = await request(makeApp()).post('/api/dot-connector/pre-authorizations').send({ reemplazar: true });
        expect(r.status).toBe(201);
        expect(r.body).toEqual({
            mcpUrl: 'https://dot.test/mcp',
            expiraEn: new Date(NOW.getTime() + 30 * 60_000).toISOString(),
            pasos: [
                'Primero pulsa Conectar aquí (vale 30 min).',
                'En ChatGPT abre Plugins → "+" → "Add custom MCP server".',
                'Escribe un nombre y una descripción (por ejemplo, "MiaPitza").',
                'Pega esta URL: https://dot.test/mcp.',
                'Elige la conexión OAuth.',
                'Acepta el aviso de riesgo ("I understand and want to continue").',
                'Pulsa "Create".',
                'Inicia sesión con tu usuario y contraseña de MiaPitza y tu código de verificación. Marca "Proponer decisiones" solo si quieres que el asistente te proponga aprobaciones; requiere la verificación en dos pasos.',
                'Si falla, vuelve a pulsar Conectar e intenta de nuevo.',
            ],
        });
        expect((invalidate.mock.calls[0][0] as any).where).toEqual({ userId: 11, usedAt: null });
        expect((create.mock.calls[0][0] as any).data).toEqual({
            userId: 11, companyId: COMPANY, createdAt: NOW, expiresAt: new Date(NOW.getTime() + 30 * 60_000),
        });
        expect(invalidate.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
        expect((db.grantFindFirst.mock.calls[0][0] as any).where.companyId).toBe(COMPANY);
        // La pre-autorización no revoca nada: el reemplazo ocurre al canjear el código.
        expect(grantUpdate).not.toHaveBeenCalled();
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('SUPERADMIN también puede pre-autorizar', async () => {
        currentUser = SUPER;
        eligible();
        mockDb();
        mockTx();
        jest.spyOn(prisma.oAuthPreAuthorization, 'updateMany').mockResolvedValue({ count: 0 } as never);
        jest.spyOn(prisma.oAuthPreAuthorization, 'create').mockImplementation((async (args: any) => ({ id: 7, ...args.data })) as never);
        const r = await request(makeApp()).post('/api/dot-connector/pre-authorizations').send({});
        expect(r.status).toBe(201);
    });

    it('sin conexión activa no necesita reemplazar', async () => {
        eligible();
        mockDb();
        mockTx();
        jest.spyOn(prisma.oAuthPreAuthorization, 'updateMany').mockResolvedValue({ count: 0 } as never);
        jest.spyOn(prisma.oAuthPreAuthorization, 'create').mockImplementation((async (args: any) => ({ id: 6, ...args.data })) as never);
        const r = await request(makeApp()).post('/api/dot-connector/pre-authorizations').send({});
        expect(r.status).toBe(201);
    });
});

describe('POST /api/dot-connector/revoke', () => {
    it('revoke → MANUAL y audita DOT_REVOKED', async () => {
        mockTx();
        const preAuths = jest.spyOn(prisma.oAuthPreAuthorization, 'updateMany').mockResolvedValue({ count: 1 } as never);
        const lock = jest.spyOn(prisma, '$queryRaw').mockResolvedValue([] as never);
        const burn = jest.spyOn(prisma.oAuthAuthorizationCode, 'updateMany').mockResolvedValue({ count: 1 } as never);
        jest.spyOn(prisma.oAuthGrant, 'findMany').mockResolvedValue([{ familyId: 'fam-1' }, { familyId: 'fam-2' }] as never);
        const revoke = jest.spyOn(prisma.oAuthGrant, 'updateMany').mockResolvedValue({ count: 2 } as never);
        const audit = jest.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as never);

        const r = await request(makeApp()).post('/api/dot-connector/revoke').send({});
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ revocadas: 2 });
        expect(lock).toHaveBeenCalled();
        expect((burn.mock.calls[0][0] as any).where).toEqual({ companyId: COMPANY, usedAt: null });
        // Pre-autorizaciones de la empresa quemadas antes del candado de Company.
        expect(preAuths).toHaveBeenCalledWith({ where: { companyId: COMPANY, usedAt: null }, data: { usedAt: NOW } });
        expect(preAuths.mock.invocationCallOrder[0]).toBeLessThan(lock.mock.invocationCallOrder[0]);
        expect((revoke.mock.calls[0][0] as any).data).toEqual({ revokedAt: NOW, revokedReason: 'MANUAL' });
        expect((revoke.mock.calls[0][0] as any).where.companyId).toBe(COMPANY);
        expect((audit.mock.calls[0][0] as any).data).toEqual({
            companyId: COMPANY,
            userId: 11,
            entityType: 'Company',
            entityId: COMPANY,
            action: 'DOT_REVOKED',
            details: { via: 'web', familyIds: ['fam-1', 'fam-2'] },
        });
        // Lectura con bloqueo de las propuestas abiertas de las familias revocadas.
        expect((lock.mock.calls[1][0] as any).values).toEqual(['fam-1', 'fam-2']);
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('sin familias activas: revocadas 0 y sin auditoría', async () => {
        mockTx();
        jest.spyOn(prisma.oAuthPreAuthorization, 'updateMany').mockResolvedValue({ count: 0 } as never);
        jest.spyOn(prisma, '$queryRaw').mockResolvedValue([] as never);
        jest.spyOn(prisma.oAuthAuthorizationCode, 'updateMany').mockResolvedValue({ count: 0 } as never);
        jest.spyOn(prisma.oAuthGrant, 'findMany').mockResolvedValue([] as never);
        const audit = jest.spyOn(prisma.auditLog, 'create');
        const r = await request(makeApp()).post('/api/dot-connector/revoke').send({});
        expect(r.body).toEqual({ revocadas: 0 });
        expect(audit).not.toHaveBeenCalled();
    });

    it('SUPERADMIN también puede revocar', async () => {
        currentUser = SUPER;
        mockTx();
        jest.spyOn(prisma.oAuthPreAuthorization, 'updateMany').mockResolvedValue({ count: 0 } as never);
        jest.spyOn(prisma, '$queryRaw').mockResolvedValue([] as never);
        jest.spyOn(prisma.oAuthAuthorizationCode, 'updateMany').mockResolvedValue({ count: 0 } as never);
        jest.spyOn(prisma.oAuthGrant, 'findMany').mockResolvedValue([{ familyId: 'fam-9' }] as never);
        jest.spyOn(prisma.oAuthGrant, 'updateMany').mockResolvedValue({ count: 1 } as never);
        const audit = jest.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as never);
        const r = await request(makeApp()).post('/api/dot-connector/revoke').send({});
        expect(r.body).toEqual({ revocadas: 1 });
        expect((audit.mock.calls[0][0] as any).data.details).toEqual({ via: 'web', familyIds: ['fam-9'] });
    });

    it('CAJERO → 403 y no revoca', async () => {
        currentUser = CAJERO;
        const tx = jest.spyOn(prisma, '$transaction');
        const r = await request(makeApp()).post('/api/dot-connector/revoke').send({});
        expect(r.status).toBe(403);
        expect(tx).not.toHaveBeenCalled();
    });
});

describe('conector apagado', () => {
    it('apagado → status {habilitado:false}, POST → 404', async () => {
        const app = makeApp(false);
        const s = await request(app).get('/api/dot-connector/status');
        expect(s.status).toBe(200);
        expect(s.body).toEqual({ habilitado: false });
        expect((await request(app).post('/api/dot-connector/pre-authorizations').send({})).status).toBe(404);
        expect((await request(app).post('/api/dot-connector/revoke').send({})).status).toBe(404);
        expect((await request(app).get('/api/dot-connector/rejected-attempts')).status).toBe(404);
    });

    it('apagado sigue exigiendo sesión y rol', async () => {
        currentUser = CAJERO;
        expect((await request(makeApp(false)).get('/api/dot-connector/status')).status).toBe(403);
        currentUser = null;
        expect((await request(makeApp(false)).get('/api/dot-connector/status')).status).toBe(401);
    });
});
