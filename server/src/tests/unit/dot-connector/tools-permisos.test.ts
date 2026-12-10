jest.mock('../../../services/bi/bi-summary.service', () => ({ getBiSummary: jest.fn() }));
jest.mock('../../../services/bi/bi-insights.service', () => ({ getBiInsights: jest.fn() }));
jest.mock('../../../dot-connector/novedades/repo', () => ({
    dbNow: jest.fn(), pendientesDeUsuario: jest.fn(), registrarEntregas: jest.fn(), confirmarEntregas: jest.fn(),
    tocarLector: jest.fn(), leerLector: jest.fn(),
}));

import { ROLES } from '../../../constants/roles';
import { READ_TOOLS } from '../../../dot-connector/tools';
import { crearToolsNovedades } from '../../../dot-connector/tools/novedades';
import * as repo from '../../../dot-connector/novedades/repo';
import { makeTestCfg } from '../../integration/dot-connector/test-app';
import type { ToolGate } from '../../../dot-connector/tools/registry';
import { ARGS, connectTools, makeCtx, mockWorld } from './tools-harness';

type World = ReturnType<typeof mockWorld>;

/** Tabla tool → gate (igual que la ruta HTTP) y el servicio que no debe llamarse si se niega. */
const TABLA: Array<[string, ToolGate, (w: World) => jest.SpyInstance | jest.Mock]> = [
    ['listar_pendientes', { tipo: 'permiso', permiso: 'hr.workforce.self', rolesRespaldo: Object.values(ROLES), requiereEmpresa: true }, w => w.overtimeFindMany],
    ['ver_solicitud', { tipo: 'permiso', permiso: 'hr.workforce.read', rolesRespaldo: ['SUPERADMIN'], requiereEmpresa: true }, w => w.leaveGetById],
    ['resumen_ventas', { tipo: 'roles', roles: ['SUPERADMIN', 'ADMIN'] }, w => w.biSummary],
    ['ocupacion', { tipo: 'roles', roles: ['SUPERADMIN', 'ADMIN'] }, w => w.dashboard],
    ['estado_cajas', { tipo: 'autenticado', requiereEmpresa: true }, w => w.cashFindMany],
    ['alertas_inventario', { tipo: 'autenticado', requiereEmpresa: true }, w => w.lowStock],
    ['resumen_nps', { tipo: 'permiso', permiso: 'surveys.view', rolesRespaldo: ['SUPERADMIN', 'ADMIN'], requiereEmpresa: true }, w => w.surveySummary],
    ['alertas_negocio', { tipo: 'roles', roles: ['SUPERADMIN', 'ADMIN'] }, w => w.insights],
];

describe('permisos de las tools de lectura', () => {
    let closers: Array<() => Promise<void>> = [];

    afterEach(async () => {
        for (const c of closers) await c();
        closers = [];
    });

    async function call(name: string, ctx = makeCtx(), args: Record<string, unknown> = ARGS[name]) {
        const conn = await connectTools(READ_TOOLS, ctx);
        closers.push(conn.close);
        return conn.call(name, args);
    }

    it('cada tool declara el gate de su ruta HTTP', () => {
        const gates = Object.fromEntries(READ_TOOLS.map(t => [t.name, t.gate]));
        for (const [name, gate] of TABLA) expect(gates[name]).toEqual(gate);
        expect(READ_TOOLS).toHaveLength(TABLA.length);
    });

    it.each(TABLA)('%s: sin el gate → isError y el servicio no se llama', async (name, _gate, spyOf) => {
        const w = mockWorld({ permisos: [] });
        const cajero = makeCtx({ role: 'CAJERO', roles: ['CAJERO'], branchId: 3 });
        const r = await call(name, cajero);
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toMatch(/^No tienes permiso para esta consulta/);
        expect(spyOf(w)).not.toHaveBeenCalled();
    });

    it.each([['listar_pendientes'], ['ver_solicitud']])('%s exige isCompanyWide aunque tenga el permiso', async (name) => {
        const w = mockWorld({ permisos: ['hr.workforce.self', 'hr.workforce.read'] });
        const gerente = makeCtx({ role: 'CHEF', roles: ['CHEF'], branchId: 3 });
        const r = await call(name, gerente);
        expect(r.isError).toBe(true);
        expect(w.overtimeFindMany).not.toHaveBeenCalled();
        expect(w.leaveFindMany).not.toHaveBeenCalled();
        expect(w.leaveGetById).not.toHaveBeenCalled();
    });

    it('alertas_negocio sin hr.payroll.read no consulta payrollAnomaly', async () => {
        const w = mockWorld({ permisos: [] });
        const r = await call('alertas_negocio');
        expect(r.isError).toBeFalsy();
        expect(r.structuredContent!.nomina).toEqual({ omitida: 'sin permiso hr.payroll.read' });
        expect(w.anomalyFindMany).not.toHaveBeenCalled();
        expect(w.anomalyCount).not.toHaveBeenCalled();
        expect(w.insights).toHaveBeenCalled();
    });

    it('alertas_negocio con hr.payroll.read consulta solo anomalías bloqueantes sin resolver de su empresa, sin message', async () => {
        const w = mockWorld({ permisos: ['hr.payroll.read'] });
        const r = await call('alertas_negocio');
        expect(r.isError).toBeFalsy();
        const where = { companyId: 5, blocking: true, resolvedAt: null };
        expect(w.anomalyFindMany).toHaveBeenCalledWith({
            where, select: { id: true, runId: true, code: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 20,
        });
        expect(w.anomalyCount).toHaveBeenCalledWith({ where });
        const nomina = r.structuredContent!.nomina as { total: number; anomalias: Array<Record<string, unknown>> };
        expect(nomina.total).toBe(1);
        expect(nomina.anomalias[0]).toMatchObject({ id: 90, runId: 2, codigo: 'SIN_CONTRATO' });
        expect(nomina.anomalias[0]).not.toHaveProperty('message');
    });

    describe('novedades y confirmar_novedades', () => {
        const tools = crearToolsNovedades(makeTestCfg());

        it('declaran el gate autenticado con empresa', () => {
            expect(tools.map(t => [t.name, t.gate])).toEqual([
                ['novedades', { tipo: 'autenticado', requiereEmpresa: true }],
                ['confirmar_novedades', { tipo: 'autenticado', requiereEmpresa: true }],
            ]);
        });

        it.each([['novedades', {}], ['confirmar_novedades', { ids: [1] }]])('%s: un usuario sin alcance de empresa → isError y no toca la bandeja', async (name, args) => {
            mockWorld({ permisos: [] });
            const conn = await connectTools(tools, makeCtx({ role: 'CAJERO', roles: ['CAJERO'], branchId: 3 }));
            closers.push(conn.close);
            const r = await conn.call(name, args);
            expect(r.isError).toBe(true);
            expect(r.content[0].text).toMatch(/^No tienes permiso para esta consulta/);
            expect(repo.pendientesDeUsuario).not.toHaveBeenCalled();
            expect(repo.confirmarEntregas).not.toHaveBeenCalled();
            expect(repo.dbNow).not.toHaveBeenCalled();
        });
    });
});
