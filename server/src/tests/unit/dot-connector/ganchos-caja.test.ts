import { afterEach, describe, expect, it, jest } from '@jest/globals';

/* eslint-disable @typescript-eslint/no-explicit-any */
const prisma = require('../../../utils/prisma').default as any;
const { dotNovedades } = require('../../../dot-connector/novedades/ganchos') as typeof import('../../../dot-connector/novedades/ganchos');
const { CashArqueoService } = require('../../../services/cash-arqueo.service') as typeof import('../../../services/cash-arqueo.service');
const { CashError } = require('../../../services/cash-errors') as typeof import('../../../services/cash-errors');
const { SettingService } = require('../../../services/setting.service') as typeof import('../../../services/setting.service');

afterEach(() => { jest.restoreAllMocks(); });

const BLIND = 'La diferencia excede la tolerancia. Llama a un supervisor.';
const TOL = 5;

/** `previewDiff` es la diferencia vista fuera de la transacción; `txStart` el fondo inicial bloqueado dentro (cuenta 900). */
function setup(over: { previewDiff?: number; txStart?: number } = {}) {
    const previewDiff = over.previewDiff ?? -100;
    jest.spyOn(SettingService, 'getCurrencySymbol').mockResolvedValue('C$' as never);
    jest.spyOn(prisma.cashShift, 'findFirst').mockResolvedValue({ userId: 9 } as never);
    jest.spyOn(CashArqueoService, 'previewClose').mockResolvedValue({
        difference: previewDiff, tolerance: TOL, exceedsTolerance: Math.abs(previewDiff) > TOL,
        requiresNote: Math.abs(previewDiff) > 0 && Math.abs(previewDiff) <= TOL, countedBreakdown: { usdBills: 0, exchangeRate: 1 },
    } as never);
    const update = jest.fn().mockImplementation(((a: any) => Promise.resolve({ id: 4, ...a.data, difference: a.data.difference })) as never);
    const tx = {
        $queryRaw: jest.fn().mockResolvedValue([] as never),
        cashShift: {
            findFirst: jest.fn().mockResolvedValue({ id: 4, startAmount: over.txStart ?? 1000, endDate: null, movements: [] } as never),
            update,
        },
        cashCount: { deleteMany: jest.fn(), createMany: jest.fn() },
    };
    const orden: string[] = [];
    jest.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => { const r = await cb(tx); orden.push('commit'); return r; }) as never);
    const spy = jest.spyOn(dotNovedades, 'cajaDescuadrada').mockImplementation(() => { orden.push('gancho'); });
    return { spy, orden, tx };
}
const cerrar = (roles: string[], opts?: { forceClose?: boolean }, notes?: string) =>
    CashArqueoService.closeShiftWithArqueo(4, 1, 900, roles, 9, notes, undefined, opts);
const capturar = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e; } throw new Error('no lanzó'); };

