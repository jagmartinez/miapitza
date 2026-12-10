/**
 * Constantes de la bandeja de novedades del conector dot (Fase 3).
 * Sin imports: `ganchos.ts` la carga también con el flag apagado.
 */

// Detectores en proceso
export const DETECTOR_TICK_MS = 300_000;
export const DETECTOR_PRIMERA_MS = 60_000;
export const CADENCIA_TOLERANCIA_MS = 5000;
export const BARRIDO_EVERY_MS = 300_000;
export const OCUPACION_EVERY_MS = 300_000;
export const STOCK_EVERY_MS = 900_000;
export const CAJA_EVERY_MS = 900_000;
export const NPS_EVERY_MS = 3_600_000;
export const BARRIDO_VENTANA_MS = 7_200_000;

// Retención y purga
export const RETENCION_MS = 2_592_000_000;
export const PURGA_LOTE = 1000;

// Latido y estado actual
export const CANAL_CAIDO_MS = 86_400_000;
export const ESTADO_ACTUAL_MS = 86_400_000;

// Lectura y entregas
export const NOVEDADES_DEFAULT = 25;
export const NOVEDADES_MAX = 50;
export const MAX_ENTREGAS_URGENTE = 12;
export const MAX_ENTREGAS_NORMAL = 3;
export const ENTREGA_INTERVALO_MIN_MS = 600_000;

// Ganchos desacoplados
export const GANCHOS_EN_VUELO_MAX = 5;
export const GANCHOS_COLA_MAX = 100;
export const GANCHOS_APAGADO_MS = 2000;

// Histéresis y límites de detectores
export const OCUPACION_HISTERESIS = 10;
export const STOCK_HISTERESIS_PCT = 10;
export const STOCK_EPISODIO_MIN_MS = 14_400_000;
export const STOCK_MAX_ITEMS = 20;
export const NPS_VENTANA_DIAS = 7;
export const AGRUPADAS_MAX_IDS = 50;
