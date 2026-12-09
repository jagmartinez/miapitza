import { z } from 'zod';
import prisma from '../../utils/prisma';
import { getBiSummary, type BiSummary, type Money } from '../../services/bi/bi-summary.service';
import type { BiQuery } from '../../services/bi/bi-range';
import { SettingService } from '../../services/setting.service';
import { getZonedDayBounds, getZonedDayStartOffset, zonedDateKey } from '../../utils/timezone';
import type { ReadToolDef } from './registry';
import { resolveBranchIds } from './scope';
import { addDaysKey, MAX_ID } from './common';

const shape = {
    periodo: z.enum(['hoy', 'ayer', 'semana', 'mes']).default('hoy').describe('Periodo a resumir'),
    sucursalIds: z.array(z.number().int().positive().max(MAX_ID)).max(20).optional().describe('Solo estas sucursales'),
};

const MAX_BRANCHES = 20;
const CONCURRENCY = 4;

function metric(m: Money | undefined) {
    return { actual: m?.current ?? 0, anterior: m?.previous ?? 0, deltaPct: m?.deltaPct ?? null };
}

function totals(s: BiSummary) {
    return { ventasNetas: metric(s.netSales), ordenes: metric(s.orders), ticketPromedio: metric(s.avgTicket) };
}

/** `fn` sobre cada elemento con a lo sumo `n` en curso, conservando el orden. */
async function mapPool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
    const out = new Array<R>(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
    return out;
}

export const resumenVentas: ReadToolDef<typeof shape> = {
    name: 'resumen_ventas',
    title: 'Resumen de ventas',
    description: 'Resume las ventas netas, el número de órdenes y el ticket promedio de hoy, ayer, la semana o el mes, comparados con el periodo anterior y desglosados por sucursal.',
    inputSchema: shape,
    gate: { tipo: 'roles', roles: ['SUPERADMIN', 'ADMIN'] },
    async run(args, t) {
        const companyId = t.ctx.companyId;
        const branchIds = await resolveBranchIds(t, args.sucursalIds);
        // Las claves de día se calculan en la zona con la que BI interpreta `from`/`to`.
        const tz = await SettingService.getTimezone(companyId);
        const now = new Date();
        const hoy = zonedDateKey(now, tz);
        const ayer = addDaysKey(hoy, -1);

        // Día operativo: un turno de caja aún abierto que empezó ayer (cruzó la medianoche).
        // Se toma el más reciente; un turno olvidado de días atrás no alarga "hoy".
        const open = await prisma.cashShift.findFirst({
            where: {
                companyId,
                endDate: null,
                startDate: { gte: getZonedDayStartOffset(tz, -1, now), lt: getZonedDayBounds(tz, now).start },
                ...(branchIds.length ? { cashRegister: { branchId: { in: branchIds } } } : {}),
            },
            orderBy: { startDate: 'desc' },
            select: { startDate: true },
        });
        const diaOperativo = open ? zonedDateKey(open.startDate, tz) : hoy;

        let base: Pick<BiQuery, 'period' | 'from' | 'to'>;
        let rango: { desde: string; hasta: string };
        switch (args.periodo) {
            case 'ayer':
                base = { period: 'custom', from: ayer, to: ayer };
                rango = { desde: ayer, hasta: ayer };
                break;
            case 'semana':
                base = { period: '7d' };
                rango = { desde: addDaysKey(hoy, -6), hasta: hoy };
                break;
            case 'mes':
                base = { period: '30d' };
                rango = { desde: addDaysKey(hoy, -29), hasta: hoy };
                break;
            default:
                base = diaOperativo < hoy ? { period: 'custom', from: diaOperativo, to: hoy } : { period: 'today' };
                rango = { desde: diaOperativo, hasta: hoy };
        }
        const query = (ids: number[]): BiQuery => ({ companyId, branchIds: ids, compare: 'previous', ...base });

        const branches = await prisma.branch.findMany({
            where: { companyId, status: 'ACTIVE', ...(branchIds.length ? { id: { in: branchIds } } : {}) },
            select: { id: true, name: true },
            orderBy: { name: 'asc' },
            take: MAX_BRANCHES,
        });
        const [total, ...perBranch] = await mapPool([branchIds, ...branches.map(b => [b.id])], CONCURRENCY, ids => getBiSummary(query(ids), now));

        const t0 = totals(total);
        return {
            resumen: `Ventas netas ${t.moneda} ${t0.ventasNetas.actual} en ${t0.ordenes.actual} órdenes (${rango.desde} a ${rango.hasta}).`,
            datos: {
                periodo: args.periodo,
                diaOperativo,
                rango,
                total: t0,
                porSucursal: branches.map((b, i) => ({ sucursal: { id: b.id, nombre: b.name }, ...totals(perBranch[i]) })),
            },
        };
    },
};
