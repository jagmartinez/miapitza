import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import { ROLES } from '../../constants/roles';
import type { ReadToolDef } from './registry';
import { resolveBranchIds } from './scope';
import { sanitizeUntrusted, untrustedFields } from './untrusted';
import { branchNames, horasDesde, MAX_ID, sucursalOf } from './common';

const shape = {
    tipo: z.enum(['HORAS_EXTRA', 'PERMISO', 'TODOS']).default('TODOS').describe('Qué solicitudes listar'),
    sucursalId: z.number().int().positive().max(MAX_ID).optional().describe('Solo las de esta sucursal'),
    limite: z.number().int().min(1).max(50).default(20).describe('Máximo de solicitudes por tipo'),
};

const dateKey = (d: Date) => d.toISOString().slice(0, 10);

export const listarPendientes: ReadToolDef<typeof shape> = {
    name: 'listar_pendientes',
    title: 'Solicitudes pendientes',
    description: 'Lista las solicitudes de horas extra y de permisos o vacaciones que esperan decisión, de la más antigua a la más reciente, con su sucursal y antigüedad.',
    inputSchema: shape,
    gate: { tipo: 'permiso', permiso: 'hr.workforce.self', rolesRespaldo: Object.values(ROLES), requiereEmpresa: true },
    async run(args, t) {
        const companyId = t.ctx.companyId;
        const [branchId] = await resolveBranchIds(t, args.sucursalId ? [args.sucursalId] : undefined);
        const now = new Date();
        const items: Array<{ desde: number; item: Record<string, unknown> }> = [];
        let totalHorasExtra: number | null = null;
        let totalPermisos: number | null = null;
        const oldest: Array<number | null> = [];

        if (args.tipo !== 'PERMISO') {
            // La sucursal se filtra dentro de la consulta: con `take`, filtrar después perdería filas.
            const where: Prisma.OvertimeRequestWhereInput = {
                companyId,
                status: 'PENDING',
                ...(branchId ? { OR: [{ dailySummary: { branchId } }, { dailySummaryId: null, user: { branchId } }] } : {}),
            };
            const [rows, count] = await Promise.all([
                prisma.overtimeRequest.findMany({
                    where,
                    orderBy: { createdAt: 'asc' },
                    take: args.limite,
                    include: {
                        user: { select: { name: true, branchId: true, employee: { select: { jobPosition: { select: { name: true } } } } } },
                        dailySummary: { select: { branchId: true } },
                    },
                }),
                prisma.overtimeRequest.count({ where }),
            ]);
            totalHorasExtra = count;
            const branchOf = (r: (typeof rows)[number]) => r.dailySummary?.branchId ?? r.user?.branchId ?? null;
            const names = await branchNames(t, rows.map(branchOf));
            if (rows[0]) oldest.push(horasDesde(rows[0].createdAt, now));
            for (const r of rows) {
                items.push({ desde: new Date(r.createdAt).getTime(), item: {
                    tipo: 'HORAS_EXTRA',
                    id: r.id,
                    sucursal: sucursalOf(branchOf(r), names),
                    puesto: sanitizeUntrusted(r.user?.employee?.jobPosition?.name),
                    fecha: dateKey(r.date),
                    minutosSolicitados: r.requestedMinutes,
                    antiguedadHoras: horasDesde(r.createdAt, now),
                    textoNoConfiable: untrustedFields({ empleado: r.user?.name, motivo: r.reason }),
                } });
            }
        }

        if (args.tipo !== 'HORAS_EXTRA') {
            const where: Prisma.LeaveRequestWhereInput = { companyId, status: 'PENDING', ...(branchId ? { branchId } : {}) };
            const [rows, count] = await Promise.all([
                prisma.leaveRequest.findMany({
                    where,
                    orderBy: { submittedAt: 'asc' },
                    take: args.limite,
                    include: {
                        user: { select: { name: true, employee: { select: { jobPosition: { select: { name: true } } } } } },
                        branch: { select: { id: true, name: true } },
                    },
                }),
                prisma.leaveRequest.count({ where }),
            ]);
            totalPermisos = count;
            if (rows[0]) oldest.push(horasDesde(rows[0].submittedAt ?? rows[0].createdAt, now));
            for (const r of rows) {
                items.push({ desde: new Date(r.submittedAt ?? r.createdAt).getTime(), item: {
                    tipo: 'PERMISO',
                    id: r.id,
                    sucursal: r.branch ? { id: r.branch.id, nombre: r.branch.name } : null,
                    puesto: sanitizeUntrusted(r.user?.employee?.jobPosition?.name),
                    fecha: { desde: dateKey(r.startDate), hasta: dateKey(r.endDate) },
                    cantidad: Number(r.requestedAmount),
                    unidad: r.balanceUnit,
                    antiguedadHoras: horasDesde(r.submittedAt ?? r.createdAt, now),
                    textoNoConfiable: untrustedFields({ empleado: r.user?.name, motivo: r.reason }),
                } });
            }
        }
        // Ambos tipos juntos, de la más antigua a la más reciente.
        items.sort((x, y) => x.desde - y.desde);

        const edades = oldest.filter((h): h is number => h !== null);
        const masAntiguaHoras = edades.length ? Math.max(...edades) : null;
        const partes = [
            totalHorasExtra !== null ? `${totalHorasExtra} de horas extra` : null,
            totalPermisos !== null ? `${totalPermisos} de permiso` : null,
        ].filter(Boolean);
        const resumen = `Solicitudes pendientes: ${partes.join(' y ')}.`
            + (masAntiguaHoras !== null ? ` La más antigua espera desde hace ${masAntiguaHoras} h.` : '');
        return {
            resumen,
            datos: { resumen: { totalHorasExtra, totalPermisos, masAntiguaHoras }, items: items.map(i => i.item) },
        };
    },
};
