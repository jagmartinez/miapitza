export interface DotConfig {
    publicBaseUrl: string;
    resourceUrl: string;
    publicOrigin: string;
    webAppUrl: string;
    redirectUriAllowlist: string[];
    cimdHostAllowlist: string[];
    encKey: Buffer;
    encKeyVersion: number;
    refreshGraceMs: number;
}

/** Versión de la clave `DOT_CONNECTOR_ENC_KEY`. Fase 1 maneja una sola clave. */
const ENC_KEY_VERSION = 1;
const DEFAULT_REFRESH_GRACE_S = 60;
const MAX_REFRESH_GRACE_S = 600;
const DEFAULT_WEB_APP_URL = 'http://localhost:5173';
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function splitList(raw: string | undefined): string[] {
    return (raw ?? '').split(',').map(v => v.trim()).filter(Boolean);
}

function parseEncKey(raw: string | undefined): Buffer | null {
    const value = raw?.trim() ?? '';
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
    const key = Buffer.from(value, 'base64');
    if (key.length !== 32 || key.toString('base64') !== value) return null;
    return key;
}

function parse(env: NodeJS.ProcessEnv): { errors: string[]; config: DotConfig | null } {
    const errors: string[] = [];
    const isProduction = env.NODE_ENV === 'production';

    let publicBaseUrl = '';
    const rawBase = env.PUBLIC_BASE_URL?.trim();
    if (!rawBase) {
        errors.push('PUBLIC_BASE_URL es obligatoria para el conector dot.');
    } else {
        try {
            const url = new URL(rawBase);
            if (!['http:', 'https:'].includes(url.protocol)) {
                errors.push('PUBLIC_BASE_URL debe usar HTTP o HTTPS.');
            } else if (isProduction && url.protocol !== 'https:') {
                errors.push('PUBLIC_BASE_URL debe usar HTTPS en producción.');
            } else if (url.username || url.password) {
                errors.push('PUBLIC_BASE_URL no debe contener credenciales.');
            } else if (url.pathname !== '/' || url.search || url.hash || rawBase.includes('?') || rawBase.includes('#')) {
                errors.push('PUBLIC_BASE_URL debe ser solo un origen, sin ruta, query ni fragmento.');
            } else {
                publicBaseUrl = url.origin;
            }
        } catch {
            errors.push('PUBLIC_BASE_URL no es una URL válida.');
        }
    }

    let webAppUrl = DEFAULT_WEB_APP_URL;
    const firstClientOrigin = splitList(env.CLIENT_URL)[0];
    if (firstClientOrigin) {
        webAppUrl = firstClientOrigin;
    } else if (isProduction) {
        errors.push('CLIENT_URL es obligatoria para el conector dot en producción.');
    }

    const redirectUriAllowlist = splitList(env.DOT_REDIRECT_URI_ALLOWLIST);
    for (const uri of redirectUriAllowlist) {
        try {
            const url = new URL(uri);
            if (uri.includes('#')) {
                errors.push(`DOT_REDIRECT_URI_ALLOWLIST no admite fragmentos: ${uri}`);
            } else if (!['http:', 'https:'].includes(url.protocol)) {
                errors.push(`DOT_REDIRECT_URI_ALLOWLIST solo admite HTTP o HTTPS: ${uri}`);
            } else if (isProduction && url.protocol !== 'https:') {
                errors.push(`DOT_REDIRECT_URI_ALLOWLIST debe usar HTTPS en producción: ${uri}`);
            } else if (url.username || url.password) {
                errors.push(`DOT_REDIRECT_URI_ALLOWLIST no admite credenciales: ${uri}`);
            }
        } catch {
            errors.push(`DOT_REDIRECT_URI_ALLOWLIST contiene una URL inválida: ${uri}`);
        }
    }

    const cimdHostAllowlist = splitList(env.DOT_CIMD_HOST_ALLOWLIST);
    for (const host of cimdHostAllowlist) {
        if (!HOSTNAME_RE.test(host)) {
            errors.push(`DOT_CIMD_HOST_ALLOWLIST solo admite hostnames exactos en minúsculas: ${host}`);
        }
    }

    const encKey = parseEncKey(env.DOT_CONNECTOR_ENC_KEY);
    if (!encKey) {
        errors.push('DOT_CONNECTOR_ENC_KEY debe ser una clave de 32 bytes en base64.');
    } else {
        const jwtSecret = env.JWT_SECRET ?? '';
        if (jwtSecret && (jwtSecret.trim() === env.DOT_CONNECTOR_ENC_KEY?.trim() || encKey.equals(Buffer.from(jwtSecret, 'utf8')))) {
            errors.push('DOT_CONNECTOR_ENC_KEY debe ser distinta de JWT_SECRET.');
        }
    }

    let refreshGraceMs = DEFAULT_REFRESH_GRACE_S * 1000;
    const rawGrace = env.DOT_REFRESH_GRACE_SECONDS?.trim();
    if (rawGrace) {
        const seconds = /^\d+$/.test(rawGrace) ? Number(rawGrace) : NaN;
        if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_REFRESH_GRACE_S) {
            errors.push(`DOT_REFRESH_GRACE_SECONDS debe ser un entero entre 0 y ${MAX_REFRESH_GRACE_S}.`);
        } else {
            refreshGraceMs = seconds * 1000;
        }
    }

    if (errors.length > 0 || !encKey) return { errors, config: null };
    return {
        errors,
        config: {
            publicBaseUrl,
            resourceUrl: `${publicBaseUrl}/mcp`,
            publicOrigin: publicBaseUrl,
            webAppUrl,
            redirectUriAllowlist,
            cimdHostAllowlist,
            encKey,
            encKeyVersion: ENC_KEY_VERSION,
            refreshGraceMs,
        },
    };
}

export function dotConfigErrors(env: NodeJS.ProcessEnv): string[] {
    return parse(env).errors;
}

export function loadDotConfig(env: NodeJS.ProcessEnv): DotConfig {
    const { errors, config } = parse(env);
    if (!config) throw new Error(`Configuración inválida del conector dot:\n- ${errors.join('\n- ')}`);
    return config;
}
