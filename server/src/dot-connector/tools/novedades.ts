import { z } from 'zod';
import type { DotNovedad } from '@prisma/client';
import { SettingsScopeService } from '../../services/settings-scope.service';
import type { DotConfig } from '../config';
import { TOOL_BUDGET_MS } from '../constants';
import { CATALOGO, type TipoNovedad } from '../novedades/catalogo';
import { AGRUPADAS_MAX_IDS, ESTADO_ACTUAL_MS, NOVEDADES_DEFAULT, NOVEDADES_MAX } from '../novedades/constantes';
import { describir } from '../novedades/describir';
import { estadoActual } from '../novedades/estado-actual';
import {
    confirmarEntregas, dbNow, leerLector, pendientesDeUsuario, registrarEntregas, tocarLector,
} from '../novedades/repo';
import { alertasInventario } from './alertas-inventario';
import { branchNames, MAX_ID, sucursalOf } from './common';
import { estadoCajas } from './estado-cajas';
import { ocupacion } from './ocupacion';
import { gateDenegado, type ReadToolDef, type ToolGate } from './registry';
import { resumenNps } from './resumen-nps';
import { verSolicitud } from './ver-solicitud';

/** Gate de la tool de lectura que respalda a cada tipo: quien no puede leer el área no recibe sus avisos. */
const GATE_POR_TOOL: Record<string, ToolGate> = {
    ver_solicitud: verSolicitud.gate,
    estado_cajas: estadoCajas.gate,
    alertas_inventario: alertasInventario.gate,
    resumen_nps: resumenNps.gate,
    ocupacion: ocupacion.gate,
};

/** Cierre del presupuesto: con menos de esto no se marca nada como entregado (el cliente quizá no recibió la respuesta). */
const MARGEN_REGISTRO_MS = 500;

const shapeNovedades = {
    limite: z.number().int().min(1).max(NOVEDADES_MAX).default(NOVEDADES_DEFAULT).describe('Máximo de avisos a devolver'),
};
const shapeConfirmar = {
    ids: z.array(z.number().int().positive().max(MAX_ID)).min(1).max(100).describe('Ids de los avisos que ya le diste al dueño'),
};

interface Agrupada {
    tipo: TipoNovedad;
    titulo: string;
    cantidad: number;
    ids: number[];
    porSucursal: Array<{ sucursal: { id: number; nombre: string } | null; cantidad: number }>;
    productosTotal?: number;
}

function agrupar(filas: DotNovedad[], nombres: Map<number, string>): Agrupada[] {
    const porTipo = new Map<TipoNovedad, DotNovedad[]>();
    for (const f of filas) {
        const tipo = f.tipo as TipoNovedad;
        porTipo.set(tipo, [...(porTipo.get(tipo) ?? []), f]);
    }
    return [...porTipo.entries()].map(([tipo, lista]) => {
        const sucursales = new Map<number | null, number>();
        for (const f of lista) sucursales.set(f.branchId, (sucursales.get(f.branchId) ?? 0) + 1);
        const g: Agrupada = {
            tipo,
            titulo: CATALOGO[tipo]?.titulo ?? tipo,
            cantidad: lista.length,
            ids: lista.slice(0, AGRUPADAS_MAX_IDS).map((f) => f.id),
            porSucursal: [...sucursales.entries()].map(([b, cantidad]) => ({ sucursal: sucursalOf(b, nombres), cantidad })),
        };
        if (tipo === 'stock_critico') {
            g.productosTotal = lista.reduce((s, f) => {
                const total = (f.datos as { total?: unknown } | null)?.total;
                return s + (typeof total === 'number' ? total : 0);
            }, 0);
        }
        return g;
    });
}

