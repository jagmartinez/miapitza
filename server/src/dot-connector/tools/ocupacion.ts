import { z } from 'zod';
import { ReportService, type ReportPeriod } from '../../services/report.service';
import type { ReadToolDef } from './registry';
import { resolveBranchIds } from './scope';
import { MAX_ID } from './common';

const shape = {
    sucursalId: z.number().int().positive().max(MAX_ID).optional().describe('Solo esta sucursal'),
    periodo: z.enum(['hoy', 'semana', 'mes']).default('semana').describe('Periodo de las órdenes por hora'),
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
        const [stats, cells] = await Promise.all([
            ReportService.getDashboardStats(companyId, branchId),
            ReportService.getHourlyOrderCounts(companyId, branchId, PERIODS[args.periodo]),
        ]);
        // Conteos absolutos de órdenes cobradas por hora local del día (0-23), sumando los días del periodo.
        const porHora = new Map<number, number>();
        for (const c of cells) porHora.set(c.hour, (porHora.get(c.hour) ?? 0) + c.count);
        const ordenesPorHora = [...porHora.entries()].sort(([a], [b]) => a - b).map(([hora, ordenes]) => ({ hora, ordenes }));
        const totalOrdenes = ordenesPorHora.reduce((s, h) => s + h.ordenes, 0);
        const max = Math.max(0, ...ordenesPorHora.map(h => h.ordenes));
        const horasPico = ordenesPorHora.filter(h => max > 0 && h.ordenes === max).map(h => h.hora);
        return {
            resumen: `Ocupación actual: ${stats.occupancyRate}% de las mesas. ${totalOrdenes} orden(es) cobradas en el periodo`
                + (horasPico.length ? `; hora con más órdenes: ${horasPico[0]}:00 (${max}).` : '.'),
            datos: {
                periodo: args.periodo,
                ocupacionActualPct: stats.occupancyRate,
                totalOrdenes,
                horasPico,
                ordenesPorHora,
            },
        };
    },
};
