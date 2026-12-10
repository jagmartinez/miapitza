import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@prisma/client';

/* eslint-disable @typescript-eslint/no-explicit-any */
const prisma = require('../../../utils/prisma').default as any;
const { SettingsScopeService } = require('../../../services/settings-scope.service') as typeof import('../../../services/settings-scope.service');
const { SettingService } = require('../../../services/setting.service') as typeof import('../../../services/setting.service');
const { fijarRelojNovedades } = require('../../../dot-connector/novedades/repo') as typeof import('../../../dot-connector/novedades/repo');

const HOUR = 3_600_000;
const MIN = 60_000;
/** America/Managua = UTC-6: 18:00 UTC = 12:00 local (fuera de silencio); 05:00 UTC = 23:00 local (silencio). */
const DIA = new Date('2026-12-10T18:00:00.000Z');
const NOCHE = new Date('2026-12-10T05:00:00.000Z');

const AJUSTES: Record<string, number> = {
    dot_quiet_start_hour: 23, dot_quiet_end_hour: 7, dot_alerts_max_per_type: 3,
    dot_alert_expiry_hours: 24, dot_occupancy_alert_expiry_minutes: 120, dot_nps_low_score: 6,
};

function mockBase(over: { grant?: unknown; count?: number } = {}) {
    const consola = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const grant = jest.spyOn(prisma.oAuthGrant, 'findFirst').mockResolvedValue((over.grant === undefined ? { id: 1 } : over.grant) as never);
    jest.spyOn(SettingsScopeService, 'getNumber').mockImplementation((async (_c: number, _b: unknown, key: string) => AJUSTES[key]) as never);
    jest.spyOn(SettingsScopeService, 'resolve').mockImplementation((async () =>
        Object.fromEntries(Object.entries(AJUSTES).map(([k, value]) => [k, { value }]))) as never);
    jest.spyOn(SettingService, 'getTimezone').mockResolvedValue('America/Managua' as never);
    const count = jest.spyOn(prisma.dotNovedad, 'count').mockResolvedValue((over.count ?? 0) as never);
    const create = jest.spyOn(prisma.dotNovedad, 'create').mockResolvedValue({} as never);
    return { count, create, grant, consola };
}
/** Eventos `logDot` emitidos (líneas JSON de console.log). */
const eventos = (consola: jest.SpiedFunction<any>) => consola.mock.calls.map((c: any[]) => JSON.parse(String(c[0])));
const emitir = () => (require('../../../dot-connector/novedades/emit') as typeof import('../../../dot-connector/novedades/emit'));
const base = { companyId: 1, branchId: 4, datos: { id: 1 }, dedupeKey: 'k:1' };
const filaCreada = (create: jest.SpiedFunction<any>) => (create.mock.calls[0][0] as any).data;

beforeEach(() => fijarRelojNovedades(() => DIA));
afterEach(() => { fijarRelojNovedades(null); jest.restoreAllMocks(); });

