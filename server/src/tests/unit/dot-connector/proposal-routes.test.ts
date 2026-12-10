import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';

let currentUser: Record<string, unknown> | null = null;
let permitted = true;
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
        requirePermission: () => (_req: unknown, res: { status(n: number): { json(b: unknown): void } }, next: () => void) => {
            if (!permitted) {
                res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'No tienes permiso para realizar esta acción' });
                return;
            }
            next();
        },
    };
});
const order: string[] = [];
jest.mock('../../../dot-connector/proposals/step-up', () => {
    const actual = jest.requireActual('../../../dot-connector/proposals/step-up') as typeof import('../../../dot-connector/proposals/step-up');
    return { ...actual, assert2fa: jest.fn(), verifyStepUp: jest.fn() };
});
jest.mock('../../../dot-connector/proposals/confirm', () => ({
    listProposals: jest.fn(),
    confirmProposals: jest.fn(),
    declineProposals: jest.fn(),
}));

const stepUp = require('../../../dot-connector/proposals/step-up') as typeof import('../../../dot-connector/proposals/step-up');
const confirmMod = require('../../../dot-connector/proposals/confirm') as { [k: string]: jest.Mock<any> };
const { buildDotWebRouter } = require('../../../dot-connector/web-routes') as typeof import('../../../dot-connector/web-routes');
const { errorHandler } = require('../../../middlewares/errorHandler') as typeof import('../../../middlewares/errorHandler');

const assert2fa = stepUp.assert2fa as unknown as jest.Mock<any>;
const verifyStepUp = stepUp.verifyStepUp as unknown as jest.Mock<any>;
const NOW = new Date('2026-12-10T12:00:00.000Z');
const handle = {
    router: express.Router(),
    cfg: {
        publicBaseUrl: 'https://dot.test', resourceUrl: 'https://dot.test/mcp', publicOrigin: 'https://dot.test', webAppUrl: 'https://app.dot.test',
        redirectUriAllowlist: [], cimdHostAllowlist: [], encKey: Buffer.alloc(32, 1), encKeyVersion: 1, refreshGraceMs: 60_000,
    },
    stop: () => undefined,
};
const user = (role: string) => ({ userId: 11, companyId: 7, role, roles: [role], permissions: [], timezone: 'America/Mexico_City' });

function makeApp(on = true) {
    const app = express();
    app.use(express.json());
    app.use('/api/dot-connector', buildDotWebRouter(on ? (handle as any) : null, { now: () => NOW }));
    app.use(errorHandler);
    return app;
}

beforeEach(() => {
    order.length = 0;
    currentUser = user('ADMIN');
    permitted = true;
    assert2fa.mockReset().mockResolvedValue(undefined);
    verifyStepUp.mockReset().mockImplementation(async () => { order.push('step-up'); });
    confirmMod.listProposals.mockReset().mockResolvedValue([]);
    confirmMod.confirmProposals.mockReset().mockImplementation(async (_u: unknown, ids: number[]) => { order.push('confirm'); return ids.map(id => ({ id, resultado: 'confirmada', mensaje: null })); });
    confirmMod.declineProposals.mockReset().mockImplementation(async (_u: unknown, ids: number[]) => { order.push('decline'); return ids.map(id => ({ id, resultado: 'descartada', mensaje: null })); });
});

afterEach(() => { jest.restoreAllMocks(); });

const PATHS = ['get /proposals', 'post /proposals/confirm', 'post /proposals/decline'] as const;
const hit = (app: express.Express, spec: (typeof PATHS)[number], body: unknown = { ids: [1], codigo: '123456' }) => {
    const [method, path] = spec.split(' ');
    const r = method === 'get' ? request(app).get(`/api/dot-connector${path}`) : request(app).post(`/api/dot-connector${path}`).send(body as object);
    return r;
};

describe('cadena de middlewares', () => {
    it.each(PATHS)('%s: un usuario que pasa el rol pero no es company-wide recibe 403 HR_OWNER_SCOPE_REQUIRED de ownerWide', async spec => {
        // `requireRole('SUPERADMIN','ADMIN')` ya exige ser company-wide: con una sesión real solo se llega aquí por una carrera con
        // un cambio de rol. Se simula con roles que valen ADMIN en la primera lectura (requireRole) y MESERO en las siguientes.
        let reads = 0;
        currentUser = { ...user('ADMIN'), get roles() { reads += 1; return reads === 1 ? ['ADMIN'] : ['MESERO']; } };
        const res = await hit(makeApp(), spec);
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ success: false, code: 'HR_OWNER_SCOPE_REQUIRED' });
        expect(assert2fa).not.toHaveBeenCalled();
        expect(verifyStepUp).not.toHaveBeenCalled();
        expect(confirmMod.confirmProposals).not.toHaveBeenCalled();
    });

    it.each(PATHS)('%s: sin hr.workforce.approve → 403 antes de cualquier step-up', async spec => {
        permitted = false;
        const res = await hit(makeApp(), spec);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('FORBIDDEN');
        expect(verifyStepUp).not.toHaveBeenCalled();
        expect(assert2fa).not.toHaveBeenCalled();
    });

    it.each(PATHS)('%s: un rol sin ADMIN/SUPERADMIN recibe el 403 de requireRole', async spec => {
        currentUser = user('CAJERO');
        const res = await hit(makeApp(), spec);
        expect(res.status).toBe(403);
        expect(res.body.message).toBe('Insufficient permissions');
    });

    it.each(PATHS)('%s: con el conector apagado → 404 (y sin sesión 401)', async spec => {
        const res = await hit(makeApp(false), spec);
        expect(res.status).toBe(404);
        currentUser = null;
        expect((await hit(makeApp(false), spec)).status).toBe(401);
        expect(verifyStepUp).not.toHaveBeenCalled();
    });
});

