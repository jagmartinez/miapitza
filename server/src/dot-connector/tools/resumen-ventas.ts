import { z } from 'zod';
import prisma from '../../utils/prisma';
import { getBiSummary, type BiSummary, type Money } from '../../services/bi/bi-summary.service';
import { resolveBiRange, type BiQuery } from '../../services/bi/bi-range';
import { fiscalGrossWhere } from '../../services/report.service';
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

const round2 = (n: number) => Math.round(n * 100) / 100;

function metric(m: Money | undefined) {
    return { actual: m?.current ?? 0, anterior: m?.previous ?? 0, deltaPct: m?.deltaPct ?? null };
}

/** Misma fórmula que `money()` de BI: deltaPct null si el anterior es 0. */
function compare(current: number, previous: number) {
    return {
        actual: round2(current),
        anterior: round2(previous),
        deltaPct: previous === 0 ? null : round2(((current - previous) / Math.abs(previous)) * 100),
    };
}

function totals(s: BiSummary) {
    return { ventasNetas: metric(s.netSales), ordenes: metric(s.orders), ticketPromedio: metric(s.avgTicket) };
}

type Agg = { net: number; orders: number };

/**
 * Ventas netas y órdenes por sucursal en [from, to) con la definición de BI
 * (`loadBiFacts` + `totalsInInterval`): órdenes de venta fiscal bruta por
 * `closedAt` menos notas de crédito por `issuedAt`. Dos consultas agrupadas.
 */
async function salesByBranch(companyId: number, branchIds: number[], from: Date, to: Date): Promise<Map<number, Agg>> {
    const out = new Map<number, Agg>();
    if (branchIds.length === 0) return out;
    const [orders, credits] = await Promise.all([
        prisma.order.groupBy({
            by: ['branchId'],
            where: { companyId, branchId: { in: branchIds }, ...fiscalGrossWhere({ gte: from, lt: to }) },
            _sum: { total: true },
            _count: { _all: true },
        }),
        prisma.fiscalCreditNote.groupBy({
            by: ['branchId'],
            where: { companyId, branchId: { in: branchIds }, issuedAt: { gte: from, lt: to } },
            _sum: { total: true },
        }),
    ]);
    for (const o of orders) out.set(o.branchId, { net: Number(o._sum.total ?? 0), orders: o._count._all });
    for (const c of credits) {
        const cur = out.get(c.branchId) ?? { net: 0, orders: 0 };
        cur.net -= Number(c._sum.total ?? 0);
        out.set(c.branchId, cur);
    }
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
        let nota: string | null = null;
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
                if (diaOperativo < hoy) {
                    base = { period: 'custom', from: diaOperativo, to: hoy };
                    nota = `"hoy" incluye desde ${diaOperativo} porque hay un turno de caja abierto que empezó ayer; solo se considera un turno abierto iniciado ayer, no de días anteriores.`;
                } else {
                    base = { period: 'today' };
                }
                rango = { desde: diaOperativo, hasta: hoy };
        }
        const query: BiQuery = { companyId, branchIds, compare: 'previous', ...base };

        const branches = await prisma.branch.findMany({
            where: { companyId, status: 'ACTIVE', ...(branchIds.length ? { id: { in: branchIds } } : {}) },
            select: { id: true, name: true },
            orderBy: { name: 'asc' },
            take: MAX_BRANCHES,
        });
        const range = resolveBiRange(query, now, tz);
        const ids = branches.map(b => b.id);
        const [total, cur, prev] = await Promise.all([
            getBiSummary(query, now),
            salesByBranch(companyId, ids, range.from, range.to),
            salesByBranch(companyId, ids, range.cmpFrom, range.cmpTo),
        ]);

        const porSucursal = branches.map(b => {
            const c = cur.get(b.id) ?? { net: 0, orders: 0 };
            const p = prev.get(b.id) ?? { net: 0, orders: 0 };
            const ticket = (a: Agg) => (a.orders > 0 ? round2(a.net / a.orders) : 0);
            return {
                sucursal: { id: b.id, nombre: b.name },
                ventasNetas: compare(c.net, p.net),
                ordenes: compare(c.orders, p.orders),
                ticketPromedio: compare(ticket(c), ticket(p)),
            };
        });

        const t0 = totals(total);
        return {
            resumen: `Ventas netas ${t.moneda} ${t0.ventasNetas.actual} en ${t0.ordenes.actual} órdenes (${rango.desde} a ${rango.hasta}).`,
            datos: { periodo: args.periodo, diaOperativo, nota, rango, total: t0, porSucursal },
        };
    },
};
