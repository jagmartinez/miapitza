import type { FieldRule } from '../middlewares/validate';

/**
 * Hoja sin dependencias: reglas del cuerpo y permiso de las decisiones de RH
 * (horas extra y permisos). La ruta de RH las usa y las re-exporta; las tools
 * del conector dot y `confirm.ts` las importan de aquí, nunca del módulo de
 * rutas, para que los límites salgan de una sola fuente.
 */

export const OVERTIME_DECIDE_BODY: Record<string, FieldRule> = {
    decision: { type: 'string', required: true, enum: ['APPROVED', 'REJECTED'] },
    approvedMinutes: { type: 'number', integer: true, min: 1, max: 10080 },
    reason: { type: 'string', required: true, min: 3, max: 2000 },
};

export const LEAVE_DECIDE_BODY: Record<string, FieldRule> = {
    decision: { type: 'string', required: true, enum: ['APPROVED', 'REJECTED'] },
    reason: { type: 'string', required: true, min: 3, max: 2000 },
};

export const HR_DECIDE_PERMISSION = 'hr.workforce.approve';
