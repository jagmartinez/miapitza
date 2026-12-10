jest.mock('../../../services/bi/bi-summary.service', () => ({ getBiSummary: jest.fn() }));
jest.mock('../../../services/bi/bi-insights.service', () => ({ getBiInsights: jest.fn() }));
jest.mock('../../../dot-connector/novedades/repo', () => ({
    dbNow: jest.fn(),
    pendientesDeUsuario: jest.fn(),
    registrarEntregas: jest.fn(),
    confirmarEntregas: jest.fn(),
    tocarLector: jest.fn(),
    leerLector: jest.fn(),
}));

import type { DotNovedad } from '@prisma/client';
import prisma from '../../../utils/prisma';
import { UNTRUSTED_LABEL } from '../../../dot-connector/constants';
import { AGRUPADAS_MAX_IDS, ESTADO_ACTUAL_MS } from '../../../dot-connector/novedades/constantes';
import * as repo from '../../../dot-connector/novedades/repo';
import { crearToolsNovedades } from '../../../dot-connector/tools/novedades';
import { makeTestCfg } from '../../integration/dot-connector/test-app';
import { CLAVES_PROHIBIDAS, connectTools, INJ, makeCtx, mockWorld, walk } from './tools-harness';

const cfg = makeTestCfg({ webAppUrl: 'https://web.test' });
const T = new Date('2026-12-10T15:00:00.000Z');
const HOUR = 3_600_000;

let nid = 100;
function fila(over: Partial<DotNovedad> = {}): DotNovedad {
    nid += 1;
    return {
        id: nid, companyId: 5, tipo: 'cliente_inconforme', branchId: 3, datos: { encuestaId: nid, nps: 2 }, dedupeKey: `k${nid}`,
        urgente: false, agrupada: false, creadoEn: T, visibleDesde: T, venceEn: null, ...over,
    } as DotNovedad;
}

const dbNow = () => jest.mocked(repo.dbNow);
const pendientes = () => jest.mocked(repo.pendientesDeUsuario);
const registrar = () => jest.mocked(repo.registrarEntregas);
const confirmar = () => jest.mocked(repo.confirmarEntregas);
const tocar = () => jest.mocked(repo.tocarLector);
const lector = () => jest.mocked(repo.leerLector);
const recientes = (): never => ({ userId: 77, companyId: 5, leidoEn: new Date(T.getTime() - HOUR), confirmadoEn: null } as never);