describe('GET /proposals', () => {
    it('comprueba 2FA y lista con el reloj inyectado; un StepUpError sale como { status, code, message }', async () => {
        confirmMod.listProposals.mockResolvedValue([{ id: 1 }]);
        const ok = await hit(makeApp(), 'get /proposals');
        expect(ok.status).toBe(200);
        expect(ok.body).toEqual({ propuestas: [{ id: 1 }] });
        expect(confirmMod.listProposals).toHaveBeenCalledWith(expect.objectContaining({ userId: 11 }), NOW);
        assert2fa.mockRejectedValue(new stepUp.StepUpError(403, 'REQUIERE_2FA', 'Activa la verificación en dos pasos para decidir propuestas del asistente'));
        const no2fa = await hit(makeApp(), 'get /proposals');
        expect(no2fa.status).toBe(403);
        expect(no2fa.body).toEqual({
            success: false, status: 403, code: 'REQUIERE_2FA', message: 'Activa la verificación en dos pasos para decidir propuestas del asistente',
        });
    });
});

describe('POST confirm y decline', () => {
    it.each(['confirm', 'decline'] as const)('%s: verifica el step-up primero y luego actúa solo con esos ids, sin repetidos', async action => {
        const res = await request(makeApp()).post(`/api/dot-connector/proposals/${action}`).send({ ids: [5, 3, 5], codigo: ' 123456 ' });
        expect(res.status).toBe(200);
        expect(res.body.resultados.map((r: { id: number }) => r.id)).toEqual([5, 3]);
        expect(order).toEqual(['step-up', action]);
        // El código llega tal cual a verifyStepUp (él lo recorta); la IP viene de req.ip.
        expect(verifyStepUp).toHaveBeenCalledWith(expect.objectContaining({ userId: 11, companyId: 7 }), ' 123456 ', expect.anything());
    });

    it.each(['confirm', 'decline'] as const)('%s: si el step-up falla no se toca nada y el error sale como { status, code, message }', async action => {
        verifyStepUp.mockRejectedValue(new stepUp.StepUpError(401, 'STEP_UP_INVALIDO', 'Código inválido o ya usado; espera el siguiente código'));
        const res = await request(makeApp()).post(`/api/dot-connector/proposals/${action}`).send({ ids: [1], codigo: '000000' });
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ success: false, status: 401, code: 'STEP_UP_INVALIDO', message: 'Código inválido o ya usado; espera el siguiente código' });
        expect(confirmMod.confirmProposals).not.toHaveBeenCalled();
        expect(confirmMod.declineProposals).not.toHaveBeenCalled();
        verifyStepUp.mockRejectedValue(new stepUp.StepUpError(429, 'STEP_UP_BLOQUEADO', 'Demasiados intentos; espera unos minutos'));
        const locked = await request(makeApp()).post(`/api/dot-connector/proposals/${action}`).send({ ids: [1], codigo: '000000' });
        expect(locked.status).toBe(429);
    });

    it('un error que no es de step-up pasa al manejador de errores (500) sin filtrar su mensaje', async () => {
        confirmMod.confirmProposals.mockRejectedValue(new Error('SELECT secreto'));
        const logged: string[] = [];
        jest.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { logged.push(JSON.stringify(a)); });
        const res = await request(makeApp()).post('/api/dot-connector/proposals/confirm').send({ ids: [1], codigo: '918273' });
        expect(res.status).toBe(500);
        expect(JSON.stringify(res.body)).not.toContain('secreto');
        // El manejador de errores registra ruta y mensaje, nunca el cuerpo: el código no llega al log.
        expect(logged.length).toBeGreaterThan(0);
        expect(logged.join(' ')).not.toContain('918273');
    });

    it.each([
        ['sin ids', { codigo: '123456' }],
        ['ids vacío', { ids: [], codigo: '123456' }],
        ['21 ids', { ids: Array.from({ length: 21 }, (_, i) => i + 1), codigo: '123456' }],
        ['id como texto', { ids: ['5'], codigo: '123456' }],
        ['id nulo', { ids: [null], codigo: '123456' }],
        ['id decimal', { ids: [1.5], codigo: '123456' }],
        ['id cero', { ids: [0], codigo: '123456' }],
        ['id negativo', { ids: [-1], codigo: '123456' }],
        ['id booleano', { ids: [true], codigo: '123456' }],
        ['id anidado', { ids: [[3]], codigo: '123456' }],
        ['id fuera de rango', { ids: [2147483648], codigo: '123456' }],
        ['ids no es lista', { ids: 7, codigo: '123456' }],
        ['sin codigo', { ids: [1] }],
        ['codigo vacío', { ids: [1], codigo: '' }],
        ['codigo numérico', { ids: [1], codigo: 123456 }],
        ['codigo de 65 caracteres', { ids: [1], codigo: 'x'.repeat(65) }],
    ])('400 sin llamar a verifyStepUp: %s', async (_name, body) => {
        for (const action of ['confirm', 'decline']) {
            const res = await request(makeApp()).post(`/api/dot-connector/proposals/${action}`).send(body);
            expect(res.status).toBe(400);
        }
        expect(verifyStepUp).not.toHaveBeenCalled();
    });

    it('20 ids es el máximo aceptado', async () => {
        const ids = Array.from({ length: 20 }, (_, i) => i + 1);
        const res = await request(makeApp()).post('/api/dot-connector/proposals/confirm').send({ ids, codigo: '123456' });
        expect(res.status).toBe(200);
        expect(confirmMod.confirmProposals).toHaveBeenCalledWith(expect.anything(), ids, NOW);
    });
});
