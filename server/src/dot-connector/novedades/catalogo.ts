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

const def = (
    tipo: TipoNovedad, titulo: string, urgente: boolean, silencio: PoliticaSilencio, vence: DefTipo['vence'], tool: string,
): [TipoNovedad, DefTipo] => [tipo, { tipo, titulo, urgente, silencio, vence, tool }];

export const CATALOGO: Record<TipoNovedad, DefTipo> = Object.fromEntries([
    def('solicitud_rh_nueva', 'Solicitud de RH nueva', true, 'siempre', 'general', 'ver_solicitud'),
    def('caja_descuadrada', 'Caja descuadrada', true, 'siempre', 'general', 'estado_cajas'),
    def('caja_efectivo_alto', 'Mucho efectivo en caja', false, 'retener', 'general', 'estado_cajas'),
    def('caja_turno_prolongado', 'Turno de caja abierto demasiado tiempo', false, 'retener', 'general', 'estado_cajas'),
    def('stock_critico', 'Productos bajo el mínimo', false, 'retener', 'general', 'alertas_inventario'),
    def('cliente_inconforme', 'Cliente inconforme', false, 'retener', 'general', 'resumen_nps'),
    def('nps_en_baja', 'El NPS bajó', false, 'retener', 'general', 'resumen_nps'),
    def('ocupacion_alta', 'Ocupación alta', false, 'descartar', 'ocupacion', 'ocupacion'),
]) as Record<TipoNovedad, DefTipo>;
