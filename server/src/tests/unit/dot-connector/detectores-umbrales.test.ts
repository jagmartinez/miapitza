import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Detectores de ocupación, NPS, caja y barrido con un repositorio de estados en
 * memoria y `emit` simulado: aquí se prueba la lógica de umbrales; el
 * compare-and-set real se prueba en la integración.
 */
const RUTA = '../../../dot-connector/novedades/';
/** America/Managua = UTC-6. 18:00Z = 12:00 local; 05:00Z = 23:00 local (silencio 23-07). */
const DIA = new Date('2026-12-10T18:00:00.000Z');
const NOCHE = new Date('2026-12-11T05:00:00.000Z');
const HOUR = 3_600_000;

let estados: Map<string, { activo: boolean; episodio: number; fecha: string | null; cambioEn: Date | null }>;
let existentes: Set<string>;
let ajustes: Record<string, number>;
let emitir: jest.Mock<(e: any) => Promise<string>>;
let emitirRh: jest.Mock<(...a: any[]) => Promise<void>>;
let emitirCaja: jest.Mock<(...a: any[]) => Promise<void>>;
let prisma: any;
let SettingsScopeService: any;
let SettingService: any;
let CashArqueoService: any;
const emitidas = () => emitir.mock.calls.map((c) => c[0]);

function cargar() {
    jest.resetModules();
    estados = new Map();
    existentes = new Set();
    ajustes = {
        dot_quiet_start_hour: 23, dot_quiet_end_hour: 7, dot_nps_low_score: 6, dot_nps_drop_points: 15, dot_nps_min_responses: 10,
        dot_occupancy_high_pct: 90, dot_cash_shift_max_hours: 14, dot_cash_high_amount: 0,
    };
    emitir = jest.fn(async (e: any) => { existentes.add(e.dedupeKey); return 'creada'; });
    emitirRh = jest.fn(async () => undefined);
    emitirCaja = jest.fn(async () => undefined);
    const real = jest.requireActual(`${RUTA}repo`) as any;
    const st = (k: string) => estados.get(k);
    jest.doMock(`${RUTA}emit`, () => ({ emitirNovedad: emitir, emitirSolicitudRh: emitirRh, emitirCajaDescuadrada: emitirCaja }));
    jest.doMock(`${RUTA}repo`, () => ({
        ...real,
        asegurarEstado: async (_c: number, claves: string[]) => {
            for (const k of claves) if (!estados.has(k)) estados.set(k, { activo: false, episodio: 0, fecha: null, cambioEn: null });
        },
        listarEstados: async (_c: number, pref: string) =>
            [...estados].filter(([k]) => k.startsWith(pref)).map(([clave, v]) => ({ clave, ...v })),
        leerEstado: async (_c: number, k: string) => (st(k) ? { clave: k, ...st(k) } : null),
        reclamarFlanco: async (_c: number, k: string, now: Date) => {
            const s = st(k);
            if (!s || s.activo) return null;
            const previo = { episodio: s.episodio + 1, cambioEnAnterior: s.cambioEn, fechaAnterior: s.fecha };
            Object.assign(s, { activo: true, episodio: s.episodio + 1, cambioEn: now });
            return previo;
        },
        soltarFlanco: async (_c: number, k: string, now: Date) => {
            const s = st(k);
            if (!s?.activo) return false;
            Object.assign(s, { activo: false, cambioEn: now });
            return true;
        },
        devolverFlanco: async (_c: number, k: string, ep: number, cambioEn: Date | null, fecha: string | null) => {
            const s = st(k);
            if (!s?.activo || s.episodio !== ep) return false;
            Object.assign(s, { activo: false, episodio: ep - 1, cambioEn, fecha });
            return true;
        },
        avanzarEpisodioHasta: async (_c: number, k: string, v: number) => {
            const s = st(k);
            if (!s || s.episodio >= v) return false;
            s.episodio = v;
            return true;
        },
        clavesExistentes: async (_c: number, claves: string[]) => new Set(claves.filter((k) => existentes.has(k))),
    }));
    prisma = require('../../../utils/prisma').default;
    SettingsScopeService = require('../../../services/settings-scope.service').SettingsScopeService;
    SettingService = require('../../../services/setting.service').SettingService;
    CashArqueoService = require('../../../services/cash-arqueo.service').CashArqueoService;
    jest.spyOn(SettingsScopeService, 'getNumber').mockImplementation((async (_c: number, _b: unknown, k: string) => ajustes[k]) as never);
    jest.spyOn(SettingsScopeService, 'resolve').mockImplementation((async () =>
        Object.fromEntries(Object.entries(ajustes).map(([k, value]) => [k, { value }]))) as never);
    jest.spyOn(SettingService, 'getTimezone').mockResolvedValue('America/Managua' as never);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
}
beforeEach(cargar);
afterEach(() => { jest.restoreAllMocks(); jest.dontMock(`${RUTA}emit`); jest.dontMock(`${RUTA}repo`); });

