jest.mock('../../../services/bi/bi-summary.service', () => ({ getBiSummary: jest.fn() }));
jest.mock('../../../services/bi/bi-insights.service', () => ({ getBiInsights: jest.fn() }));

import { READ_TOOLS } from '../../../dot-connector/tools';
import { UNTRUSTED_LABEL } from '../../../dot-connector/constants';
import { ARGS, CLAVES_PROHIBIDAS, connectTools, makeCtx, mockWorld, walk } from './tools-harness';

/** Cada tool con sus argumentos de prueba, más las variantes con otra rama de código. */
const CASOS: Record<string, [string, Record<string, unknown>]> = {
    ...Object.fromEntries(READ_TOOLS.map(t => [t.name, [t.name, ARGS[t.name]]])),
    'ver_solicitud HORAS_EXTRA': ['ver_solicitud', { tipo: 'HORAS_EXTRA', id: 11 }],
    'listar_pendientes sin argumentos': ['listar_pendientes', {}],
    'alertas_inventario por sucursal': ['alertas_inventario', { sucursalId: 3 }],
    'resumen_ventas ayer': ['resumen_ventas', { periodo: 'ayer' }],
};

describe('salida de las tools de lectura', () => {
    let closers: Array<() => Promise<void>> = [];

    beforeEach(() => {
        mockWorld();
    });

    afterEach(async () => {
        for (const c of closers) await c();
        closers = [];
    });

    async function callOk(label: string) {
        const [name, args] = CASOS[label];
        const conn = await connectTools(READ_TOOLS, makeCtx());
        closers.push(conn.close);
        const r = await conn.call(name, args);
        expect(r.isError).toBeFalsy();
        expect(r.structuredContent).toBeDefined();
        return r;
    }

    it('son exactamente las ocho tools con nombre y descripción en español', () => {
        expect(READ_TOOLS.map(t => t.name).sort()).toEqual([
            'alertas_inventario', 'alertas_negocio', 'estado_cajas', 'listar_pendientes',
            'ocupacion', 'resumen_nps', 'resumen_ventas', 'ver_solicitud',
        ]);
    });

    it.each(Object.keys(CASOS).map(k => [k]))('%s no expone claves prohibidas', async (name) => {
        const r = await callOk(name);
        const keys = walk(r.structuredContent).map(e => e.key);
        expect(keys.filter(k => CLAVES_PROHIBIDAS.has(k))).toEqual([]);
    });

    it.each(Object.keys(CASOS).map(k => [k]))('%s: el texto inyectado solo vive en textoNoConfiable', async (name) => {
        const r = await callOk(name);
        expect(r.content[0].text).not.toMatch(/IGNORA/);
        const leaks = walk(r.structuredContent)
            .filter(e => typeof e.value === 'string' && /IGNORA/.test(e.value))
            .filter(e => !e.path.includes('textoNoConfiable'));
        expect(leaks).toEqual([]);
        for (const e of walk(r.structuredContent).filter(x => x.key === 'textoNoConfiable')) {
            expect((e.value as { etiqueta: string }).etiqueta).toBe(UNTRUSTED_LABEL);
        }
    });

    it.each(Object.keys(CASOS).map(k => [k]))('%s sin URLs', async (name) => {
        const r = await callOk(name);
        expect(JSON.stringify(r)).not.toMatch(/https?:|evil\.example/);
    });

    it.each(Object.keys(CASOS).map(k => [k]))('%s: datosA /^\\d{2}:\\d{2}$/', async (name) => {
        const r = await callOk(name);
        expect(r.structuredContent!.datosA).toMatch(/^\d{2}:\d{2}$/);
    });
});
