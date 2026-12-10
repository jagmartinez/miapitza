import { z } from 'zod';
import type { FieldRule } from '../../middlewares/validate';
import { HR_DECIDE_PERMISSION } from '../../constants/hr-decide-rules';
import { MOTIVO_PREFIX } from '../constants';
import type { ToolGate } from './registry';

/** Gate de las tres tools de decisión: el mismo permiso que la web, a nivel empresa. */
export const DECISION_GATE: ToolGate = {
    tipo: 'permiso',
    permiso: HR_DECIDE_PERMISSION,
    rolesRespaldo: ['SUPERADMIN'],
    requiereEmpresa: true,
};

export const decisionEnum = z.enum(['APROBAR', 'RECHAZAR']).describe('APROBAR o RECHAZAR');

/**
 * Motivo del modelo: mínimo y máximo de la regla de RH; el máximo descuenta la marca
 * fija que se antepone al confirmar. Por encima se rechaza (error de validación), no se recorta.
 */
export function motivoSchema(rule: FieldRule): z.ZodString {
    return z.string().min(rule.min ?? 1).max((rule.max ?? 0) - MOTIVO_PREFIX.length);
}