describe('tasaOcupacion', () => {
    it('tasaOcupacion(9,10)=90; (0,0)=0 y coincide con getDashboardStats sobre el mismo fixture', async () => {
        const { tasaOcupacion } = require(`${RUTA}detectores/ocupacion`);
        expect(tasaOcupacion(9, 10)).toBe(90);
        expect(tasaOcupacion(0, 0)).toBe(0);
        expect(tasaOcupacion(1, 3)).toBe(33);
        expect(tasaOcupacion(2, 3)).toBe(67);

        const { ReportService } = require('../../../services/report.service');
        for (const [ocupadas, total] of [[9, 10], [0, 0], [2, 3]]) {
            jest.spyOn(prisma.order, 'findMany').mockResolvedValue([] as never);
            jest.spyOn(prisma.fiscalCreditNote, 'findMany').mockResolvedValue([] as never);
            jest.spyOn(prisma.order, 'count').mockResolvedValue(0 as never);
            jest.spyOn(prisma.purchaseOrder, 'count').mockResolvedValue(0 as never);
            const tablas = jest.spyOn(prisma.table, 'count');
            tablas.mockClear();
            tablas.mockResolvedValueOnce(total as never).mockResolvedValueOnce(ocupadas as never);
            const stats = await ReportService.getDashboardStats(1, 5);
            expect(tablas).toHaveBeenCalledTimes(2);
            expect(stats.occupancyRate).toBe(tasaOcupacion(ocupadas, total));
        }
    });
});

