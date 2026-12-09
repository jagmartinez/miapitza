import prisma from '../../utils/prisma';
import { hasPermission } from '../../middlewares/auth';
import { getBiInsights } from '../../services/bi/bi-insights.service';
import { isCompanyWide } from '../../utils/branch-scope';
import type { ReadToolDef } from './registry';
import { untrustedFields } from './untrusted';
import { localDateTime } from './common';

const shape = {};

const MAX_ANOMALIES = 20;

export const alertasNegocio: ReadToolDef<typeof shape> = {
    name: 'alertas_negocio',
    title: 'Alertas de negocio',
    description: 'Reúne las alertas de negocio de los últimos 7 días (costos, sucursales, canales) y, si tienes permiso de nómina, las anomalías de nómina que bloquean el pago.',
    inputSchema: shape,
    gate: { tipo: 'roles', roles: ['SUPERADMIN', 'ADMIN'] },
    async run(_args, t) {
        const companyId = t.ctx.companyId;
        const all = await getBiInsights({ companyId, branchIds: [], period: '7d', compare: 'previous' });
        const insights = all
            .filter(i => i.severity === 'warning' || i.severity === 'danger')
            .map(i => ({
                id: i.id,
                tipo: i.kind,
                severidad: i.severity,
                impacto: Number(i.impactAmount),
                // El servicio escribe montos con "C$"; se muestra la moneda de la empresa.
                textoNoConfiable: untrustedFields({ mensaje: i.message.split('C$').join(t.moneda) }),
            }));

        let nomina: Record<string, unknown>;
        if ((await hasPermission(t.ctx, 'hr.payroll.read', ['SUPERADMIN'])) && isCompanyWide(t.ctx)) {
            const where = { companyId, blocking: true, resolvedAt: null };
            const [rows, total] = await Promise.all([
                prisma.payrollAnomaly.findMany({
                    where,
                    select: { id: true, runId: true, code: true, createdAt: true },
                    orderBy: { createdAt: 'desc' },
                    take: MAX_ANOMALIES,
                }),
                prisma.payrollAnomaly.count({ where }),
            ]);
            // `message` nunca se devuelve: puede nombrar empleados y montos de nómina.
            nomina = {
                total,
                anomalias: rows.map(r => ({ id: r.id, runId: r.runId, codigo: r.code, fecha: localDateTime(r.createdAt, t.tz) })),
            };
        } else {
            nomina = { omitida: 'sin permiso hr.payroll.read' };
        }

        const n = typeof nomina.total === 'number' ? `; ${nomina.total} anomalía(s) de nómina bloqueante(s)` : '';
        return {
            resumen: `${insights.length} alerta(s) de negocio en los últimos 7 días${n}.`,
            datos: { insights, nomina },
        };
    },
};
