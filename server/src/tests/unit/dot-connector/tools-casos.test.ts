jest.mock('../../../services/bi/bi-summary.service', () => ({ getBiSummary: jest.fn() }));
jest.mock('../../../services/bi/bi-insights.service', () => ({ getBiInsights: jest.fn() }));

import { READ_TOOLS } from '../../../dot-connector/tools';
import { toSurveyViewer } from '../../../dot-connector/tools/resumen-nps';
import { getZonedDayStartOffset, zonedDateKey } from '../../../utils/timezone';
import { connectTools, makeCtx, mockWorld, TZ } from './tools-harness';

describe('casos de las tools de lectura', () => {
    let closers: Array<() => Promise<void>> = [];
    let w: ReturnType<typeof mockWorld>;

    beforeEach(() => {
        w = mockWorld();
    });

    afterEach(async () => {
        for (const c of closers) await c();
        closers = [];
    });

    async function call(name: string, args: Record<string, unknown> = {}, ctx = makeCtx()) {
        const conn = await connectTools(READ_TOOLS, ctx);
        closers.push(conn.close);
        return conn.call(name, args);
    }

    it('ver_solicitud usa getById con ctx.companyId', async () => {
        await call('ver_solicitud', { tipo: 'HORAS_EXTRA', id: 11 });
        expect(w.overtimeGetById).toHaveBeenCalledWith(11, 5);
        await call('ver_solicitud', { tipo: 'PERMISO', id: 12 });
        expect(w.leaveGetById).toHaveBeenCalledWith(12, 5);
        // Las búsquedas auxiliares también se limitan a la empresa.
        for (const c of w.userFindFirst.mock.calls) expect((c[0] as { where: { companyId: number } }).where.companyId).toBe(5);
        for (const c of w.branchFindFirst.mock.calls) expect((c[0] as { where: { companyId: number } }).where.companyId).toBe(5);
    });

    it('ver_solicitud no incluye reason de choques ni username', async () => {
        const r = await call('ver_solicitud', { tipo: 'PERMISO', id: 12 });
        expect(r.isError).toBeFalsy();
        const d = r.structuredContent as Record<string, unknown>;
        expect(JSON.stringify(d)).not.toMatch(/username|usuario_secreto|"reason"|requestedById|decisionReason/);
        const choques = d.choques as Array<Record<string, unknown>>;
        // La propia solicitud (id 12) no choca consigo misma; la 40 se agrupa en un rango.
        expect(choques).toHaveLength(1);
        expect(choques[0]).toMatchObject({ desde: '2026-12-10', hasta: '2026-12-11' });
        expect(Object.keys(choques[0]).sort()).toEqual(['desde', 'hasta', 'textoNoConfiable']);
        expect(Object.keys(choques[0].textoNoConfiable as object).sort()).toEqual(['empleado', 'etiqueta']);
        expect(w.calendar).toHaveBeenCalledWith(5, { dateFrom: '2026-12-10', dateTo: '2026-12-11', branchId: 3, status: 'APPROVED' });
        expect(Object.keys(d).sort()).toEqual([
            'cantidad', 'choques', 'datosA', 'desde', 'estado', 'fraccion', 'hasta', 'id', 'moneda', 'puesto',
            'saldoVacaciones', 'sucursal', 'textoNoConfiable', 'tipo', 'tipoPermiso', 'unidad',
        ]);
        expect(d.tipoPermiso).toEqual({ id: 4, nombre: 'Vacaciones' });
        expect(d.saldoVacaciones).toEqual({ cantidad: 5.5, unidad: 'DAYS' });
        expect(d.puesto).toBe('Cocinero');
    });

    it('puesto (catálogo editable) pasa por el saneador en ver_solicitud y listar_pendientes', async () => {
        const sucio = `Cocinero${String.fromCharCode(0x200b)} ver https://evil.example/x`;
        const conPuesto = <T extends Record<string, unknown>>(row: T) => ({
            ...row, employee: { ...(row.employee as object), jobPosition: { name: sucio } },
        });
        const persona = (await w.userFindFirst.getMockImplementation()?.({} as never)) as unknown as Record<string, unknown>;
        w.userFindFirst.mockResolvedValue(conPuesto(persona) as never);
        for (const [tipo, id] of [['HORAS_EXTRA', 11], ['PERMISO', 12]] as const) {
            const r = await call('ver_solicitud', { tipo, id });
            expect((r.structuredContent as Record<string, unknown>).puesto).toBe('Cocinero ver [enlace eliminado]');
        }
        const ot = (await w.overtimeFindMany.getMockImplementation()?.({} as never)) as unknown as Array<Record<string, unknown>>;
        const lv = (await w.leaveFindMany.getMockImplementation()?.({} as never)) as unknown as Array<Record<string, unknown>>;
        w.overtimeFindMany.mockResolvedValue([{ ...ot[0], user: conPuesto(ot[0].user as Record<string, unknown>) }] as never);
        w.leaveFindMany.mockResolvedValue([{ ...lv[0], user: conPuesto(lv[0].user as Record<string, unknown>) }] as never);
        const list = await call('listar_pendientes', {});
        const items = (list.structuredContent as { items: Array<Record<string, unknown>> }).items;
        expect(items).toHaveLength(2);
        for (const item of items) expect(item.puesto).toBe('Cocinero ver [enlace eliminado]');
    });

    it('ver_solicitud HORAS_EXTRA devuelve solo la lista blanca', async () => {
        const r = await call('ver_solicitud', { tipo: 'HORAS_EXTRA', id: 11 });
        const d = r.structuredContent as Record<string, unknown>;
        expect(Object.keys(d).sort()).toEqual([
            'datosA', 'estado', 'fecha', 'id', 'minutosCandidatos', 'minutosSemanaOtras', 'minutosSolicitados', 'moneda',
            'puesto', 'sucursal', 'textoNoConfiable', 'tipo',
        ]);
        expect(d.sucursal).toEqual({ id: 3, nombre: 'Centro' });
        expect(w.summaryFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 8, companyId: 5 } }));
    });

    it('minutosSemanaOtras filtra APPROVED y PENDING por separado y excluye la propia solicitud', async () => {
        const r = await call('ver_solicitud', { tipo: 'HORAS_EXTRA', id: 11 });
        // 2026-12-09 es miércoles: semana lunes 7 a domingo 13.
        const base = { userId: 21, dateFrom: '2026-12-07', dateTo: '2026-12-13' };
        expect(w.overtimeList).toHaveBeenCalledWith(5, expect.objectContaining({ ...base, status: 'APPROVED' }));
        expect(w.overtimeList).toHaveBeenCalledWith(5, expect.objectContaining({ ...base, status: 'PENDING' }));
        // Aprobadas: 45 (approvedMinutes); pendientes: 20 (la propia, id 11, no se cuenta).
        expect(r.structuredContent!.minutosSemanaOtras).toEqual({ aprobados: 45, pendientes: 20 });
    });

    it("id inexistente → 'Solicitud no encontrada'", async () => {
        w.overtimeGetById.mockResolvedValue(null as never);
        w.leaveGetById.mockResolvedValue(null as never);
        for (const tipo of ['HORAS_EXTRA', 'PERMISO']) {
            const r = await call('ver_solicitud', { tipo, id: 999 });
            expect(r.isError).toBe(true);
            expect(r.content[0].text).toBe('Solicitud no encontrada');
        }
    });

    it.each([
        ['listar_pendientes', { sucursalId: 66 }, (x: typeof w) => [x.overtimeFindMany, x.leaveFindMany]],
        ['resumen_ventas', { sucursalIds: [66] }, (x: typeof w) => [x.biSummary, x.cashFindFirst, x.orderGroupBy]],
        ['ocupacion', { sucursalId: 66 }, (x: typeof w) => [x.dashboard, x.hourly]],
        ['estado_cajas', { sucursalId: 66 }, (x: typeof w) => [x.cashFindMany]],
        ['alertas_inventario', { sucursalId: 66 }, (x: typeof w) => [x.lowStock]],
        ['resumen_nps', { sucursalId: 66 }, (x: typeof w) => [x.surveySummary, x.surveyResponses]],
    ] as const)("%s: sucursalId ajeno → 'Sucursal no encontrada' antes de llamar al servicio", async (name, args, spies) => {
        w.branchFindFirst.mockResolvedValue(null as never);
        const r = await call(name, args as Record<string, unknown>);
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toBe('Sucursal no encontrada');
        expect(w.branchFindFirst).toHaveBeenCalledWith({ where: { id: 66, companyId: 5 }, select: { id: true } });
        for (const s of spies(w)) expect(s).not.toHaveBeenCalled();
    });

    it("alertas_inventario: bodegaId ajeno → 'Bodega no encontrada' antes de llamar al servicio", async () => {
        w.warehouseFindFirst.mockResolvedValue(null as never);
        const r = await call('alertas_inventario', { bodegaId: 77 });
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toBe('Bodega no encontrada');
        expect(w.warehouseFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 77, companyId: 5 } }));
        expect(w.lowStock).not.toHaveBeenCalled();
    });

    it('alertas_inventario pagina con skip/take y pasa bodega y sucursal ya validadas', async () => {
        const r = await call('alertas_inventario', { bodegaId: 7, sucursalId: 3, pagina: 3, porPagina: 10 });
        expect(w.lowStock).toHaveBeenCalledWith(5, { skip: 20, take: 10 }, 7, 3);
        expect(r.structuredContent).toMatchObject({ total: 1, pagina: 3 });
        const p = (r.structuredContent!.productos as Array<Record<string, unknown>>)[0];
        expect(p).toMatchObject({ productoId: 70, existencia: 0, minimo: 5, criticidad: 'CRITICA' });
    });

    it('listar_pendientes filtra la sucursal dentro de la consulta y ordena de la más antigua', async () => {
        const r = await call('listar_pendientes', { sucursalId: 3, limite: 5 });
        const ot = w.overtimeFindMany.mock.calls[0][0] as { where: unknown; orderBy: unknown; take: number };
        expect(ot.where).toEqual({
            companyId: 5, status: 'PENDING',
            OR: [{ dailySummary: { branchId: 3 } }, { dailySummaryId: null, user: { branchId: 3 } }],
        });
        expect(ot.orderBy).toEqual({ createdAt: 'asc' });
        expect(ot.take).toBe(5);
        expect(w.overtimeCount).toHaveBeenCalledWith({ where: ot.where });
        const lv = w.leaveFindMany.mock.calls[0][0] as { where: unknown; orderBy: unknown; take: number };
        expect(lv.where).toEqual({ companyId: 5, status: 'PENDING', branchId: 3 });
        expect(lv.orderBy).toEqual({ submittedAt: 'asc' });
        expect(lv.take).toBe(5);
        expect(w.leaveCount).toHaveBeenCalledWith({ where: lv.where });
        const d = r.structuredContent as { resumen: Record<string, number>; items: Array<Record<string, unknown>> };
        expect(d.resumen).toMatchObject({ totalHorasExtra: 1, totalPermisos: 1, masAntiguaHoras: 30 });
        expect(d.items.map(i => i.tipo)).toEqual(['HORAS_EXTRA', 'PERMISO']);
        expect(d.items[0]).toMatchObject({ id: 11, sucursal: { id: 3, nombre: 'Centro' }, puesto: 'Cocinero', fecha: '2026-12-07', minutosSolicitados: 90 });
        expect(d.items[1]).toMatchObject({ id: 12, sucursal: { id: 3, nombre: 'Centro' }, fecha: { desde: '2026-12-10', hasta: '2026-12-11' }, cantidad: 2, unidad: 'DAYS' });
    });

    it('listar_pendientes TODOS mezcla ambos tipos de la más antigua a la más reciente', async () => {
        const fixture = (await w.leaveFindMany.getMockImplementation()?.({} as never)) as unknown as Array<Record<string, unknown>>;
        w.leaveFindMany.mockResolvedValue([{ ...fixture[0], submittedAt: new Date(Date.now() - 50 * 3_600_000) }] as never);
        const r = await call('listar_pendientes', {});
        const d = r.structuredContent as { resumen: Record<string, number>; items: Array<Record<string, unknown>> };
        expect(d.items.map(i => i.tipo)).toEqual(['PERMISO', 'HORAS_EXTRA']);
        expect(d.items.map(i => i.antiguedadHoras)).toEqual([50, 30]);
        expect(d.resumen.masAntiguaHoras).toBe(50);
    });

    it('listar_pendientes tipo=PERMISO no consulta horas extra', async () => {
        await call('listar_pendientes', { tipo: 'PERMISO' });
        expect(w.overtimeFindMany).not.toHaveBeenCalled();
        expect(w.leaveFindMany).toHaveBeenCalled();
    });

    it('resumen_ventas con turno abierto ayer 22:00 → diaOperativo = ayer', async () => {
        const ayer = getZonedDayStartOffset(TZ, -1);
        w.cashFindFirst.mockResolvedValue({ startDate: new Date(ayer.getTime() + 22 * 3_600_000) } as never);
        const r = await call('resumen_ventas', { periodo: 'hoy' });
        expect(r.isError).toBeFalsy();
        const ayerKey = zonedDateKey(ayer, TZ);
        const hoyKey = zonedDateKey(new Date(), TZ);
        expect(r.structuredContent).toMatchObject({ periodo: 'hoy', diaOperativo: ayerKey, rango: { desde: ayerKey, hasta: hoyKey } });
        expect(w.biSummary).toHaveBeenCalledWith(expect.objectContaining({ companyId: 5, branchIds: [], period: 'custom', from: ayerKey, to: hoyKey }), expect.any(Date));
        const cashWhere = (w.cashFindFirst.mock.calls[0][0] as { where: Record<string, unknown> }).where;
        expect(cashWhere).toMatchObject({ companyId: 5, endDate: null });
        expect(r.structuredContent!.nota).toMatch(/turno de caja abierto que empezó ayer/);
    });

    it('resumen_ventas sin turno abierto de ayer → nota null', async () => {
        const r = await call('resumen_ventas', { periodo: 'hoy' });
        expect(r.structuredContent!.nota).toBeNull();
    });

    it('resumen_ventas: un solo getBiSummary para el total y porSucursal de consultas agrupadas por empresa y rango', async () => {
        const r = await call('resumen_ventas', {});
        expect(w.biSummary).toHaveBeenCalledTimes(1);
        expect(w.biSummary).toHaveBeenCalledWith(expect.objectContaining({ companyId: 5, branchIds: [], period: 'today' }), expect.any(Date));
        expect(w.branchFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ companyId: 5, status: 'ACTIVE' }), take: 20 }));
        // Periodo actual y anterior: dos groupBy de órdenes y dos de notas de crédito.
        expect(w.orderGroupBy).toHaveBeenCalledTimes(2);
        expect(w.creditGroupBy).toHaveBeenCalledTimes(2);
        for (const c of w.orderGroupBy.mock.calls) {
            const where = (c[0] as { where: Record<string, any> }).where;
            expect(where).toMatchObject({ companyId: 5, branchId: { in: [3] }, closedAt: { not: null } });
            expect(where.closedAt.gte).toBeInstanceOf(Date);
            expect(where.closedAt.lt).toBeInstanceOf(Date);
        }
        for (const c of w.creditGroupBy.mock.calls) {
            expect((c[0] as { where: Record<string, unknown> }).where).toMatchObject({ companyId: 5, branchId: { in: [3] } });
        }
        expect(r.structuredContent).toMatchObject({
            total: { ventasNetas: { actual: 1000, anterior: 800, deltaPct: 25 }, ordenes: { actual: 10 }, ticketPromedio: { actual: 100 } },
            // 1200 − 200 de crédito = 1000 en 12 órdenes; mismo valor en el periodo anterior (mock) → delta 0.
            porSucursal: [{
                sucursal: { id: 3, nombre: 'Centro' },
                ventasNetas: { actual: 1000, anterior: 1000, deltaPct: 0 },
                ordenes: { actual: 12, anterior: 12, deltaPct: 0 },
                ticketPromedio: { actual: 83.33 },
            }],
        });
    });

    it('resumen_ventas: sucursal sin ventas → ceros y deltaPct null', async () => {
        w.orderGroupBy.mockResolvedValue([] as never);
        w.creditGroupBy.mockResolvedValue([] as never);
        const r = await call('resumen_ventas', {});
        expect((r.structuredContent!.porSucursal as Array<Record<string, unknown>>)[0]).toMatchObject({
            ventasNetas: { actual: 0, anterior: 0, deltaPct: null }, ordenes: { actual: 0 }, ticketPromedio: { actual: 0 },
        });
    });

    it.each([['semana', '7d'], ['mes', '30d']])('resumen_ventas %s → %s', async (periodo, period) => {
        await call('resumen_ventas', { periodo });
        expect(w.biSummary).toHaveBeenCalledWith(expect.objectContaining({ period, compare: 'previous' }), expect.any(Date));
    });

    it('resumen_nps pasa dateFrom y dateTo explícitos y timezone del contexto', async () => {
        const ctx = makeCtx({ timezone: 'America/Mexico_City', branchId: 3 });
        await call('resumen_nps', {}, ctx);
        const viewer = toSurveyViewer(ctx);
        expect(viewer).toEqual({ userId: 77, companyId: 5, branchId: 3, role: 'ADMIN', roles: ['ADMIN'], timezone: 'America/Mexico_City' });
        const hasta = zonedDateKey(new Date(), 'America/Mexico_City');
        const desde = zonedDateKey(getZonedDayStartOffset('America/Mexico_City', -29), 'America/Mexico_City');
        expect(w.surveySummary).toHaveBeenCalledWith(viewer, { dateFrom: desde, dateTo: hasta, branchId: undefined });
        expect(w.surveyResponses).toHaveBeenCalledWith(viewer, { dateFrom: desde, dateTo: hasta, branchId: undefined, detractorsOnly: true, pageSize: 5 });
    });

    it('resumen_nps: detractores=0 no pide respuestas; desde > hasta o rango > 366 días → error claro', async () => {
        let r = await call('resumen_nps', { detractores: 0 });
        expect(r.isError).toBeFalsy();
        expect(w.surveyResponses).not.toHaveBeenCalled();
        r = await call('resumen_nps', { desde: '2026-12-09', hasta: '2026-12-01' });
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toMatch(/fecha/i);
        r = await call('resumen_nps', { desde: '2024-01-01', hasta: '2026-12-01' });
        expect(r.isError).toBe(true);
        r = await call('resumen_nps', { desde: '2026-02-30' });
        expect(r.isError).toBe(true);
        expect(w.surveySummary).toHaveBeenCalledTimes(1);
    });

    it('resumen_nps: la respuesta detractora sale con lista blanca y sin contactPhone', async () => {
        const r = await call('resumen_nps', {});
        const det = (r.structuredContent!.detractoresRecientes as Array<Record<string, unknown>>)[0];
        expect(Object.keys(det).sort()).toEqual(['fecha', 'id', 'nps', 'sucursal', 'textoNoConfiable']);
        expect(Object.keys(det.textoNoConfiable as object).sort()).toEqual(['comentario', 'etiqueta', 'mesero']);
    });

    it('estado_cajas: turno abierto no se clasifica (clasificacion null)', async () => {
        const r = await call('estado_cajas', {});
        const turnos = r.structuredContent!.turnos as Array<Record<string, unknown>>;
        const abierto = turnos.find(t => t.id === 61)!;
        expect(abierto).toMatchObject({ estado: 'ABIERTO', diferencia: null, clasificacion: null, fueraDeTolerancia: null, cierre: null });
        const cerrado = turnos.find(t => t.id === 60)!;
        expect(cerrado).toMatchObject({ estado: 'CERRADO', diferencia: -80, clasificacion: 'FALTANTE', fueraDeTolerancia: true, caja: 'Caja 1', sucursal: { id: 3, nombre: 'Centro' } });
    });

    it('estado_cajas: tolerancia por sucursal del turno sin filtro', async () => {
        await call('estado_cajas', {});
        const where = (w.cashFindMany.mock.calls[0][0] as { where: Record<string, unknown> }).where;
        expect(w.getNumber).not.toHaveBeenCalledWith(5, 5, 'cash_reconciliation_tolerance');
        expect(where).not.toHaveProperty('cashRegister');
        expect(where.companyId).toBe(5);
        // Un turno cerrado (sucursal 3); el abierto no necesita tolerancia.
        expect(w.getNumber).toHaveBeenCalledWith(5, 3, 'cash_reconciliation_tolerance');
        expect(w.getNumber).not.toHaveBeenCalledWith(5, 4, 'cash_reconciliation_tolerance');
    });

    it('estado_cajas: el día local y los abiertos de días anteriores van en consultas y listas separadas', async () => {
        const r = await call('estado_cajas', { fecha: '2026-12-08', sucursalId: 3 });
        const calls = w.cashFindMany.mock.calls.map(c => c[0] as { where: Record<string, unknown>; take: number; orderBy: unknown });
        const day = calls.find(c => !('endDate' in c.where))!;
        const old = calls.find(c => c.where.endDate === null)!;
        expect(day.where).toEqual({
            companyId: 5, cashRegister: { branchId: 3 },
            startDate: { gte: new Date('2026-12-08T06:00:00.000Z'), lte: new Date('2026-12-09T05:59:59.999Z') },
        });
        expect(day.take).toBe(50);
        expect(old.where).toEqual({ companyId: 5, cashRegister: { branchId: 3 }, endDate: null, startDate: { lt: new Date('2026-12-08T06:00:00.000Z') } });
        expect(old.orderBy).toEqual({ startDate: 'desc' });
        expect(w.cashCount).toHaveBeenCalledWith({ where: day.where });
        expect(w.cashCount).toHaveBeenCalledWith({ where: old.where });
        const d = r.structuredContent as Record<string, any>;
        expect(d.turnos.map((x: any) => x.id)).toEqual([60, 61]);
        expect(d.turnosAbiertosAnteriores.map((x: any) => x.id)).toEqual([62]);
        expect(d.turnosAbiertosAnteriores[0]).toMatchObject({ estado: 'ABIERTO', clasificacion: null });
        expect(d).toMatchObject({ totalDelDia: 2, totalAbiertosAnteriores: 1, truncado: { turnos: false, turnosAbiertosAnteriores: false } });
        expect(r.content[0].text).toMatch(/2 turno\(s\) de caja iniciados el 2026-12-08.*1 turno\(s\) siguen abiertos desde días anteriores/);
    });

    it('estado_cajas: con más turnos que el tope marca truncado y el resumen da el total real', async () => {
        w.cashCount.mockImplementation((async (q: { where: { endDate?: unknown } }) => (q.where.endDate === null ? 30 : 75)) as never);
        const r = await call('estado_cajas', {});
        const d = r.structuredContent as Record<string, any>;
        expect(d).toMatchObject({ totalDelDia: 75, totalAbiertosAnteriores: 30, truncado: { turnos: true, turnosAbiertosAnteriores: true } });
        expect(r.content[0].text).toMatch(/75 turno\(s\).*se muestran 2.*30 turno\(s\).*se muestran 1/);
    });

    it('estado_cajas: fecha imposible → error claro', async () => {
        const r = await call('estado_cajas', { fecha: '2026-02-30' });
        expect(r.isError).toBe(true);
        expect(w.cashFindMany).not.toHaveBeenCalled();
    });

    it("alertas_negocio con moneda '$' → mensaje sin 'C$'", async () => {
        w.resolve.mockResolvedValue({ currency_symbol: { key: 'currency_symbol', value: '$', source: 'company', companyValue: '$' } } as never);
        const r = await call('alertas_negocio', {});
        const insights = r.structuredContent!.insights as Array<{ textoNoConfiable: { mensaje: string }; impacto: number; severidad: string }>;
        expect(insights).toHaveLength(1);
        expect(insights[0].textoNoConfiable.mensaje).not.toContain('C$');
        expect(insights[0].textoNoConfiable.mensaje).toContain('$ 1,234.50');
        expect(insights[0]).toMatchObject({ impacto: 1234.5, severidad: 'danger' });
        expect(insights[0]).not.toHaveProperty('action');
        expect(w.insights).toHaveBeenCalledWith({ companyId: 5, branchIds: [], period: '7d', compare: 'previous' });
    });

    it('ocupacion llama a los servicios con la sucursal validada y el periodo', async () => {
        const r = await call('ocupacion', { sucursalId: 3, periodo: 'mes' });
        expect(w.dashboard).toHaveBeenCalledWith(5, 3);
        expect(w.hourly).toHaveBeenCalledWith(5, 3, 'month');
        // Conteos absolutos sumados por hora local, las 24 h (8 y 23 fuera del antiguo 12-21).
        expect(r.structuredContent).toMatchObject({
            ocupacionActualPct: 40, periodo: 'mes', totalOrdenes: 10, horasPico: [13],
            ordenesPorHora: [{ hora: 8, ordenes: 2 }, { hora: 13, ordenes: 7 }, { hora: 23, ordenes: 1 }],
        });
        await call('ocupacion', {});
        expect(w.hourly).toHaveBeenLastCalledWith(5, undefined, 'week');
    });
});
