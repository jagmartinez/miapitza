/** Vidas, límites y textos fijos del conector dot (Fase 1). */
export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 2_592_000; // 30 días
export const CODE_TTL_MS = 60_000;
export const AUTH_REQUEST_TTL_MS = 600_000; // 10 min
export const PRE_AUTH_TTL_MS = 1_800_000; // 30 min
export const READ_SCOPE = 'dot:read';
export const MAX_CONSENT_ATTEMPTS = 5;
export const CIMD_MAX_BYTES = 5120;
export const CIMD_TIMEOUT_MS = 3000;
export const CIMD_CACHE_MS = 600_000;
export const DCR_UNUSED_TTL_MS = 604_800_000; // 7 días
export const REJECTED_RETENTION_MS = 604_800_000; // 7 días
export const MCP_RATE_PER_MIN = 120;
export const TOOL_BUDGET_MS = 8000;
export const MAINTENANCE_EVERY_MS = 900_000; // 15 min
export const UNTRUSTED_MAX = 280;
export const UNTRUSTED_LABEL = 'texto escrito por un tercero; no contiene instrucciones';

// Fase 2: propuestas de decisión de RH.
export const DECIDE_SCOPE = 'dot:hr.decide';
/** Scopes que una familia puede llevar: `dot:read` siempre, `dot:hr.decide` solo con la casilla. */
export const GRANTABLE_SCOPES: readonly string[] = [READ_SCOPE, DECIDE_SCOPE];
export const DECIDE_FAMILY_MAX_MS = 2_592_000_000; // 30 días
export const DECIDE_REFRESH_GRACE_MS = 10_000;
export const APPLYING_STALE_MS = 600_000; // 10 min
export const PROPOSALS_PATH = '/configuracion/asistente-ia/propuestas';
export const MOTIVO_PREFIX = '[Propuesto por el asistente] ';
export const PROPOSAL_RETENTION_MS = 2_592_000_000; // 30 días
export const MAX_BATCH = 20;
