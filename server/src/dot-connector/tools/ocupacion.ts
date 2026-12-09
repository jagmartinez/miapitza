import { z } from 'zod';
import { ReportService, type ReportPeriod } from '../../services/report.service';
import type { ReadToolDef } from './registry';
import { resolveBranchIds } from './scope';
import { MAX_ID } from './common';

const shape = {
    sucursalId: z.number().int().positive().max(MAX_ID).optional().describe('Solo esta sucursal'),
    periodo: z.enum(['hoy', 'semana', 'mes']).default('semana').describe('Periodo del mapa de órdenes por hora'),
};

const PERIODS: Record<'hoy' | 'semana' | 'mes', ReportPeriod> = { hoy: 'today', semana: 'week', mes: 'month' };

export const ocupacion: ReadToolDef<typeof shape> = {
    name: 'ocupacion',
    title: 'Ocupación de mesas',
    description: 'Indica el porcentaje de mesas ocupadas en este momento y cuántas órdenes hubo por hora en el periodo.',
    inputSchema: shape,
    gate: { tipo: 'roles', roles: ['SUPERADMIN', 'ADMIN'] },
    async run(args, t) {
        const companyId = t.ctx.companyId;
        const [branchId] = await resolveBranchIds(t, args.sucursalId ? [args.sucursalId] : undefined);
        const [stats, heatmap] = await Promise.all([
            ReportService.getDashboardStats(companyId, branchId),
            ReportService.getOccupancyHeatmap(companyId, branchId, PERIODS[args.periodo]),
        ]);
        // El servicio normaliza cada celda (día de la semana × hora, de 12 a 21 h) contra la
        // hora con más órdenes del periodo: 100 = pico. No son conteos absolutos.
        const celdas = heatmap.filter(c => c.value > 0).map(c => ({ dia: c.day, hora: c.hour, indice: c.value }));
        const pico = celdas.filter(c => c.indice === 100).map(c => ({ dia: c.dia, hora: c.hora }));
        return {
            resumen: `Ocupación actual: ${stats.occupancyRate}% de las mesas.`
                + (pico.length ? ` Hora pico del periodo: ${pico[0].dia} ${pico[0].hora}:00.` : ' Sin órdenes en el periodo.'),
            datos: {
                periodo: args.periodo,
                ocupacionActualPct: stats.occupancyRate,
                ordenesPorHora: {
                    escala: 'índice 0-100 relativo a la hora con más órdenes del periodo (100 = pico); horas de 12 a 21',
                    horasPico: pico,
                    celdas,
                },
            },
        };
    },
};