describe('emitirNovedad', () => {
    it('sin conexión utilizable (familyExpiresAt pasado) → omitida', async () => {
        const { create, grant } = mockBase({ grant: null });
        expect(await emitir().emitirNovedad({ ...base, tipo: 'cliente_inconforme' })).toBe('omitida');
        expect(create).not.toHaveBeenCalled();
        expect((grant.mock.calls[0][0] as any).where).toMatchObject({
            companyId: 1, revokedAt: null, OR: [{ familyExpiresAt: null }, { familyExpiresAt: { gt: DIA } }],
        });
    });

    it('lee los ajustes una sola vez por emisión', async () => {
        mockBase();
        const resolver = jest.spyOn(SettingsScopeService, 'resolve');
        const lecturas = jest.spyOn(SettingsScopeService, 'getNumber');
        await emitir().emitirNovedad({ ...base, tipo: 'stock_critico' });
        expect(resolver).toHaveBeenCalledTimes(1);
        expect(resolver).toHaveBeenCalledWith(1, null);
        expect(lecturas).not.toHaveBeenCalled();
    });

    it('retener en silencio → visibleDesde = fin del silencio y venceEn = visibleDesde + 24 h', async () => {
        const { create } = mockBase();
        fijarRelojNovedades(() => NOCHE);
        expect(await emitir().emitirNovedad({ ...base, tipo: 'stock_critico' })).toBe('creada');
        const fin = new Date('2026-12-10T13:00:00.000Z'); // 07:00 local
        expect(filaCreada(create)).toMatchObject({ visibleDesde: fin, venceEn: new Date(fin.getTime() + 24 * HOUR), creadoEn: NOCHE, urgente: false });
    });

    it('retener fuera de silencio → visibleDesde = now', async () => {
        const { create } = mockBase();
        await emitir().emitirNovedad({ ...base, tipo: 'stock_critico' });
        expect(filaCreada(create)).toMatchObject({ visibleDesde: DIA, venceEn: new Date(DIA.getTime() + 24 * HOUR) });
    });

    it('siempre en silencio → visibleDesde = now', async () => {
        const { create } = mockBase();
        fijarRelojNovedades(() => NOCHE);
        await emitir().emitirNovedad({ ...base, tipo: 'caja_descuadrada' });
        expect(filaCreada(create)).toMatchObject({ visibleDesde: NOCHE, urgente: true });
    });

    it('descartar en silencio → omitida', async () => {
        const { create } = mockBase();
        fijarRelojNovedades(() => NOCHE);
        expect(await emitir().emitirNovedad({ ...base, tipo: 'ocupacion_alta' })).toBe('omitida');
        expect(create).not.toHaveBeenCalled();
    });

    it('ocupacion_alta → venceEn = visibleDesde + 120 min', async () => {
        const { create } = mockBase();
        expect(await emitir().emitirNovedad({ ...base, tipo: 'ocupacion_alta' })).toBe('creada');
        expect(filaCreada(create)).toMatchObject({ visibleDesde: DIA, venceEn: new Date(DIA.getTime() + 120 * MIN) });
    });

    it('cuarta cliente_inconforme de la misma sucursal en la hora → agrupada; otra sucursal → no; caja_descuadrada nunca', async () => {
        const { count, create } = mockBase({ count: 3 });
        await emitir().emitirNovedad({ ...base, tipo: 'cliente_inconforme' });
        expect(filaCreada(create).agrupada).toBe(true);
        expect(count).toHaveBeenCalledWith({ where: { companyId: 1, tipo: 'cliente_inconforme', branchId: 4, creadoEn: { gte: new Date(DIA.getTime() - HOUR) } } });

        create.mockClear(); count.mockResolvedValue(0 as never);
        await emitir().emitirNovedad({ ...base, branchId: 5, tipo: 'cliente_inconforme' });
        expect(filaCreada(create).agrupada).toBe(false);

        create.mockClear(); count.mockClear(); count.mockResolvedValue(99 as never);
        await emitir().emitirNovedad({ ...base, tipo: 'caja_descuadrada' });
        expect(filaCreada(create).agrupada).toBe(false);
        expect(count).not.toHaveBeenCalled();
    });

    it("P2002 → 'duplicada'", async () => {
        const { create } = mockBase();
        create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }) as never);
        expect(await emitir().emitirNovedad({ ...base, tipo: 'cliente_inconforme' })).toBe('duplicada');
    });

    it("create lanza → 'error' con logDot sin datos del negocio", async () => {
        const { create, consola } = mockBase();
        create.mockRejectedValue(new Error('boom: cliente Juan 555-1234') as never);
        expect(await emitir().emitirNovedad({ ...base, tipo: 'cliente_inconforme', datos: { nps: 2 } })).toBe('error');
        expect(eventos(consola)).toEqual([expect.objectContaining({ event: 'novedad_error', tipo: 'cliente_inconforme', error: 'Error' })]);
        expect(JSON.stringify(consola.mock.calls)).not.toMatch(/Juan|555|boom/);
    });

    it('un fallo al leer ajustes tampoco lanza', async () => {
        mockBase();
        jest.spyOn(SettingService, 'getTimezone').mockRejectedValue(new Error('x') as never);
        await expect(emitir().emitirNovedad({ ...base, tipo: 'cliente_inconforme' })).resolves.toBe('error');
    });
});