describe('detector de ocupación', () => {
    const correr = async (ocupadas: number, total = 100, now = DIA, branchId = 7) => {
        const { detectorOcupacion } = require(`${RUTA}detectores/ocupacion`);
        jest.spyOn(prisma.table, 'groupBy').mockResolvedValue([
            { branchId, status: 'OCCUPIED', _count: { _all: ocupadas } },
            { branchId, status: 'AVAILABLE', _count: { _all: total - ocupadas } },
        ] as never);
        return detectorOcupacion.correr(1, now);
    };

    it('consulta las mesas de las sucursales activas de la empresa, agrupadas', async () => {
        await correr(50);
        expect(prisma.table.groupBy).toHaveBeenCalledWith({
            by: ['branchId', 'status'], where: { companyId: 1, branch: { status: 'ACTIVE' } }, _count: { _all: true },
        });
    });

    it('histéresis 90: 92 avisa, 85 nada, 80 rearma, 91 avisa', async () => {
        expect(await correr(92)).toBe(1);
        expect(emitidas()[0]).toMatchObject({
            tipo: 'ocupacion_alta', branchId: 7, dedupeKey: 'ocup:7:1', datos: { porcentaje: 92, umbral: 90, ocupadas: 92, mesas: 100 },
        });
        expect(await correr(85)).toBe(0);
        expect(estados.get('ocup:7')!.activo).toBe(true);
        expect(await correr(80)).toBe(0);
        expect(estados.get('ocup:7')!.activo).toBe(false);
        expect(await correr(91)).toBe(1);
        expect(emitidas().map((e) => e.dedupeKey)).toEqual(['ocup:7:1', 'ocup:7:2']);
    });

    it('92 sostenido no repite el aviso', async () => {
        await correr(92); await correr(95); await correr(92);
        expect(emitir).toHaveBeenCalledTimes(1);
    });

    it('umbral 5: rearma en 0, no se queda trabado', async () => {
        ajustes.dot_occupancy_high_pct = 5;
        await correr(6);
        await correr(3); // entre 0 y 5: sigue activo
        expect(estados.get('ocup:7')!.activo).toBe(true);
        await correr(0); // umbral - 10 < 0 → rearma en 0
        expect(estados.get('ocup:7')!.activo).toBe(false);
        await correr(7);
        expect(emitidas().map((e) => e.dedupeKey)).toEqual(['ocup:7:1', 'ocup:7:2']);
    });

    it('umbral 0 = apagado: no avisa ni crea estado', async () => {
        ajustes.dot_occupancy_high_pct = 0;
        expect(await correr(100)).toBe(0);
        expect(emitir).not.toHaveBeenCalled();
        expect(estados.size).toBe(0);
    });

    it('en silencio: reclama el flanco y no emite; al salir del silencio no avisa hasta un nuevo episodio', async () => {
        await correr(95, 100, NOCHE);
        expect(emitir).not.toHaveBeenCalled();
        expect(estados.get('ocup:7')).toMatchObject({ activo: true, episodio: 1 });
        await correr(95, 100, DIA);
        expect(emitir).not.toHaveBeenCalled();
        await correr(70, 100, DIA);
        await correr(95, 100, DIA);
        expect(emitidas().map((e) => e.dedupeKey)).toEqual(['ocup:7:2']);
    });

    it('emisión con error → devuelve el flanco y la siguiente corrida avisa con la misma clave', async () => {
        emitir.mockResolvedValueOnce('error');
        expect(await correr(95)).toBe(0);
        expect(estados.get('ocup:7')).toMatchObject({ activo: false, episodio: 0 });
        expect(await correr(95)).toBe(1);
        expect(emitidas().map((e) => e.dedupeKey)).toEqual(['ocup:7:1', 'ocup:7:1']);
    });
});

describe('detector de caída del NPS', () => {
    /** n respuestas con la mezcla de promotores (10), pasivos (8) y detractores (3). */
    const fila = (branchId: number, promotores: number, pasivos: number, detractores = 0) => [
        { branchId, nps: 10, _count: { _all: promotores } },
        { branchId, nps: 8, _count: { _all: pasivos } },
        ...(detractores ? [{ branchId, nps: 3, _count: { _all: detractores } }] : []),
    ];
    const correr = async (actual: any[], anterior: any[]) => {
        const { detectorNps } = require(`${RUTA}detectores/nps`);
        const g = jest.spyOn(prisma.surveyResponse, 'groupBy')
            .mockResolvedValueOnce(actual as never).mockResolvedValueOnce(anterior as never);
        return { n: await detectorNps.correr(1, DIA), g };
    };

    it('80 → 60 con 10/10 respuestas y caída 15 → avisa; con 9 → no', async () => {
        const { n, g } = await correr(fila(7, 6, 4), fila(7, 8, 2));
        expect(g).toHaveBeenCalledTimes(2); // una consulta por periodo
        expect(n).toBe(2); // empresa y sucursal 7
        expect(emitidas().map((e) => [e.branchId, e.dedupeKey])).toEqual([[null, 'nps:baja:0:2026-12-10'], [7, 'nps:baja:7:2026-12-10']]);
        expect(emitidas()[0]).toMatchObject({ tipo: 'nps_en_baja', datos: { npsActual: 60, npsAnterior: 80, respuestasActual: 10, respuestasAnterior: 10, dias: 7 } });

        emitir.mockClear();
        const r = await correr(fila(7, 5, 4), fila(7, 8, 2)); // 9 respuestas actuales
        expect(r.n).toBe(0);
        expect(emitir).not.toHaveBeenCalled();
    });

    it('usa los periodos [hoy-6, hoy] y [hoy-13, hoy-7] en la zona de la empresa', async () => {
        const { g } = await correr([], []);
        const rangos = g.mock.calls.map((c: any) => [c[0].where.createdAt.gte.toISOString(), c[0].where.createdAt.lte.toISOString()]);
        expect(rangos).toEqual([
            ['2026-12-04T06:00:00.000Z', '2026-12-11T05:59:59.999Z'],
            ['2026-11-27T06:00:00.000Z', '2026-12-04T05:59:59.999Z'],
        ]);
    });

    it('una caída menor al umbral no avisa', async () => {
        const { n } = await correr(fila(7, 7, 3), fila(7, 8, 2)); // 70 vs 80
        expect(n).toBe(0);
    });

    it('drop 0 → sin consulta', async () => {
        ajustes.dot_nps_drop_points = 0;
        const { detectorNps } = require(`${RUTA}detectores/nps`);
        const g = jest.spyOn(prisma.surveyResponse, 'groupBy');
        expect(await detectorNps.correr(1, DIA)).toBe(0);
        expect(g).not.toHaveBeenCalled();
    });
});

