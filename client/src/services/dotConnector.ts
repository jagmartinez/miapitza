import api from './api';

/** Avisos del banner, ya ordenados por prioridad en el servidor. */
export type DotTipoAviso = 'REVOCADO_POR_SEGURIDAD' | 'INTENTOS_RECHAZADOS' | 'CONECTADO';
export interface DotAviso {
    tipo: DotTipoAviso;
    mensaje: string;
    en: string;
}

export interface DotConexion {
    conectadaEn: string;
    ultimaActividad: string | null;
    permisos: string[];
    /** `null` si el usuario que conectó ya no existe en la empresa. */
    usuario: { id: number; nombre: string } | null;
    cliente: string;
}

export type DotMotivoRevocacion = 'SEGURIDAD' | 'REUSO' | 'REEMPLAZADA' | 'MANUAL';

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

/** Evento de ventana que la pantalla emite tras conectar o revocar, para que el banner se refresque. */
export const DOT_CONNECTOR_CHANGED = 'dot-connector:changed';

// El estado de seguridad nunca se guarda ni se sirve desde la caché offline.
export const dotConnectorAPI = {
    status: () => api.get<DotStatus>('/dot-connector/status', { skipOfflineCache: true }).then((r) => r.data),
    preAutorizar: (reemplazar = false) =>
        api.post<DotPreAutorizacion>('/dot-connector/pre-authorizations', { reemplazar }).then((r) => r.data),
    revocar: () => api.post<{ revocadas: number }>('/dot-connector/revoke', {}).then((r) => r.data),
    intentosRechazados: () =>
        api.get<DotRejected[]>('/dot-connector/rejected-attempts', { skipOfflineCache: true }).then((r) => r.data),
};