describe('emitir* de negocio', () => {
    it('clienteInconforme con nps 7 y umbral 6 → sin insert; con nps 6 → inserta', async () => {
        const { create } = mockBase();
        const find = jest.spyOn(prisma.surveyResponse, 'findFirst').mockResolvedValue({ id: 9 } as never);
        await emitir().emitirClienteInconforme(1, 9, 4, 7);
        expect(create).not.toHaveBeenCalled();
        await emitir().emitirClienteInconforme(1, 9, 4, 6);
        expect(find).toHaveBeenCalledWith({ where: { id: 9, companyId: 1 }, select: { id: true } });
        expect(filaCreada(create)).toMatchObject({ tipo: 'cliente_inconforme', branchId: 4, dedupeKey: 'nps:resp:9', datos: { encuestaId: 9, nps: 6 } });
    });

    it('emitirSolicitudRh con id de otra empresa → no inserta nada', async () => {
        const { create } = mockBase();
        const ot = jest.spyOn(prisma.overtimeRequest, 'findFirst').mockResolvedValue(null as never);
        const lv = jest.spyOn(prisma.leaveRequest, 'findFirst').mockResolvedValue(null as never);
        await emitir().emitirSolicitudRh(2, 'HORAS_EXTRA', 77);
        await emitir().emitirSolicitudRh(2, 'PERMISO', 78);
        expect(ot).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 77, companyId: 2 } }));
        expect(lv).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 78, companyId: 2 } }));
        expect(create).not.toHaveBeenCalled();
    });

    it('emitirSolicitudRh: sucursal de horas extra = resumen ?? usuario; permiso = su sucursal', async () => {
        const { create } = mockBase();
        const ot = jest.spyOn(prisma.overtimeRequest, 'findFirst');
        ot.mockResolvedValueOnce({ dailySummary: { branchId: 3 }, user: { branchId: 9 } } as never);
        await emitir().emitirSolicitudRh(1, 'HORAS_EXTRA', 5);
        expect(filaCreada(create)).toMatchObject({ branchId: 3, dedupeKey: 'rh:HORAS_EXTRA:5', datos: { id: 5, permiso: false }, urgente: true });
        create.mockClear();
        ot.mockResolvedValueOnce({ dailySummary: null, user: { branchId: 9 } } as never);
        await emitir().emitirSolicitudRh(1, 'HORAS_EXTRA', 6);
        expect(filaCreada(create).branchId).toBe(9);
        create.mockClear();
        jest.spyOn(prisma.leaveRequest, 'findFirst').mockResolvedValue({ branchId: 2 } as never);
        await emitir().emitirSolicitudRh(1, 'PERMISO', 7);
        expect(filaCreada(create)).toMatchObject({ branchId: 2, dedupeKey: 'rh:PERMISO:7', datos: { id: 7, permiso: true } });
    });

    it('emitirCajaDescuadrada: sucursal de la caja, clave por motivo y empresa en la consulta', async () => {
        const { create } = mockBase();
        const find = jest.spyOn(prisma.cashShift, 'findFirst').mockResolvedValue({ cashRegister: { branchId: 8 } } as never);
        await emitir().emitirCajaDescuadrada(1, 40, { diferencia: -25, tolerancia: 5, forzado: true });
        expect(find).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 40, companyId: 1 } }));
        expect(filaCreada(create)).toMatchObject({ branchId: 8, dedupeKey: 'caja:40:FORZADO', datos: { turnoId: 40, diferencia: -25, tolerancia: 5, forzado: true } });
        create.mockClear();
        await emitir().emitirCajaDescuadrada(1, 41, { diferencia: 25, tolerancia: 5, forzado: false });
        expect(filaCreada(create).dedupeKey).toBe('caja:41:RECHAZADO');
        create.mockClear();
        find.mockResolvedValue(null as never);
        await emitir().emitirCajaDescuadrada(2, 40, { diferencia: 1, tolerancia: 0, forzado: false });
        expect(create).not.toHaveBeenCalled();
    });
});