describe('closeShiftWithArqueo + cajaDescuadrada', () => {
    it('cajero fuera de tolerancia → el mismo CashError y cajaDescuadrada forzado:false', async () => {
        const { spy } = setup();
        const e: any = await capturar(cerrar(['CAJERO']));
        expect(e).toBeInstanceOf(CashError);
        expect(e).toMatchObject({ code: 'CASH_DIFF_EXCEEDS_TOLERANCE', statusCode: 403, message: BLIND });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith(1, 4, { diferencia: -100, tolerancia: TOL, forzado: false });
    });

    it('el error sale intacto: misma instancia aunque el gancho lance', async () => {
        const { spy } = setup();
        let lanzado: unknown;
        spy.mockImplementation(() => { lanzado = new Error('bandeja'); throw lanzado; });
        const e: any = await capturar(cerrar(['CAJERO']));
        expect(e).not.toBe(lanzado);
        expect(e).toBeInstanceOf(CashError);
        expect(e.message).toBe(BLIND);
    });

    it('la instancia relanzada es la misma que se lanzó (toBe)', async () => {
        setup();
        const original = new CashError(BLIND, 403, 'CASH_DIFF_EXCEEDS_TOLERANCE');
        jest.spyOn(dotNovedades, 'cajaDescuadrada').mockImplementation(() => undefined);
        jest.spyOn(CashArqueoService as any, 'classifyDifference').mockImplementation(() => { throw original; });
        // fuera de tolerancia en previewClose pero el error en la transacción: se propaga tal cual
        jest.spyOn(CashArqueoService, 'previewClose').mockResolvedValue({ difference: 0, tolerance: TOL, exceedsTolerance: false, requiresNote: false, countedBreakdown: { usdBills: 0 } } as never);
        expect(await capturar(cerrar(['CAJERO']))).toBe(original);
    });

    it('el fallo dentro de la transacción (sitio 2) también notifica', async () => {
        // fuera de la transacción cuadra; dentro, el turno bloqueado ya tiene otro fondo
        const { spy } = setup({ previewDiff: 0, txStart: 1000 });
        const e: any = await capturar(cerrar(['CAJERO']));
        expect(e).toMatchObject({ code: 'CASH_DIFF_EXCEEDS_TOLERANCE', message: BLIND });
        expect(spy).toHaveBeenCalledWith(1, 4, { diferencia: -100, tolerancia: TOL, forzado: false });
    });

    it('ADMIN sin forceClose → 403 igual y sin llamada', async () => {
        const { spy } = setup();
        const e: any = await capturar(cerrar(['ADMIN']));
        expect(e).toMatchObject({ code: 'CASH_DIFF_EXCEEDS_TOLERANCE', statusCode: 403 });
        expect(e.message).not.toBe(BLIND);
        expect(spy).not.toHaveBeenCalled();
    });

    it('ADMIN sin forceClose, sitio 2 → sin llamada', async () => {
        const { spy } = setup({ previewDiff: 0 });
        await expect(cerrar(['ADMIN'])).rejects.toMatchObject({ code: 'CASH_DIFF_EXCEEDS_TOLERANCE' });
        expect(spy).not.toHaveBeenCalled();
    });

    it('ADMIN con forceClose → llamada con forzado:true después de la transacción', async () => {
        const { spy, orden } = setup();
        const r: any = await cerrar(['ADMIN'], { forceClose: true }, 'Faltante justificado');
        expect(r.forceClosed).toBe(true);
        expect(spy).toHaveBeenCalledWith(1, 4, { diferencia: -100, tolerancia: TOL, forzado: true });
        expect(orden).toEqual(['commit', 'gancho']);
    });

    it('cuadrado → sin llamada', async () => {
        const { spy } = setup({ previewDiff: 0, txStart: 900 });
        const r: any = await cerrar(['CAJERO']);
        expect(r.forceClosed).toBe(false);
        expect(spy).not.toHaveBeenCalled();
    });

    it('CASH_NOTE_REQUIRED → sin llamada', async () => {
        const { spy } = setup({ previewDiff: -3, txStart: 903 });
        await expect(cerrar(['CAJERO'])).rejects.toMatchObject({ code: 'CASH_NOTE_REQUIRED' });
        expect(spy).not.toHaveBeenCalled();
    });

    it('cierre forzado sin observación → CASH_NOTE_REQUIRED sin llamada', async () => {
        const { spy } = setup();
        await expect(cerrar(['ADMIN'], { forceClose: true })).rejects.toMatchObject({ code: 'CASH_NOTE_REQUIRED' });
        expect(spy).not.toHaveBeenCalled();
    });

    it('cajaDescuadrada lanza → el forzado devuelve updatedShift y el rechazo sigue siendo CashError', async () => {
        const { spy } = setup();
        spy.mockImplementation(() => { throw new Error('bandeja'); });
        const r: any = await cerrar(['ADMIN'], { forceClose: true }, 'Faltante justificado');
        expect(r).toMatchObject({ id: 4, forceClosed: true });
        const e: any = await capturar(cerrar(['CAJERO']));
        expect(e).toBeInstanceOf(CashError);
        expect(e.message).toBe(BLIND);
    });
});
