import { z } from 'zod';
import { OVERTIME_DECIDE_BODY } from '../../constants/hr-decide-rules';
import { decisionInterna } from '../proposals/public';
import { proposeDecision } from '../proposals/propose';
import { MAX_ID } from './common';
import { DECISION_GATE, decisionEnum, motivoSchema } from './decision-common';
import type { DecisionToolDef } from './registry';

const minutes = OVERTIME_DECIDE_BODY.approvedMinutes;

const shape = {
    id: z.number().int().min(1).max(MAX_ID).describe('Id de la solicitud de horas extra'),
    decision: decisionEnum,
    minutosAprobados: z
        .number()
        .int()
        .min(minutes.min ?? 1)
        .max(minutes.max ?? Number.MAX_SAFE_INTEGER)
        .optional()
        .describe('Solo al aprobar y menos de lo solicitado'),
    motivo: motivoSchema(OVERTIME_DECIDE_BODY.reason).describe('Razón de la decisión, en tus palabras'),
};

export const proponerDecisionHorasExtra: DecisionToolDef<typeof shape> = {
    name: 'proponer_decision_horas_extra',
    title: 'Proponer decisión de horas extra',
    description:
        'Propone aprobar o rechazar una solicitud de horas extra. No aplica nada: el dueño la confirma en MiaPitza con su código. Usa ver_solicitud antes.',
    inputSchema: shape,
    gate: DECISION_GATE,
    readOnly: false,
    run: (args, t, d) =>
        proposeDecision(
            {
                kind: 'OVERTIME',
                requestId: args.id,
                decision: decisionInterna(args.decision),
                approvedMinutes: args.minutosAprobados ?? null,
                reason: args.motivo,
            },
            t,
            d,
        ),
};