describe('ganchos desacoplados', () => {
    const OFF = process.env.DOT_CONNECTOR_ENABLED;
    afterEach(() => { process.env.DOT_CONNECTOR_ENABLED = OFF; jest.useRealTimers(); jest.dontMock('../../../dot-connector/novedades/emit'); });

    /** Carga ganchos frescos (cola vacía) con un `./emit` simulado. */
    function cargar() {
        const e = {
            emitirSolicitudRh: jest.fn<(...a: unknown[]) => Promise<void>>().mockResolvedValue(undefined),
            emitirCajaDescuadrada: jest.fn<(...a: unknown[]) => Promise<void>>().mockResolvedValue(undefined),
            emitirClienteInconforme: jest.fn<(...a: unknown[]) => Promise<void>>().mockResolvedValue(undefined),
        };
        jest.resetModules();
        jest.doMock('../../../dot-connector/novedades/emit', () => e);
        let g!: typeof import('../../../dot-connector/novedades/ganchos');
        jest.isolateModules(() => { g = require('../../../dot-connector/novedades/ganchos'); });
        const consola = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        return { g, e, consola };
    }

    it('flag apagado: los tres ganchos devuelven undefined, no llaman prisma y no requieren ./emit', () => {
        process.env.DOT_CONNECTOR_ENABLED = 'false';
        jest.resetModules();
        jest.doMock('../../../dot-connector/novedades/emit', () => { throw new Error('no'); });
        const spies = [prisma.dotNovedad, prisma.overtimeRequest, prisma.leaveRequest, prisma.cashShift, prisma.surveyResponse]
            .map((m) => jest.spyOn(m, 'findFirst' in m ? 'findFirst' : 'findMany'));
        const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        let g!: typeof import('../../../dot-connector/novedades/ganchos');
        jest.isolateModules(() => { g = require('../../../dot-connector/novedades/ganchos'); });
        expect(g.dotNovedades.solicitudRh(1, 'PERMISO', 2)).toBeUndefined();
        expect(g.dotNovedades.cajaDescuadrada(1, 2, { diferencia: 1, tolerancia: 0, forzado: false })).toBeUndefined();
        expect(g.dotNovedades.clienteInconforme(1, 2, 3, 0)).toBeUndefined();
        spies.forEach((s) => expect(s).not.toHaveBeenCalled());
        expect(log).not.toHaveBeenCalled();
    });

    it('el gancho devuelve antes de que empiece el trabajo', async () => {
        process.env.DOT_CONNECTOR_ENABLED = 'true';
        const { g, e } = cargar();
        const spy = e.emitirSolicitudRh;
        expect(g.dotNovedades.solicitudRh(1, 'HORAS_EXTRA', 5)).toBeUndefined();
        expect(spy).not.toHaveBeenCalled();
        await g.esperarNovedadesPendientes();
        expect(spy).toHaveBeenCalledWith(1, 'HORAS_EXTRA', 5);
    });

    it('concurrencia (N-3): 110 ganchos dejan 5 en vuelo y 100 en cola; 5 se descartan; al liberar se procesan 105', async () => {
        process.env.DOT_CONNECTOR_ENABLED = 'true';
        const { g, e, consola } = cargar();
        const liberar: Array<() => void> = [];
        let activos = 0; let maxActivos = 0;
        const spy = e.emitirClienteInconforme.mockImplementation(() => {
            activos += 1; maxActivos = Math.max(maxActivos, activos);
            return new Promise<void>((r) => liberar.push(() => { activos -= 1; r(); }));
        });
        for (let i = 0; i < 110; i++) g.dotNovedades.clienteInconforme(1, i, 1, 0);
        await new Promise((r) => setImmediate(r));
        expect(spy).toHaveBeenCalledTimes(5);
        const descartes = eventos(consola).filter((x) => x.event === 'novedad_descartada');
        expect(descartes).toHaveLength(5);
        expect(descartes[0]).toMatchObject({ tipo: 'cliente_inconforme' });
        const fin = g.esperarNovedadesPendientes();
        while (liberar.length < 105 || activos > 0) {
            liberar.splice(0).forEach((f) => f());
            await new Promise((r) => setImmediate(r));
            if (spy.mock.calls.length === 105 && activos === 0) break;
        }
        await fin;
        expect(spy).toHaveBeenCalledTimes(105);
        expect(maxActivos).toBeLessThanOrEqual(5);
    });

    it('esperarNovedadesPendientes(50) con un trabajo colgado → resuelve en ≤ 100 ms sin lanzar', async () => {
        process.env.DOT_CONNECTOR_ENABLED = 'true';
        const { g, e } = cargar();
        e.emitirSolicitudRh.mockImplementation(() => new Promise<void>(() => undefined));
        g.dotNovedades.solicitudRh(1, 'PERMISO', 1);
        const t0 = Date.now();
        await expect(g.esperarNovedadesPendientes(50)).resolves.toBeUndefined();
        expect(Date.now() - t0).toBeLessThan(100);
    });

    it('con timers falsos y setImmediate real el gancho sigue corriendo', async () => {
        process.env.DOT_CONNECTOR_ENABLED = 'true';
        jest.useFakeTimers({ doNotFake: ['setImmediate'] });
        const { g, e } = cargar();
        const spy = e.emitirSolicitudRh;
        g.dotNovedades.solicitudRh(1, 'PERMISO', 3);
        await g.esperarNovedadesPendientes();
        expect(spy).toHaveBeenCalledTimes(1);
    });

    it("require('./emit') que lanza síncronamente → el gancho no lanza y queda logDot", async () => {
        process.env.DOT_CONNECTOR_ENABLED = 'true';
        jest.resetModules();
        jest.doMock('../../../dot-connector/novedades/emit', () => { throw new Error('no'); });
        const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        let g!: typeof import('../../../dot-connector/novedades/ganchos');
        jest.isolateModules(() => { g = require('../../../dot-connector/novedades/ganchos'); });
        expect(() => g.dotNovedades.solicitudRh(1, 'PERMISO', 2)).not.toThrow();
        await g.esperarNovedadesPendientes();
        expect(log.mock.calls.some((c) => String(c[0]).includes('"event":"novedad_error"') && String(c[0]).includes('"tipo":"solicitud_rh_nueva"'))).toBe(true);
    });

    it('emitirX que rechaza → no hay rechazo sin manejar', async () => {
        process.env.DOT_CONNECTOR_ENABLED = 'true';
        const { g, e } = cargar();
        e.emitirCajaDescuadrada.mockRejectedValue(new Error('x'));
        const sinManejar = jest.fn();
        process.on('unhandledRejection', sinManejar);
        try {
            g.dotNovedades.cajaDescuadrada(1, 2, { diferencia: 1, tolerancia: 0, forzado: true });
            await g.esperarNovedadesPendientes();
            await new Promise((r) => setTimeout(r, 30));
            expect(sinManejar).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', sinManejar);
        }
    });

    it('llamarSinFallo atrapa la excepción síncrona del sitio de llamada', () => {
        const { g } = cargar();
        expect(() => g.llamarSinFallo(() => { throw new Error('x'); })).not.toThrow();
    });

    it('claves de dedupe', () => {
        const { g } = cargar();
        expect(g.claveRh('PERMISO', 4)).toBe('rh:PERMISO:4');
        expect(g.claveCaja(7, 'PROLONGADO')).toBe('caja:7:PROLONGADO');
        expect(g.claveEncuesta(9)).toBe('nps:resp:9');
    });
});
