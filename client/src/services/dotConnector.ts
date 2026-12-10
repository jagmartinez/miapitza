import api from './api';

/** Avisos del banner, ya ordenados por prioridad en el servidor. */
export type DotTipoAviso = 'REVOCADO_POR_SEGURIDAD' | 'CONEXION_VENCIDA' | 'CANAL_CAIDO' | 'INTENTOS_RECHAZADOS' | 'CONECTADO';
export interface DotAviso {
    tipo: DotTipoAviso;
    mensaje: string;
    en: string;
}

export interface DotConexion {
    conectadaEn: string;
    ultimaActividad: string | null;
    /** Última vez que el asistente leyó novedades; `null` si nunca. */
    ultimaRevisionNovedades: string | null;
    permisos: string[];
    /** `null` si el usuario que conectó ya no existe en la empresa. */
    usuario: { id: number; nombre: string } | null;
    cliente: string;
    /** Fin de los 30 días de la conexión con decisiones; `null` si solo lee. */
    venceEn: string | null;
    /** El dueño desactivó el 2FA: el asistente no puede proponer decisiones hasta que lo active. */
    requiere2fa: boolean;
}

export type DotMotivoRevocacion = 'SEGURIDAD' | 'REUSO' | 'REEMPLAZADA' | 'MANUAL' | 'VENCIDA';

export type DotStatus =
    | { habilitado: false }
    | {
        habilitado: true;
        mcpUrl: string;
        conexion: DotConexion | null;
        ultimaRevocacion: { motivo: DotMotivoRevocacion; en: string } | null;
        avisos: DotAviso[];
        /** El servidor decide quién ve los intentos rechazados (operador de la plataforma). */
        puedeVerRechazos?: boolean;
    };

export interface DotPreAutorizacion {
    mcpUrl: string;
    expiraEn: string;
    pasos: string[];
}

/**
 * `valor` y `lineaEnv` los escribe quien intentó conectarse: se muestran solo como texto.
 * `lineaEnv` solo llega para chatgpt.com; `sospechoso` marca otra URI u otro host.
 */
export interface DotRejected {
    tipo: 'REDIRECT_URI' | 'CLIENTE' | 'CIMD_HOST';
    valor: string;
    en: string;
    lineaEnv: string | null;
    sospechoso?: boolean;
}

export type EstadoPropuesta = 'pendiente' | 'confirmada' | 'descartada' | 'vencida' | 'cancelada' | 'fallida' | 'aplicando';

/** Vista pública de una propuesta (Task 7). Todo texto de `detalle` lo escribió un tercero: se muestra solo como texto. */
export interface PropuestaVista {
    id: number;
    estado: EstadoPropuesta;
    tipo: 'HORAS_EXTRA' | 'PERMISO';
    decision: 'APROBAR' | 'RECHAZAR';
    minutosAprobados: number | null;
    venceEn: string;
    cerradaEn: string | null;
    mensajeCierre: string | null;
    /** Para el diálogo de resumen; solo con `estado === 'pendiente'`. */
    resumen: null | { empleado: string; minutos: number | null; dias: number | null };
    detalle: null | {
        motivoDecision: string;
        solicitud: {
            id: number; estadoActual: string; empleado: string; puesto: string | null; sucursal: string | null;
            fecha?: string; minutosSolicitados?: number; desde?: string; hasta?: string; cantidad?: number; unidad?: string;
            tipoPermiso?: string; motivoEmpleado: string;
        };
    };
}

export interface ResultadoLote {
    id: number;
    resultado: 'confirmada' | 'descartada' | 'aplicando' | 'vencida' | 'cancelada' | 'fallida' | 'no_encontrada';
    mensaje: string | null;
}

/** Evento de ventana que la pantalla emite tras conectar o revocar, para que el banner se refresque. */
export const DOT_CONNECTOR_CHANGED = 'dot-connector:changed';

// El estado de seguridad nunca se guarda ni se sirve desde la caché offline.
export const dotConnectorAPI = {
    status: () => api.get<DotStatus>('/dot-connector/status', { skipOfflineCache: true }).then((r) => r.data),
    preAutorizar: (reemplazar = false) =>
        api.post<DotPreAutorizacion>('/dot-connector/pre-authorizations', { reemplazar }).then((r) => r.data),
    revocar: () => api.post<{ revocadas: number }>('/dot-connector/revoke', {}).then((r) => r.data),
    propuestas: () =>
        api.get<{ propuestas: PropuestaVista[] }>('/dot-connector/proposals', { skipOfflineCache: true }).then((r) => r.data.propuestas),
    // Sin `offlineMeta`: confirmar o rechazar nunca se encola sin conexión.
    confirmarPropuestas: (ids: number[], codigo: string) =>
        api.post<{ resultados: ResultadoLote[] }>('/dot-connector/proposals/confirm', { ids, codigo }).then((r) => r.data.resultados),
    rechazarPropuestas: (ids: number[], codigo: string) =>
        api.post<{ resultados: ResultadoLote[] }>('/dot-connector/proposals/decline', { ids, codigo }).then((r) => r.data.resultados),
    intentosRechazados: () =>
        api.get<DotRejected[]>('/dot-connector/rejected-attempts', { skipOfflineCache: true }).then((r) => r.data),
};