function crearNovedades(cfg: DotConfig): ReadToolDef<typeof shapeNovedades> {
    return {
        name: 'novedades',
        title: 'Novedades del restaurante',
        description:
            'Devuelve los avisos del restaurante que aún no confirmaste: solicitudes de RH, caja, inventario, clientes inconformes, NPS y ocupación. Leer no los marca como vistos; repite cada aviso hasta que llames confirmar_novedades con sus ids. Si hayMas es true, las siguientes salen después de confirmar estas. Úsala en revisiones programadas y avisa al dueño solo si hay algo.',
        inputSchema: shapeNovedades,
        gate: { tipo: 'autenticado', requiereEmpresa: true },
        async run(args, t) {
            const inicio = t.inicioMs ?? Date.now();
            const { companyId, userId } = t.ctx;
            const now = await dbNow();

            // Lo que el usuario no puede ver por permiso ni se entrega ni se cierra: vuelve si recupera el permiso.
            const porTool = new Map<string, boolean>();
            for (const tool of new Set(Object.values(CATALOGO).map((d) => d.tool))) {
                porTool.set(tool, (await gateDenegado(GATE_POR_TOOL[tool], t.ctx)) === null);
            }
            const visibles = (Object.keys(CATALOGO) as TipoNovedad[]).filter((tipo) => porTool.get(CATALOGO[tipo].tool) === true);
            const visiblesSet = new Set<TipoNovedad>(visibles);

            const [{ filas: pagina, hayMas }, maxPorTipo, lector] = await Promise.all([
                pendientesDeUsuario(companyId, userId, now, args.limite, visibles),
                SettingsScopeService.getNumber(companyId, null, 'dot_alerts_max_per_type'),
                leerLector(userId),
            ]);
            // Las urgentes van primero (el repositorio ya las ordena; el orden relativo se conserva).
            const filas = [...pagina].sort((a, b) => Number(b.urgente) - Number(a.urgente));

            const detalladas: DotNovedad[] = [];
            const resto: DotNovedad[] = [];
            const contados = new Map<string, number>();
            for (const f of filas) {
                const n = contados.get(f.tipo) ?? 0;
                if (!f.agrupada && n < maxPorTipo) {
                    detalladas.push(f);
                    contados.set(f.tipo, n + 1);
                } else resto.push(f);
            }

            const [novedades, nombres, estado] = await Promise.all([
                describir(t, detalladas, cfg),
                branchNames(t, resto.map((f) => f.branchId)),
                !lector || lector.leidoEn.getTime() < now.getTime() - ESTADO_ACTUAL_MS ? estadoActual(t, visiblesSet, cfg) : undefined,
            ]);
            const agrupadas = agrupar(resto, nombres);

            // Solo se marca lo que sale en la respuesta; lo que no cabe (más de AGRUPADAS_MAX_IDS) no se entrega.
            const urgentes = new Map(filas.map((f) => [f.id, f.urgente]));
            const entregados = [...novedades.map((n) => n.id), ...agrupadas.flatMap((g) => g.ids)];
            if (Date.now() - inicio <= TOOL_BUDGET_MS - MARGEN_REGISTRO_MS) {
                await registrarEntregas(companyId, userId, entregados.map((id) => ({ id, urgente: urgentes.get(id) === true })), now);
                await tocarLector(userId, companyId, now, 'leidoEn');
            }

            const conteo = new Map<string, number>();
            for (const f of filas) {
                const titulo = CATALOGO[f.tipo as TipoNovedad]?.titulo ?? f.tipo;
                conteo.set(titulo, (conteo.get(titulo) ?? 0) + 1);
            }
            let resumen = filas.length === 0
                ? 'Sin novedades.'
                : `${filas.length} ${filas.length === 1 ? 'novedad' : 'novedades'}: ${[...conteo.entries()].map(([titulo, n]) => `${n} ${titulo}`).join(', ')}${hayMas ? ', hay más; confirma estas y vuelve a llamar' : ''}.`;
            if (estado) resumen += ' Incluye el estado actual del restaurante.';

            return {
                resumen,
                datos: { novedades, agrupadas, hayMas, ...(estado ? { estadoActual: estado } : {}) },
            };
        },
    };
}

const confirmarNovedades: ReadToolDef<typeof shapeConfirmar> = {
    name: 'confirmar_novedades',
    title: 'Confirmar novedades',
    description:
        'Marca como vistos los avisos que ya le diste al dueño, por id (los que devolvió novedades). Llámala solo después de avisarle; si no le avisaste, no la llames.',
    inputSchema: shapeConfirmar,
    gate: { tipo: 'autenticado', requiereEmpresa: true },
    async run(args, t) {
        const { companyId, userId } = t.ctx;
        const now = await dbNow();
        const { confirmadas, ignoradas } = await confirmarEntregas(companyId, userId, args.ids, now);
        await tocarLector(userId, companyId, now, 'confirmadoEn');
        return {
            resumen: `Confirmadas ${confirmadas}.${ignoradas > 0 ? ` Se ignoraron ${ignoradas} ids que no te entregué o ya estaban cerrados.` : ''}`,
            datos: { confirmadas, ignoradas },
        };
    },
};

/** `[novedades, confirmar_novedades]`: no entran en `READ_TOOLS`; las registra `registerReadTools` con el scope de lectura. */
export function crearToolsNovedades(cfg: DotConfig): ReadToolDef<any>[] {
    return [crearNovedades(cfg), confirmarNovedades];
}
