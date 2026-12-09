import { describe, expect, it } from '@jest/globals';
import { dotConfigErrors, loadDotConfig } from '../../../dot-connector/config';
import { collectEnvironmentErrors } from '../../../utils/env-validation';
import { parseDotConnectorFlag } from '../../../dot-connector/flag';

const KEY = Buffer.alloc(32, 7).toString('base64');

const base = {
    NODE_ENV: 'production',
    JWT_SECRET: 'a-production-secret-with-more-than-32-bytes',
    CLIENT_URL: 'https://app.x.com,https://otra.x.com',
    PUBLIC_BASE_URL: 'https://x.com',
    DOT_CONNECTOR_ENC_KEY: KEY,
} as NodeJS.ProcessEnv;

describe('dot-connector config', () => {
    it('acepta una configuración válida', () => {
        expect(dotConfigErrors(base)).toEqual([]);
        const cfg = loadDotConfig(base);
        expect(cfg.publicBaseUrl).toBe('https://x.com');
        expect(cfg.publicOrigin).toBe('https://x.com');
        expect(cfg.encKey.length).toBe(32);
        expect(cfg.encKeyVersion).toBe(1);
    });

    it('rechaza PUBLIC_BASE_URL http en producción', () => {
        expect(dotConfigErrors({ ...base, PUBLIC_BASE_URL: 'http://x.com' }).join('\n')).toMatch(/PUBLIC_BASE_URL/);
        expect(dotConfigErrors({ ...base, NODE_ENV: 'development', PUBLIC_BASE_URL: 'http://localhost:3001' })).toEqual([]);
    });

    it('rechaza PUBLIC_BASE_URL ausente', () => {
        expect(dotConfigErrors({ ...base, PUBLIC_BASE_URL: '' }).join('\n')).toMatch(/PUBLIC_BASE_URL/);
    });

    it('rechaza ruta o query', () => {
        expect(dotConfigErrors({ ...base, PUBLIC_BASE_URL: 'https://x.com/app' }).join('\n')).toMatch(/PUBLIC_BASE_URL/);
        expect(dotConfigErrors({ ...base, PUBLIC_BASE_URL: 'https://x.com/?a=1' }).join('\n')).toMatch(/PUBLIC_BASE_URL/);
        expect(dotConfigErrors({ ...base, PUBLIC_BASE_URL: 'https://x.com/#f' }).join('\n')).toMatch(/PUBLIC_BASE_URL/);
        expect(dotConfigErrors({ ...base, PUBLIC_BASE_URL: 'https://u:p@x.com' }).join('\n')).toMatch(/PUBLIC_BASE_URL/);
    });

    it('normaliza barra final', () => {
        const cfg = loadDotConfig({ ...base, PUBLIC_BASE_URL: 'https://x.com/' });
        expect(cfg.publicBaseUrl).toBe('https://x.com');
        expect(cfg.resourceUrl).toBe('https://x.com/mcp');
    });

    it('clave de 31 bytes o igual a JWT_SECRET → error', () => {
        const short = Buffer.alloc(31, 1).toString('base64');
        expect(dotConfigErrors({ ...base, DOT_CONNECTOR_ENC_KEY: short }).join('\n')).toMatch(/DOT_CONNECTOR_ENC_KEY/);
        expect(dotConfigErrors({ ...base, DOT_CONNECTOR_ENC_KEY: undefined }).join('\n')).toMatch(/DOT_CONNECTOR_ENC_KEY/);
        expect(dotConfigErrors({ ...base, DOT_CONNECTOR_ENC_KEY: 'no es base64!!' }).join('\n')).toMatch(/DOT_CONNECTOR_ENC_KEY/);
        expect(dotConfigErrors({ ...base, JWT_SECRET: KEY }).join('\n')).toMatch(/JWT_SECRET/);
    });

    it('listas vacías = []', () => {
        const cfg = loadDotConfig({ ...base, DOT_REDIRECT_URI_ALLOWLIST: ' , ', DOT_CIMD_HOST_ALLOWLIST: '' });
        expect(cfg.redirectUriAllowlist).toEqual([]);
        expect(cfg.cimdHostAllowlist).toEqual([]);
        const full = loadDotConfig({
            ...base,
            DOT_REDIRECT_URI_ALLOWLIST: 'https://chatgpt.com/connector/oauth/cb , https://b.com/cb',
            DOT_CIMD_HOST_ALLOWLIST: 'openai.com',
        });
        expect(full.redirectUriAllowlist).toEqual(['https://chatgpt.com/connector/oauth/cb', 'https://b.com/cb']);
        expect(full.cimdHostAllowlist).toEqual(['openai.com']);
    });

    it('redirect con fragmento o no https en producción → error', () => {
        expect(dotConfigErrors({ ...base, DOT_REDIRECT_URI_ALLOWLIST: 'https://a.com/cb#x' }).join('\n')).toMatch(/DOT_REDIRECT_URI_ALLOWLIST/);
        expect(dotConfigErrors({ ...base, DOT_REDIRECT_URI_ALLOWLIST: 'http://a.com/cb' }).join('\n')).toMatch(/DOT_REDIRECT_URI_ALLOWLIST/);
        expect(dotConfigErrors({ ...base, DOT_REDIRECT_URI_ALLOWLIST: 'no-es-url' }).join('\n')).toMatch(/DOT_REDIRECT_URI_ALLOWLIST/);
        expect(dotConfigErrors({
            ...base,
            NODE_ENV: 'development',
            PUBLIC_BASE_URL: 'http://localhost:3001',
            DOT_REDIRECT_URI_ALLOWLIST: 'http://localhost:6274/oauth/callback',
        })).toEqual([]);
    });

    it('rechaza hosts CIMD que no son hostnames', () => {
        expect(dotConfigErrors({ ...base, DOT_CIMD_HOST_ALLOWLIST: 'https://openai.com' }).join('\n')).toMatch(/DOT_CIMD_HOST_ALLOWLIST/);
    });

    it("DOT_REFRESH_GRACE_SECONDS ausente → 60000 ms; '700' → error", () => {
        expect(loadDotConfig(base).refreshGraceMs).toBe(60_000);
        expect(loadDotConfig({ ...base, DOT_REFRESH_GRACE_SECONDS: '0' }).refreshGraceMs).toBe(0);
        expect(dotConfigErrors({ ...base, DOT_REFRESH_GRACE_SECONDS: '700' }).join('\n')).toMatch(/DOT_REFRESH_GRACE_SECONDS/);
        expect(dotConfigErrors({ ...base, DOT_REFRESH_GRACE_SECONDS: '1.5' }).join('\n')).toMatch(/DOT_REFRESH_GRACE_SECONDS/);
    });

    it('webAppUrl = primer origen de CLIENT_URL', () => {
        expect(loadDotConfig(base).webAppUrl).toBe('https://app.x.com');
        expect(loadDotConfig({ ...base, NODE_ENV: 'development', CLIENT_URL: undefined, PUBLIC_BASE_URL: 'http://localhost:3001' }).webAppUrl)
            .toBe('http://localhost:5173');
    });

    it('loadDotConfig lanza con todos los errores juntos', () => {
        expect(() => loadDotConfig({ ...base, PUBLIC_BASE_URL: 'http://x.com', DOT_REFRESH_GRACE_SECONDS: '700' }))
            .toThrow(/PUBLIC_BASE_URL[\s\S]*DOT_REFRESH_GRACE_SECONDS/);
    });

    it('parseDotConnectorFlag: true/false/1/0 sin importar mayúsculas; lo demás es null', () => {
        for (const v of ['true', 'TRUE', 'True', ' true ', '1']) expect(parseDotConnectorFlag(v)).toBe(true);
        for (const v of ['false', 'FALSE', 'False', '0', '', '  ', undefined]) expect(parseDotConnectorFlag(v)).toBe(false);
        for (const v of ['si', 'yes', 'on', '2', 'verdadero']) expect(parseDotConnectorFlag(v)).toBeNull();
    });

    it('collectEnvironmentErrors: TRUE y 1 validan el conector; un valor inválido falla con mensaje claro', () => {
        const env = { NODE_ENV: 'development', JWT_SECRET: 'un-secreto-de-desarrollo-suficientemente-largo' } as NodeJS.ProcessEnv;
        for (const on of ['TRUE', '1', 'True']) {
            expect(collectEnvironmentErrors({ ...env, DOT_CONNECTOR_ENABLED: on }).join('\n')).toMatch(/PUBLIC_BASE_URL[\s\S]*DOT_CONNECTOR_ENC_KEY/);
        }
        for (const off of ['FALSE', '0']) expect(collectEnvironmentErrors({ ...env, DOT_CONNECTOR_ENABLED: off })).toEqual([]);
        expect(collectEnvironmentErrors({ ...env, DOT_CONNECTOR_ENABLED: 'yes' })).toEqual([
            'DOT_CONNECTOR_ENABLED must be true, false, 1 or 0 (case-insensitive); received "yes".',
        ]);
    });

    it('collectEnvironmentErrors valida el conector solo si DOT_CONNECTOR_ENABLED=true', () => {
        const env = { NODE_ENV: 'development', JWT_SECRET: 'un-secreto-de-desarrollo-suficientemente-largo' } as NodeJS.ProcessEnv;
        expect(collectEnvironmentErrors(env)).toEqual([]);
        expect(collectEnvironmentErrors({ ...env, DOT_CONNECTOR_ENABLED: 'false' })).toEqual([]);
        expect(collectEnvironmentErrors({ ...env, DOT_CONNECTOR_ENABLED: 'si' }).join('\n')).toMatch(/DOT_CONNECTOR_ENABLED/);
        expect(collectEnvironmentErrors({ ...env, DOT_CONNECTOR_ENABLED: 'true' }).join('\n')).toMatch(/PUBLIC_BASE_URL[\s\S]*DOT_CONNECTOR_ENC_KEY/);
        expect(collectEnvironmentErrors({
            ...env,
            DOT_CONNECTOR_ENABLED: 'true',
            PUBLIC_BASE_URL: 'http://localhost:3001',
            DOT_CONNECTOR_ENC_KEY: KEY,
        })).toEqual([]);
    });
});
