import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const prisma = require('../../../utils/prisma').default as any;
const { startDotMaintenance } = require('../../../dot-connector/maintenance') as typeof import('../../../dot-connector/maintenance');
const { MAINTENANCE_EVERY_MS } = require('../../../dot-connector/constants') as typeof import('../../../dot-connector/constants');

const cfg = { refreshGraceMs: 60_000 } as any;
const handle = { router: null as never, cfg, stop: () => undefined };

function mockPrisma() {
    const del = { count: 0 };
    const purge = jest.spyOn(prisma.oAuthAuthorizationRequest, 'deleteMany').mockResolvedValue(del as never);
    jest.spyOn(prisma.oAuthAuthorizationCode, 'deleteMany').mockResolvedValue(del as never);
    jest.spyOn(prisma.oAuthPreAuthorization, 'deleteMany').mockResolvedValue(del as never);
    jest.spyOn(prisma.oAuthToken, 'deleteMany').mockResolvedValue(del as never);
    jest.spyOn(prisma.dotRejectedAttempt, 'deleteMany').mockResolvedValue(del as never);
    jest.spyOn(prisma.oAuthToken, 'updateMany').mockResolvedValue(del as never);
    jest.spyOn(prisma.oAuthClient, 'deleteMany').mockResolvedValue(del as never);
    jest.spyOn(prisma.dotDecisionProposal, 'findMany').mockResolvedValue([] as never);
    // Purga de novedades y de estados de detector; sin conexiones, el latido corta antes de tocar DotNovedadesLector.
    jest.spyOn(prisma.dotNovedad, 'findMany').mockResolvedValue([] as never);
    jest.spyOn(prisma.dotNovedad, 'deleteMany').mockResolvedValue(del as never);
    jest.spyOn(prisma.dotDetectorEstado, 'findMany').mockResolvedValue([] as never);
    jest.spyOn(prisma.dotDetectorEstado, 'deleteMany').mockResolvedValue(del as never);
    const grants = jest.spyOn(prisma.oAuthGrant, 'findMany').mockResolvedValue([] as never);
    const rejections = jest.spyOn(prisma.dotRejectedAttempt, 'findMany').mockResolvedValue([] as never);
    // `oAuthGrant.findMany` también lo usa el borrado de DCR: solo cuentan las ventanas de alertas.
    const windows = () => grants.mock.calls.map(c => (c[0] as any)?.where?.revokedAt).filter(Boolean);
    return { purge, grants, rejections, windows };
}

const flush = async () => {
    for (let i = 0; i < 80; i += 1) await Promise.resolve();
};

describe('logDotAlerts', () => {
    it('si el latido CANAL_CAIDO falla, las alertas de seguridad (REVOCACION y RECHAZO) se registran igual', async () => {
        const { logDotAlerts } = require('../../../dot-connector/maintenance') as typeof import('../../../dot-connector/maintenance');
        const logs: string[] = [];
        jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
        const when = new Date('2026-12-10T12:00:00Z');
        jest.spyOn(prisma.oAuthGrant, 'findMany').mockImplementation((async (args: any) => {
            if (args?.where?.revokedAt?.gt) return [{ familyId: 'fam-1', companyId: 3, revokedReason: 'SEGURIDAD', revokedAt: when }];
            throw new Error('latido caído'); // empresasConConexion
        }) as never);
        jest.spyOn(prisma.dotRejectedAttempt, 'findMany').mockResolvedValue([{ kind: 'CLIENTE', value: 'x', createdAt: when }] as never);
        const n = await logDotAlerts(new Date(when.getTime() - 60_000), new Date(when.getTime() + 60_000));
        expect(n).toBe(2);
        const eventos = logs.filter(l => l.includes('"event":"dot_alerta"')).map(l => JSON.parse(l).tipo);
        expect(eventos).toEqual(['REVOCACION', 'RECHAZO']);
        expect(logs.some(l => l.includes('dot_mantenimiento_error') && l.includes('canal_caido'))).toBe(true);
    });
});

describe('startDotMaintenance', () => {
    let stop: (() => void) | null = null;
    beforeEach(() => {
        jest.useFakeTimers();
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
    });
    afterEach(() => {
        stop?.();
        stop = null;
        jest.useRealTimers();
    });

    it('corre al arrancar y luego cada MAINTENANCE_EVERY_MS con ventanas contiguas; stop lo detiene', async () => {
        const db = mockPrisma();
        let t = 1_000_000_000_000;
        stop = startDotMaintenance(handle, { now: () => new Date(t) });
        await flush();
        expect(db.purge).toHaveBeenCalledTimes(1);
        const first = db.windows()[0];
        expect(first).toEqual({ gt: new Date(t - MAINTENANCE_EVERY_MS), lte: new Date(t) });

        const prev = t;
        t += MAINTENANCE_EVERY_MS;
        jest.advanceTimersByTime(MAINTENANCE_EVERY_MS);
        await flush();
        expect(db.purge).toHaveBeenCalledTimes(2);
        expect(db.windows()[1]).toEqual({ gt: new Date(prev), lte: new Date(t) });

        stop();
        stop = null;
        jest.advanceTimersByTime(3 * MAINTENANCE_EVERY_MS);
        await flush();
        expect(db.purge).toHaveBeenCalledTimes(2);
    });

    it('no solapa ciclos y un fallo de alertas no avanza la ventana ni corta la purga', async () => {
        const db = mockPrisma();
        let release!: () => void;
        db.purge.mockImplementationOnce((() => new Promise(r => { release = () => r({ count: 0 }); })) as never);
        db.rejections.mockRejectedValueOnce(new Error('falla') as never);
        const t0 = 1_000_000_000_000;
        let t = t0;
        stop = startDotMaintenance(handle, { now: () => new Date(t) });
        await flush();
        expect(db.purge).toHaveBeenCalledTimes(1);

        // Ciclo colgado: el siguiente tic no arranca otro.
        t += MAINTENANCE_EVERY_MS;
        jest.advanceTimersByTime(MAINTENANCE_EVERY_MS);
        await flush();
        expect(db.purge).toHaveBeenCalledTimes(1);
        release();
        await flush();

        t += MAINTENANCE_EVERY_MS;
        jest.advanceTimersByTime(MAINTENANCE_EVERY_MS);
        await flush();
        expect(db.purge).toHaveBeenCalledTimes(2);
        // Las alertas del primer ciclo fallaron: la ventana sigue empezando en el arranque.
        const w = db.windows();
        expect(w[w.length - 1].gt).toEqual(new Date(t0 - MAINTENANCE_EVERY_MS));
    });

    it('el timer no retiene el proceso (unref)', () => {
        mockPrisma();
        const unref = jest.fn();
        const spy = jest.spyOn(global, 'setInterval').mockReturnValue({ unref } as never);
        jest.spyOn(global, 'clearInterval').mockImplementation(() => undefined);
        stop = startDotMaintenance(handle);
        expect(spy).toHaveBeenCalledWith(expect.any(Function), MAINTENANCE_EVERY_MS);
        expect(unref).toHaveBeenCalled();
    });
});
