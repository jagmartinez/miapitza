import type { DecisionToolDef, ReadToolDef } from './registry';
import { proponerDecisionHorasExtra } from './proponer-horas-extra';
import { proponerDecisionPermiso } from './proponer-permiso';
import { estadoPropuesta } from './estado-propuesta';
import { listarPendientes } from './listar-pendientes';
import { verSolicitud } from './ver-solicitud';
import { resumenVentas } from './resumen-ventas';
import { ocupacion } from './ocupacion';
import { estadoCajas } from './estado-cajas';
import { alertasInventario } from './alertas-inventario';
import { resumenNps } from './resumen-nps';
import { alertasNegocio } from './alertas-negocio';

/** Las ocho tools de lectura de la Fase 1 (scope `dot:read`). */
export const READ_TOOLS: ReadToolDef<any>[] = [
    listarPendientes,
    verSolicitud,
    resumenVentas,
    ocupacion,
    estadoCajas,
    alertasInventario,
    resumenNps,
    alertasNegocio,
];

/** Tools de decisión de la Fase 2: solo proponen; se registran si la familia tiene `dot:hr.decide`. */
export const DECISION_TOOLS: DecisionToolDef<any>[] = [proponerDecisionHorasExtra, proponerDecisionPermiso, estadoPropuesta];
