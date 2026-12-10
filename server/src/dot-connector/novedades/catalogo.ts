export type TipoNovedad =
    | 'solicitud_rh_nueva'
    | 'caja_descuadrada'
    | 'caja_efectivo_alto'
    | 'caja_turno_prolongado'
    | 'stock_critico'
    | 'cliente_inconforme'
    | 'nps_en_baja'
    | 'ocupacion_alta';

/** `siempre` sale de inmediato; `retener` espera al fin del silencio; `descartar` se omite en silencio. */
export type PoliticaSilencio = 'siempre' | 'retener' | 'descartar';

export interface DefTipo {
    tipo: TipoNovedad;
    titulo: string;
    urgente: boolean;
    silencio: PoliticaSilencio;
    /** Qué setting fija la vigencia: horas generales o minutos de ocupación. */
    vence: 'general' | 'ocupacion';
    /** Tool de lectura que da el permiso para ver este tipo. */
    tool: string;
}

export const CATALOGO = {
    solicitud_rh_nueva: { tipo: 'solicitud_rh_nueva', titulo: 'Solicitud de RH nueva', urgente: true, silencio: 'siempre', vence: 'general', tool: 'ver_solicitud' },
    caja_descuadrada: { tipo: 'caja_descuadrada', titulo: 'Caja descuadrada', urgente: true, silencio: 'siempre', vence: 'general', tool: 'estado_cajas' },
    caja_efectivo_alto: { tipo: 'caja_efectivo_alto', titulo: 'Mucho efectivo en caja', urgente: false, silencio: 'retener', vence: 'general', tool: 'estado_cajas' },
    caja_turno_prolongado: { tipo: 'caja_turno_prolongado', titulo: 'Turno de caja abierto demasiado tiempo', urgente: false, silencio: 'retener', vence: 'general', tool: 'estado_cajas' },
    stock_critico: { tipo: 'stock_critico', titulo: 'Productos bajo el mínimo', urgente: false, silencio: 'retener', vence: 'general', tool: 'alertas_inventario' },
    cliente_inconforme: { tipo: 'cliente_inconforme', titulo: 'Cliente inconforme', urgente: false, silencio: 'retener', vence: 'general', tool: 'resumen_nps' },
    nps_en_baja: { tipo: 'nps_en_baja', titulo: 'El NPS bajó', urgente: false, silencio: 'retener', vence: 'general', tool: 'resumen_nps' },
    ocupacion_alta: { tipo: 'ocupacion_alta', titulo: 'Ocupación alta', urgente: false, silencio: 'descartar', vence: 'ocupacion', tool: 'ocupacion' },
} as const satisfies Record<TipoNovedad, DefTipo>;
