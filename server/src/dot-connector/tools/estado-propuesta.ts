import type { DotDecisionProposal } from '@prisma/client';
import { z } from 'zod';
import { decisionPublica, estadoPublico, tipoPublico } from '../proposals/public';
import { findProposalOfUser, listProposalsOfUser, proposalUrl, type ProposalScope } from '../proposals/repo';
import { MAX_ID } from './common';
import { DECISION_GATE } from './decision-common';
import { DotToolError, type DecisionDeps, type DecisionToolDef } from './registry';

const LIST_LIMIT = 20;

const shape = {
    id: z.number().int().min(1).max(MAX_ID).optional().describe('Id de la propuesta; sin él se listan las de los últimos 7 días'),
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function item(p: DotDecisionProposal, d: DecisionDeps) {
    return {
        propuestaId: p.id,
        estado: estadoPublico(p, d.now()),
        tipo: tipoPublico(p.kind),
        solicitudId: p.requestId,
        decision: decisionPublica(p.decision),
        minutosAprobados: p.approvedMinutes,
        creadaEn: p.createdAt.toISOString(),
        venceEn: p.expiresAt.toISOString(),
        cerradaEn: iso(p.closedAt),
        motivoCierre: p.closedMessage,
        enlace: proposalUrl(d.cfg, p.id),
    };
}

export const estadoPropuesta: DecisionToolDef<typeof shape> = {
    name: 'estado_propuesta',
    title: 'Estado de propuestas',
    description:
        'Indica si tus propuestas siguen pendientes, se confirmaron, se rechazaron, vencieron o fallaron, y por qué. Sin id, lista las de los últimos 7 días.',
    inputSchema: shape,
    gate: DECISION_GATE,
    readOnly: true,
    async run(args, t, d) {
        const scope: ProposalScope = { companyId: t.ctx.companyId, userId: t.ctx.userId };
        if (args.id !== undefined) {
            const p = await findProposalOfUser(args.id, scope);
            if (!p) throw new DotToolError('Propuesta no encontrada');
            const it = item(p, d);
            return { resumen: `Propuesta #${p.id}: ${it.estado}.`, datos: { propuestas: [it] } };
        }
        const rows = await listProposalsOfUser(scope, d.now(), LIST_LIMIT);
        return { resumen: `${rows.length} propuesta(s) abiertas o de los últimos 7 días.`, datos: { propuestas: rows.map(p => item(p, d)) } };
    },
};