describe('detector de caja', () => {
    const turno = (id: number, horasAbierto: number, startAmount = 1000, branchId = 7) => ({
        id, startDate: new Date(DIA.getTime() - horasAbierto * HOUR), startAmount, cashRegister: { branchId },
    });
    const preparar = (turnos: any[]) => {
        jest.spyOn(prisma.cashShift, 'findMany').mockResolvedValue(turnos as never);
        jest.spyOn(prisma.cashMovement, 'groupBy').mockResolvedValue([] as never);
        return require(`${RUTA}detectores/caja`).detectorCaja;
    };

    it('15 h con máximo 14 → avisa una vez; 0 → apagado', async () => {
        const d = preparar([turno(5, 15)]);
        expect(await d.correr(1, DIA)).toBe(1);
        expect(emitidas()[0]).toMatchObject({
            tipo: 'caja_turno_prolongado', branchId: 7, dedupeKey: 'caja:5:PROLONGADO', datos: { turnoId: 5, horasAbierto: 15 },
        });
        expect(await d.correr(1, DIA)).toBe(0);
        expect(emitir).toHaveBeenCalledTimes(1);
        ajustes.dot_cash_shift_max_hours = 0;
        const apagado = preparar([turno(6, 40)]);
        expect(await apagado.correr(1, DIA)).toBe(0);
        expect(emitir).toHaveBeenCalledTimes(1);
    });

    it('revisa primero los turnos más recientes (los huérfanos viejos no los desplazan)', async () => {
        await preparar([turno(5, 13)]).correr(1, DIA);
        expect((prisma.cashShift.findMany as jest.Mock).mock.calls[0][0]).toMatchObject({
            where: { companyId: 1, endDate: null }, orderBy: { id: 'desc' }, take: 100,
        });
    });

    it('una sola lectura de ajustes por sucursal (no una por parámetro)', async () => {
        const resolver = jest.spyOn(SettingsScopeService, 'resolve');
        const lecturas = jest.spyOn(SettingsScopeService, 'getNumber');
        await preparar([turno(5, 15), turno(6, 15, 1000, 8)]).correr(1, DIA);
        expect(resolver.mock.calls.map((c: any[]) => c[1]).sort()).toEqual([7, 8]);
        expect(lecturas).not.toHaveBeenCalled();
    });

    it('13 h con máximo 14 → nada', async () => {
        expect(await preparar([turno(5, 13)]).correr(1, DIA)).toBe(0);
    });

    it('efectivo: tope 0 → sin consulta', async () => {
        const d = preparar([turno(5, 1)]);
        await d.correr(1, DIA);
        expect(prisma.cashMovement.groupBy).not.toHaveBeenCalled();
    });

    it('efectivo: 31000 con tope 30000 avisa; 45000 nada; 61000 avisa; usa una sola groupBy', async () => {
        ajustes.dot_cash_high_amount = 30000;
        const d = preparar([turno(5, 1, 1000), turno(6, 1, 500)]);
        const movs = (shiftId: number, entra: number, sale = 0) => [
            { shiftId, type: 'IN', _sum: { amount: entra } }, ...(sale ? [{ shiftId, type: 'OUT', _sum: { amount: sale } }] : []),
        ];
        const g = prisma.cashMovement.groupBy as jest.Mock<any>;
        g.mockResolvedValue([...movs(5, 40000, 9000), ...movs(6, 100)] as never); // 5: 1000+40000-9000 = 32000; 6: 600
        expect(await d.correr(1, DIA)).toBe(1);
        expect(g).toHaveBeenCalledTimes(1);
        expect(g.mock.calls[0][0]).toMatchObject({ by: ['shiftId', 'type'], where: { shiftId: { in: [5, 6] } } });
        expect(emitidas()[0]).toMatchObject({
            tipo: 'caja_efectivo_alto', dedupeKey: 'caja:5:EFECTIVO:1', datos: { turnoId: 5, efectivoEsperado: 32000, tope: 30000 },
        });
        g.mockResolvedValue(movs(5, 44000) as never); // 45000: misma banda
        expect(await d.correr(1, DIA)).toBe(0);
        g.mockResolvedValue(movs(5, 60000) as never); // 61000
        expect(await d.correr(1, DIA)).toBe(1);
        expect(emitidas().map((e) => e.dedupeKey)).toEqual(['caja:5:EFECTIVO:1', 'caja:5:EFECTIVO:2']);
    });

    it('sin turnos abiertos → no consulta nada más', async () => {
        const d = preparar([]);
        expect(await d.correr(1, DIA)).toBe(0);
        expect(SettingsScopeService.resolve).not.toHaveBeenCalled();
    });

    it('el tope y el máximo son de la sucursal de cada turno', async () => {
        ajustes.dot_cash_high_amount = 0;
        (SettingsScopeService.resolve as jest.Mock<any>).mockImplementation((async (_c: number, b: number | null) =>
            Object.fromEntries(Object.entries(ajustes).map(([k, value]) => [k, { value: k === 'dot_cash_shift_max_hours' && b === 8 ? 5 : value }]))) as never);
        const d = preparar([turno(5, 6, 1000, 7), turno(6, 6, 1000, 8)]);
        expect(await d.correr(1, DIA)).toBe(1);
        expect(emitidas()[0]).toMatchObject({ dedupeKey: 'caja:6:PROLONGADO', branchId: 8 });
    });
});

