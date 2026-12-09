import { z } from 'zod';
import type { AuthContext } from '../../services/auth-context.service';
import { SurveyService, type SurveyViewer } from '../../services/survey.service';
import { zonedDateKey } from '../../utils/timezone';
import { DotToolError, type ReadToolDef } from './registry';
import { resolveBranchIds } from './scope';
import { untrustedFields } from './untrusted';
import { addDaysKey, assertDateKey, daysBetween, MAX_ID } from './common';

const shape = {
    desde: z.string().max(10).optional().describe('Día local AAAA-MM-DD; por defecto hace 29 días'),
    hasta: z.string().max(10).optional().describe('Día local AAAA-MM-DD; por defecto hoy'),
    sucursalId: z.number().int().positive().max(MAX_ID).optional().describe('Solo esta sucursal'),
    detractores: z.number().int().min(0).max(10).default(5).describe('Respuestas recientes de detractores a incluir'),
};

const MAX_DAYS = 366;

/** Lector de encuestas con la zona horaria del contexto del token. */
export function toSurveyViewer(ctx: AuthContext): SurveyViewer {
    return { userId: ctx.userId, companyId: ctx.companyId, branchId: ctx.branchId, role: ctx.role, roles: ctx.roles, timezone: ctx.timezone };
}

export const resumenNps: ReadToolDef<typeof shape> = {
    name: 'resumen_nps',
    title: 'Resumen de NPS',
    description: 'Da el NPS de un periodo y las respuestas recientes de clientes inconformes (detractores), sin datos de contacto.',
    inputSchema: shape,
    gate: { tipo: 'permiso', permiso: 'surveys.view', rolesRespaldo: ['SUPERADMIN', 'ADMIN'], requiereEmpresa: true },
    async run(args, t) {
        const hoy = zonedDateKey(new Date(), t.tz);
        const hasta = args.hasta ? assertDateKey(args.hasta, 'hasta') : hoy;
        const desde = args.desde ? assertDateKey(args.desde, 'desde') : addDaysKey(hasta, -29);
        const dias = daysBetween(desde, hasta);
        if (dias < 0) throw new DotToolError('La fecha desde no puede ser posterior a la fecha hasta');
        if (dias + 1 > MAX_DAYS) throw new DotToolError(`El rango de fechas no puede pasar de ${MAX_DAYS} días`);
        const [branchId] = await resolveBranchIds(t, args.sucursalId ? [args.sucursalId] : undefined);

        const viewer = toSurveyViewer(t.ctx);
        // Siempre con ambos extremos: el servicio rellenaría el lado que falte con el mes en curso.
        const filtros = { dateFrom: desde, dateTo: hasta, branchId };
        const [summary, responses] = await Promise.all([
            SurveyService.summary(viewer, filtros),
            args.detractores > 0
                ? SurveyService.responses(viewer, { ...filtros, detractorsOnly: true, pageSize: args.detractores })
                : Promise.resolve(null),
        ]);
        const detractoresRecientes = (responses?.items ?? []).map(r => ({
            id: r.id,
            fecha: zonedDateKey(new Date(r.createdAt), t.tz),
            nps: r.nps,
            sucursal: r.branchName,
            textoNoConfiable: untrustedFields({ comentario: r.comment, mesero: r.waiterName }),
        }));
        return {
            resumen: summary.nps === null
                ? `Sin respuestas de encuesta entre ${desde} y ${hasta}.`
                : `NPS ${summary.nps} con ${summary.responses} respuestas entre ${desde} y ${hasta}; ${summary.detractors} detractores.`,
            datos: {
                rango: { desde, hasta },
                nps: summary.nps,
                respuestas: summary.responses,
                promotores: summary.promoters,
                pasivos: summary.passives,
                detractores: summary.detractors,
                porSucursal: summary.byBranch.map(b => ({ sucursal: { id: b.branchId, nombre: b.name }, respuestas: b.responses, nps: b.nps })),
                detractoresRecientes,
            },
        };
    },
};