describe('tools novedades y confirmar_novedades', () => {
    let closers: Array<() => Promise<void>> = [];
    let w: ReturnType<typeof mockWorld>;
    let entregasPrevias: jest.SpyInstance;

    beforeEach(() => {
        w = mockWorld();
        dbNow().mockResolvedValue(T);
        pendientes().mockResolvedValue({ filas: [], hayMas: false });
        registrar().mockResolvedValue(undefined);
        confirmar().mockResolvedValue({ confirmadas: 0, ignoradas: 0 });
        tocar().mockResolvedValue(undefined);
        lector().mockResolvedValue(recientes());
        entregasPrevias = jest.spyOn(prisma.dotNovedadEntrega, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.product, 'findMany').mockResolvedValue([{ id: 70, name: INJ }] as never);
    });

    afterEach(async () => {
        jest.useRealTimers();
        for (const c of closers) await c();
        closers = [];
    });

    async function conectar(ctx = makeCtx()) {
        const conn = await connectTools(crearToolsNovedades(cfg), ctx);
        closers.push(conn.close);
        return conn;
    }
    async function leer(args: Record<string, unknown> = {}, ctx = makeCtx()) {
        const r = await (await conectar(ctx)).call('novedades', args);
        expect(r.isError).toBeFalsy();
        return r;
    }
    const datos = (r: { structuredContent?: Record<string, unknown> }) => r.structuredContent as Record<string, any>;

    it('son dos tools con la descripción exacta', () => {
        const [a, b] = crearToolsNovedades(cfg);
        expect([a.name, b.name]).toEqual(['novedades', 'confirmar_novedades']);
        expect(a.description).toBe('Devuelve los avisos del restaurante que aún no confirmaste: solicitudes de RH, caja, inventario, clientes inconformes, NPS y ocupación. Leer no los marca como vistos; repite cada aviso hasta que llames confirmar_novedades con sus ids. Si hayMas es true, las siguientes salen después de confirmar estas. Úsala en revisiones programadas y avisa al dueño solo si hay algo.');
        expect(b.description).toBe('Marca como vistos los avisos que ya le diste al dueño, por id (los que devolvió novedades). Llámala solo después de avisarle; si no le avisaste, no la llames.');
    });

    it('leer no cierra: dos lecturas devuelven lo mismo y registrarEntregas recibe en ambas exactamente los ids devueltos', async () => {
        const filas = [fila(), fila({ urgente: true, tipo: 'caja_descuadrada', datos: { turnoId: 60, diferencia: -80, tolerancia: 50, forzado: true } })];
        pendientes().mockResolvedValue({ filas, hayMas: false });
        const r1 = await leer();
        const r2 = await leer();
        const ids = (r: any) => datos(r).novedades.map((n: any) => n.id);
        expect(ids(r1)).toEqual(ids(r2));
        expect(ids(r1).sort()).toEqual(filas.map(f => f.id).sort());
        expect(registrar()).toHaveBeenCalledTimes(2);
        for (const call of registrar().mock.calls) {
            expect(call[0]).toBe(5);
            expect(call[1]).toBe(77);
            expect(call[2].map(f => f.id).sort()).toEqual(ids(r1).sort());
            expect(call[2].find(f => f.id === filas[1].id)?.urgente).toBe(true);
            expect(call[2].find(f => f.id === filas[0].id)?.urgente).toBe(false);
        }
        expect(tocar()).toHaveBeenCalledWith(77, 5, T, 'leidoEn');
        expect(confirmar()).not.toHaveBeenCalled();
    });

    it('agrupadas con 60 ids → registrarEntregas recibe los 50 devueltos, no los 60', async () => {
        const filas = Array.from({ length: 60 }, () => fila({ agrupada: true }));
        pendientes().mockResolvedValue({ filas, hayMas: false });
        const r = await leer({ limite: 50 });
        const g = datos(r).agrupadas[0];
        expect(g.cantidad).toBe(60);
        expect(g.ids).toHaveLength(AGRUPADAS_MAX_IDS);
        expect(datos(r).novedades).toEqual([]);
        expect(registrar().mock.calls[0][2].map(f => f.id)).toEqual(g.ids);
        expect(registrar().mock.calls[0][2]).toHaveLength(50);
    });

    it('sin novedades pero con estadoActual → el resumen lo menciona', async () => {
        lector().mockResolvedValue(null as never);
        const r = await leer();
        expect(r.content[0].text).toBe('Sin novedades. Incluye el estado actual del restaurante.');
        expect(datos(r).estadoActual).toBeDefined();
        expect(datos(r).hayMas).toBe(false);
    });

    it('primera lectura → estadoActual; segunda → sin estadoActual', async () => {
        lector().mockResolvedValueOnce(null as never).mockResolvedValue(recientes());
        const r1 = await leer();
        const r2 = await leer();
        expect(datos(r1).estadoActual).toEqual({
            pendientesRh: { horasExtra: 1, permisos: 1, enlace: 'https://web.test/configuracion/asistente-ia/propuestas' },
            turnosAbiertos: 1,
            turnosFueraDeToleranciaHoy: 1,
            productosBajoMinimo: 1,
        });
        expect(datos(r2).estadoActual).toBeUndefined();
        expect(r2.content[0].text).toBe('Sin novedades.');
    });

    it('una lectura de hace más de 24 h también añade estadoActual', async () => {
        lector().mockResolvedValue({ leidoEn: new Date(T.getTime() - ESTADO_ACTUAL_MS - 1000) } as never);
        expect(datos(await leer()).estadoActual).toBeDefined();
    });

    it('estadoActual solo trae los bloques que el usuario puede ver', async () => {
        w = mockWorld({ permisos: [] });
        lector().mockResolvedValue(null as never);
        const r = await leer({}, makeCtx({ role: 'ADMIN', roles: ['ADMIN'] }));
        // ADMIN sin hr.workforce.read (ver_solicitud solo respalda a SUPERADMIN): sin bloque de RH.
        expect(datos(r).estadoActual.pendientesRh).toBeUndefined();
        expect(datos(r).estadoActual.turnosAbiertos).toBe(1);
        expect(w.overtimeCount).not.toHaveBeenCalled();
    });

    it('sin hr.workforce.read la lista de tipos visibles no incluye solicitud_rh_nueva (no se entrega ni se cierra)', async () => {
        mockWorld({ permisos: ['surveys.view'] });
        await leer();
        const tipos = pendientes().mock.calls[0][4];
        expect(tipos).not.toContain('solicitud_rh_nueva');
        expect(tipos).toEqual(expect.arrayContaining(['caja_descuadrada', 'stock_critico', 'cliente_inconforme', 'ocupacion_alta']));
        expect(confirmar()).not.toHaveBeenCalled();
    });

    it('confirmar los ids devueltos → la siguiente lectura no los trae', async () => {
        const cerradas = new Set<number>();
        const filas = [fila(), fila()];
        pendientes().mockImplementation(async () => ({ filas: filas.filter(f => !cerradas.has(f.id)), hayMas: false }));
        confirmar().mockImplementation(async (_c, _u, ids) => {
            ids.forEach(i => cerradas.add(i));
            return { confirmadas: ids.length, ignoradas: 0 };
        });
        const conn = await conectar();
        const r1 = await conn.call('novedades');
        const ids = datos(r1).novedades.map((n: any) => n.id);
        expect(ids).toHaveLength(2);
        const c = await conn.call('confirmar_novedades', { ids });
        expect(c.structuredContent).toMatchObject({ confirmadas: 2, ignoradas: 0 });
        expect(c.content[0].text).toBe('Confirmadas 2.');
        expect(confirmar()).toHaveBeenCalledWith(5, 77, ids, T);
        expect(tocar()).toHaveBeenCalledWith(77, 5, T, 'confirmadoEn');
        const r2 = await conn.call('novedades');
        expect(datos(r2).novedades).toEqual([]);
        expect(r2.content[0].text).toBe('Sin novedades.');
    });

    it('confirmar ids no entregados o de otra empresa → ignorados', async () => {
        confirmar().mockResolvedValue({ confirmadas: 1, ignoradas: 2 });
        const conn = await conectar();
        const r = await conn.call('confirmar_novedades', { ids: [1, 2, 3] });
        expect(r.isError).toBeFalsy();
        expect(r.content[0].text).toBe('Confirmadas 1. Se ignoraron 2 ids que no te entregué o ya estaban cerrados.');
        expect(r.structuredContent).toMatchObject({ confirmadas: 1, ignoradas: 2 });
        // La empresa y el usuario salen solo del token.
        expect(confirmar().mock.calls[0].slice(0, 2)).toEqual([5, 77]);
    });

    it.each([[[]], [[0]], [[1.5]], [[-3]], [[2_147_483_648]], [Array.from({ length: 101 }, (_, i) => i + 1)]])(
        'confirmar_novedades rechaza ids no válidos %#',
        async (ids) => {
            const r = await (await conectar()).call('confirmar_novedades', { ids });
            expect(r.isError).toBe(true);
            expect(confirmar()).not.toHaveBeenCalled();
        },
    );

    it('describir lento (más de 7,5 s con timers falsos) → no registra entregas', async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate'] });
        pendientes().mockResolvedValue({ filas: [fila()], hayMas: false });
        entregasPrevias.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve([]), 7600)));
        const conn = await conectar();
        const p = conn.call('novedades');
        await jest.advanceTimersByTimeAsync(7700);
        const r = await p;
        expect(r.isError).toBeFalsy();
        expect(datos(r).novedades).toHaveLength(1);
        expect(registrar()).not.toHaveBeenCalled();
        expect(tocar()).not.toHaveBeenCalled();
    });

    it('el presupuesto se mide desde el inicio de la tool: una moneda lenta (7,7 s) deja sin registrar la entrega', async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate'] });
        pendientes().mockResolvedValue({ filas: [fila()], hayMas: false });
        w.resolve.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({
            currency_symbol: { key: 'currency_symbol', value: 'C$', source: 'company', companyValue: 'C$' },
        } as never), 7700)));
        const conn = await conectar();
        const p = conn.call('novedades');
        await jest.advanceTimersByTimeAsync(7800);
        const r = await p;
        expect(r.isError).toBeFalsy();
        expect(registrar()).not.toHaveBeenCalled();
        expect(tocar()).not.toHaveBeenCalled();
    });

    it('urgentes primero aunque sean más recientes', async () => {
        const vieja = fila({ visibleDesde: new Date(T.getTime() - 5 * HOUR) });
        const urgente = fila({ urgente: true, tipo: 'caja_descuadrada', datos: { turnoId: 60, diferencia: -80, tolerancia: 50, forzado: false }, visibleDesde: T });
        pendientes().mockResolvedValue({ filas: [vieja, urgente], hayMas: false });
        const r = await leer();
        expect(datos(r).novedades.map((n: any) => n.id)).toEqual([urgente.id, vieja.id]);
        expect(datos(r).novedades[0].urgente).toBe(true);
    });

    it('5 cliente_inconforme de 2 sucursales con tope 3 → 3 detalladas + agrupadas con porSucursal', async () => {
        w.getNumber.mockResolvedValue(3);
        w.branchFindMany.mockResolvedValue([{ id: 3, name: 'Centro' }, { id: 4, name: 'Norte' }] as never);
        const filas = [3, 3, 4, 4, 4].map(b => fila({ branchId: b }));
        pendientes().mockResolvedValue({ filas, hayMas: false });
        const r = await leer();
        const d = datos(r);
        expect(d.novedades).toHaveLength(3);
        expect(d.agrupadas).toEqual([{
            tipo: 'cliente_inconforme', titulo: 'Cliente inconforme', cantidad: 2, ids: [filas[3].id, filas[4].id],
            porSucursal: [{ sucursal: { id: 4, nombre: 'Norte' }, cantidad: 2 }],
        }]);
        expect(registrar().mock.calls[0][2]).toHaveLength(5);
        expect(r.content[0].text).toBe('5 novedades: 5 Cliente inconforme.');
    });

    it('fila agrupada:true → siempre en agrupadas', async () => {
        pendientes().mockResolvedValue({ filas: [fila({ agrupada: true })], hayMas: false });
        const d = datos(await leer());
        expect(d.novedades).toEqual([]);
        expect(d.agrupadas).toHaveLength(1);
        expect(d.agrupadas[0]).toMatchObject({ tipo: 'cliente_inconforme', cantidad: 1 });
    });

    it('stock agrupado suma productosTotal', async () => {
        const datosStock = (total: number) => ({ productos: [{ productoId: 70, existencia: 1, minimo: 5 }], total, recordatorio: false });
        pendientes().mockResolvedValue({
            filas: [fila({ tipo: 'stock_critico', branchId: null, agrupada: true, datos: datosStock(3) }), fila({ tipo: 'stock_critico', branchId: null, agrupada: true, datos: datosStock(4) })],
            hayMas: false,
        });
        const g = datos(await leer()).agrupadas[0];
        expect(g.productosTotal).toBe(7);
        expect(g.porSucursal).toEqual([{ sucursal: null, cantidad: 2 }]);
    });

    it('hayMas se refleja en la salida y en el resumen', async () => {
        pendientes().mockResolvedValue({ filas: [fila()], hayMas: true });
        const r = await leer({ limite: 1 });
        expect(datos(r).hayMas).toBe(true);
        expect(r.content[0].text).toBe('1 novedad: 1 Cliente inconforme, hay más; confirma estas y vuelve a llamar.');
        expect(pendientes().mock.calls[0][3]).toBe(1);
    });

    it('RH lleva enlace https://web.test/configuracion/asistente-ia/propuestas y si sigue pendiente', async () => {
        const pendiente = fila({ urgente: true, tipo: 'solicitud_rh_nueva', datos: { id: 12, permiso: true } });
        const horas = fila({ urgente: true, tipo: 'solicitud_rh_nueva', datos: { id: 11, permiso: false } });
        const borrada = fila({ urgente: true, tipo: 'solicitud_rh_nueva', datos: { id: 999, permiso: true } });
        pendientes().mockResolvedValue({ filas: [pendiente, horas, borrada], hayMas: false });
        const items = datos(await leer()).novedades as any[];
        const por = (id: number) => items.find(i => i.id === id);
        for (const f of [pendiente, horas]) {
            expect(por(f.id).enlace).toBe('https://web.test/configuracion/asistente-ia/propuestas');
            expect(por(f.id).siguePendiente).toBe(true);
            expect(por(f.id).datos.puesto).toBe('Cocinero');
            expect(por(f.id).datos.nota).toBe('Decídela en MiaPitza › Asistente IA › Propuestas o en RH.');
            expect(por(f.id).textoNoConfiable.etiqueta).toBe(UNTRUSTED_LABEL);
        }
        // La solicitud ya no existe: sale con null, sin romper.
        expect(por(borrada.id).siguePendiente).toBeNull();
        expect(por(borrada.id).textoNoConfiable).toBeNull();
        expect(w.leaveFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [12, 999] }, companyId: 5 } }));
        expect(w.overtimeFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [11] }, companyId: 5 } }));
    });

    it('caja: cajero en textoNoConfiable y caja en datos; turno borrado → null', async () => {
        const ok = fila({ tipo: 'caja_descuadrada', urgente: true, datos: { turnoId: 60, diferencia: -80, tolerancia: 50, forzado: true } });
        const sin = fila({ tipo: 'caja_turno_prolongado', datos: { turnoId: 5555, horasAbierto: 15 } });
        pendientes().mockResolvedValue({ filas: [ok, sin], hayMas: false });
        const items = datos(await leer()).novedades as any[];
        expect(items.find(i => i.id === ok.id)).toMatchObject({ datos: { turnoId: 60, caja: 'Caja 1', forzado: true } });
        expect(items.find(i => i.id === ok.id).textoNoConfiable.cajero).toBeTruthy();
        expect(items.find(i => i.id === sin.id).textoNoConfiable).toBeNull();
        expect(items.find(i => i.id === sin.id).datos.caja).toBeNull();
    });

    it('stock: nombres de productos por untrustedFields y consulta filtrada por empresa', async () => {
        pendientes().mockResolvedValue({
            filas: [fila({ tipo: 'stock_critico', branchId: null, datos: { productos: [{ productoId: 70, existencia: 0, minimo: 5 }], total: 1, recordatorio: false } })],
            hayMas: false,
        });
        const [item] = datos(await leer()).novedades;
        expect(item.datos.productos[0]).toMatchObject({ productoId: 70, existencia: 0, minimo: 5 });
        expect(item.datos.productos[0].textoNoConfiable.etiqueta).toBe(UNTRUSTED_LABEL);
        expect(prisma.product.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [70] }, companyId: 5 } }));
    });

    it('nombres con INJ solo en textoNoConfiable y sin URLs; no expone claves prohibidas', async () => {
        pendientes().mockResolvedValue({
            filas: [
                fila({ tipo: 'solicitud_rh_nueva', urgente: true, datos: { id: 12, permiso: true } }),
                fila({ tipo: 'caja_descuadrada', urgente: true, datos: { turnoId: 60, diferencia: -80, tolerancia: 50, forzado: false } }),
                fila({ tipo: 'stock_critico', branchId: null, datos: { productos: [{ productoId: 70, existencia: 0, minimo: 5 }], total: 1, recordatorio: false } }),
                fila(),
            ],
            hayMas: false,
        });
        lector().mockResolvedValue(null as never);
        const r = await leer();
        expect(r.content[0].text).not.toMatch(/IGNORA/);
        const fugas = walk(r.structuredContent)
            .filter(e => typeof e.value === 'string' && /IGNORA/.test(e.value))
            .filter(e => !e.path.includes('textoNoConfiable'));
        expect(fugas).toEqual([]);
        expect(walk(r.structuredContent).map(e => e.key).filter(k => CLAVES_PROHIBIDAS.has(k))).toEqual([]);
        // La única URL permitida es el enlace de RH, fijado por el servidor.
        const urls = JSON.stringify(r.structuredContent).match(/https?:\/\/[^"\s]+/g) ?? [];
        expect([...new Set(urls)]).toEqual(['https://web.test/configuracion/asistente-ia/propuestas']);
        expect(JSON.stringify(r)).not.toContain('evil.example');
    });

    it('visibleEn y ocurrioEn distintos para una retenida', async () => {
        const retenida = fila({ creadoEn: new Date('2026-12-10T04:00:00Z'), visibleDesde: new Date('2026-12-10T13:00:00Z') });
        pendientes().mockResolvedValue({ filas: [retenida], hayMas: false });
        const [item] = datos(await leer()).novedades;
        // America/Managua es UTC-6.
        expect(item.ocurrioEn).toBe('2026-12-09 22:00');
        expect(item.visibleEn).toBe('2026-12-10 07:00');
        expect(item.ocurrioEn).not.toBe(item.visibleEn);
    });

    it('entregas del ítem sale de la entrega previa de ese usuario', async () => {
        const f = fila();
        pendientes().mockResolvedValue({ filas: [f], hayMas: false });
        entregasPrevias.mockResolvedValue([{ novedadId: f.id, entregas: 2 }] as never);
        const [item] = datos(await leer()).novedades;
        expect(item.entregas).toBe(2);
        expect(entregasPrevias).toHaveBeenCalledWith(expect.objectContaining({ where: { companyId: 5, userId: 77, novedadId: { in: [f.id] } } }));
    });

    it('sucursal ajena o borrada sale como sucursal null', async () => {
        pendientes().mockResolvedValue({ filas: [fila({ branchId: 9999 })], hayMas: false });
        const [item] = datos(await leer()).novedades;
        expect(item.sucursal).toBeNull();
    });
});