describe('barrido de respaldo', () => {
    const preparar = (o: { horas?: number[]; permisos?: number[]; cierres?: Array<{ id: number; difference: number }>; maxEncuesta?: number | null; encuestas?: any[] } = {}) => {
        jest.spyOn(prisma.overtimeRequest, 'findMany').mockResolvedValue((o.horas ?? []).map((id) => ({ id })) as never);
        jest.spyOn(prisma.leaveRequest, 'findMany').mockResolvedValue((o.permisos ?? []).map((id) => ({ id })) as never);
        jest.spyOn(prisma.cashShift, 'findMany').mockResolvedValue((o.cierres ?? []) as never);
        jest.spyOn(CashArqueoService, 'resolveTolerance').mockResolvedValue(5 as never);
        jest.spyOn(prisma.surveyResponse, 'aggregate').mockResolvedValue({ _max: { id: o.maxEncuesta ?? null } } as never);
        jest.spyOn(prisma.surveyResponse, 'findMany').mockResolvedValue((o.encuestas ?? []) as never);
        return require(`${RUTA}detectores/barrido`).detectorBarrido;
    };

    it('solo emite las claves que faltan', async () => {
        existentes.add('rh:HORAS_EXTRA:1');
        existentes.add('caja:30:FORZADO');
        const d = preparar({ horas: [1, 2], permisos: [9], cierres: [{ id: 30, difference: -50 }, { id: 31, difference: -70 }] });
        await d.correr(1, DIA);
        expect(emitirRh.mock.calls.map((c) => c.slice(1))).toEqual([['HORAS_EXTRA', 2], ['PERMISO', 9]]);
        expect(emitirCaja).toHaveBeenCalledTimes(1);
        expect(emitirCaja).toHaveBeenCalledWith(1, 31, { diferencia: -70, tolerancia: 5, forzado: true });
    });

    it('la ventana es de 2 h y solo toma pendientes y cierres forzados de la empresa', async () => {
        const d = preparar();
        await d.correr(1, DIA);
        const desde = new Date(DIA.getTime() - 2 * HOUR);
        expect(prisma.overtimeRequest.findMany.mock.calls[0][0].where).toEqual({ companyId: 1, status: 'PENDING', createdAt: { gte: desde } });
        expect(prisma.leaveRequest.findMany.mock.calls[0][0].where).toEqual({ companyId: 1, status: 'PENDING', submittedAt: { gte: desde } });
        expect(prisma.cashShift.findMany.mock.calls[0][0].where).toEqual({ companyId: 1, forceClosed: true, endDate: { gte: desde } });
    });

    it('encuestas: la primera vez se inicializa con max(id) y no emite nada', async () => {
        const d = preparar({ maxEncuesta: 40, encuestas: [{ id: 41, branchId: 1, nps: 2 }] });
        expect(await d.correr(1, DIA)).toBe(0);
        expect(emitir).not.toHaveBeenCalled();
        expect(estados.get('barrido:encuestas')!.episodio).toBe(40);
    });

    it('barrido de encuestas: un error en la 2ª de 3 → ultimoId queda en la 1ª', async () => {
        const d = preparar({ maxEncuesta: 40 });
        await d.correr(1, DIA); // inicializa en 40
        jest.spyOn(prisma.surveyResponse, 'findMany').mockResolvedValue([
            { id: 41, branchId: 1, nps: 2 }, { id: 42, branchId: 1, nps: 3 }, { id: 43, branchId: 2, nps: 1 },
        ] as never);
        emitir.mockImplementation((async (e: any) => (e.dedupeKey === 'nps:resp:42' ? 'error' : 'creada')) as never);
        expect(await d.correr(1, DIA)).toBe(1);
        expect(emitidas().map((e) => e.dedupeKey)).toEqual(['nps:resp:41', 'nps:resp:42']);
        expect(estados.get('barrido:encuestas')!.episodio).toBe(41);
        expect((prisma.surveyResponse.findMany as any).mock.calls[0][0].where).toEqual({
            companyId: 1, id: { gt: 40 }, nps: { lte: 6 }, createdAt: { gte: new Date(DIA.getTime() - 2 * HOUR) },
        });
    });

    it('barrido de encuestas: solo mira las de las últimas 2 h (reloj de la corrida), no las de antes de una caída larga', async () => {
        const d = preparar({ maxEncuesta: 40 });
        await d.correr(1, DIA);
        const find = jest.spyOn(prisma.surveyResponse, 'findMany').mockResolvedValue([] as never);
        const luego = new Date(DIA.getTime() + 10 * HOUR);
        await d.correr(1, luego);
        expect((find.mock.calls[0][0] as any).where.createdAt).toEqual({ gte: new Date(luego.getTime() - 2 * HOUR) });
    });

    it('barrido de encuestas: sin errores avanza hasta la última', async () => {
        const d = preparar({ maxEncuesta: 40 });
        await d.correr(1, DIA);
        jest.spyOn(prisma.surveyResponse, 'findMany').mockResolvedValue([{ id: 45, branchId: 1, nps: 2 }, { id: 47, branchId: 1, nps: 0 }] as never);
        expect(await d.correr(1, DIA)).toBe(2);
        expect(estados.get('barrido:encuestas')!.episodio).toBe(47);
    });
});
