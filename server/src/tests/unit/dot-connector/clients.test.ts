import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { OAuthClient } from '@prisma/client';
import prisma from '../../../utils/prisma';
import type { DotConfig } from '../../../dot-connector/config';
import { DotClientsStore } from '../../../dot-connector/clients';

// URL de prueba inventada (fixture); no se copia a producción.
const CB = 'https://chatgpt.com/connector/oauth/cb';
const OTRA = 'https://evil.example/cb';
const CIMD = 'https://chatgpt.com/oauth/client.json';
const T0 = new Date('2026-12-09T12:00:00Z');

function makeCfg(over: Partial<DotConfig> = {}): DotConfig {
    return {
        publicBaseUrl: 'https://x.com',
        resourceUrl: 'https://x.com/mcp',
        publicOrigin: 'https://x.com',
        webAppUrl: 'https://app.x.com',
        redirectUriAllowlist: [CB],
        cimdHostAllowlist: ['chatgpt.com'],
        encKey: Buffer.alloc(32, 1),
        encKeyVersion: 1,
        refreshGraceMs: 60_000,
        ...over,
    };
}

const cimdDoc = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ client_id: CIMD, client_name: 'ChatGPT', redirect_uris: [CB], ...over });

let rows: Map<string, OAuthClient>;
let rejections: Array<{ kind: string; value: string }>;
let logs: string[];

function dcrInput(over: Partial<OAuthClientInformationFull> = {}): OAuthClientInformationFull {
    return {
        client_id: 'id-del-sdk',
        client_id_issued_at: 1,
        redirect_uris: [CB],
        token_endpoint_auth_method: 'client_secret_post',
        client_secret: 'secreto-del-sdk',
        client_secret_expires_at: 0,
        client_name: 'ChatGPT',
        ...over,
    } as OAuthClientInformationFull;
}

beforeEach(() => {
    rows = new Map();
    rejections = [];
    logs = [];
    jest.spyOn(console, 'log').mockImplementation((line: unknown) => {
        logs.push(String(line));
    });
    jest.spyOn(prisma.oAuthClient, 'findUnique').mockImplementation(((args: { where: { clientId: string } }) =>
        Promise.resolve(rows.get(args.where.clientId) ?? null)) as never);
    jest.spyOn(prisma.oAuthClient, 'upsert').mockImplementation(((args: {
        where: { clientId: string };
        create: OAuthClient;
        update: Partial<OAuthClient>;
    }) => {
        const prev = rows.get(args.where.clientId);
        const row = (prev ? { ...prev, ...args.update } : { ...args.create }) as OAuthClient;
        rows.set(args.where.clientId, row);
        return Promise.resolve(row);
    }) as never);
    jest.spyOn(prisma.dotRejectedAttempt, 'findFirst').mockResolvedValue(null);
    jest.spyOn(prisma.dotRejectedAttempt, 'create').mockImplementation(((args: { data: { kind: string; value: string } }) => {
        rejections.push({ kind: args.data.kind, value: args.data.value });
        return Promise.resolve({ id: rejections.length, ...args.data });
    }) as never);
});

describe('DotClientsStore — DCR', () => {
    it('rechaza redirect fuera de la lista, lo registra en log y en DotRejectedAttempt', async () => {
        const store = new DotClientsStore(makeCfg(), { now: () => T0 });
        await expect(store.registerClient(dcrInput({ redirect_uris: [CB, OTRA] }))).rejects.toBeInstanceOf(
            InvalidClientMetadataError,
        );
        expect(rejections).toEqual([{ kind: 'REDIRECT_URI', value: OTRA }]);
        expect(logs.some(l => l.includes('dcr_rechazado'))).toBe(true);
        expect(prisma.oAuthClient.upsert).not.toHaveBeenCalled();
    });

    it('con allowlist vacía todo DCR se rechaza', async () => {
        const store = new DotClientsStore(makeCfg({ redirectUriAllowlist: [] }), { now: () => T0 });
        await expect(store.registerClient(dcrInput())).rejects.toBeInstanceOf(InvalidClientMetadataError);
        expect(rejections).toEqual([{ kind: 'REDIRECT_URI', value: CB }]);
    });

    it('sin redirect_uris se rechaza', async () => {
        const store = new DotClientsStore(makeCfg(), { now: () => T0 });
        await expect(store.registerClient(dcrInput({ redirect_uris: [] }))).rejects.toBeInstanceOf(
            InvalidClientMetadataError,
        );
        expect(prisma.oAuthClient.upsert).not.toHaveBeenCalled();
    });

    it('fuerza cliente público', async () => {
        const store = new DotClientsStore(makeCfg(), { now: () => T0 });
        const out = await store.registerClient(dcrInput());
        expect(out.token_endpoint_auth_method).toBe('none');
        expect(out.client_secret).toBeUndefined();
        expect(out.client_secret_expires_at).toBeUndefined();
        expect(out.redirect_uris).toEqual([CB]);
        // El id lo genera el servidor; nunca se reutiliza uno que llegue de afuera.
        expect(out.client_id).not.toBe('id-del-sdk');
        expect(out.client_id).toMatch(/^[0-9a-f-]{36}$/);
        const saved = rows.get(out.client_id)!;
        expect(saved.kind).toBe('DCR');
        expect(saved.redirectUris).toEqual([CB]);
        expect(JSON.stringify(logs)).not.toContain('secreto-del-sdk');
    });

    it('getClient filtra las redirect_uris que salieron de la lista', async () => {
        const store = new DotClientsStore(makeCfg({ redirectUriAllowlist: [CB, OTRA] }), { now: () => T0 });
        const reg = await store.registerClient(dcrInput({ redirect_uris: [CB, OTRA] }));

        const narrowed = new DotClientsStore(makeCfg({ redirectUriAllowlist: [OTRA] }), { now: () => T0 });
        const got = await narrowed.getClient(reg.client_id);
        expect(got?.redirect_uris).toEqual([OTRA]);
        expect(got?.token_endpoint_auth_method).toBe('none');

        const none = new DotClientsStore(makeCfg({ redirectUriAllowlist: [] }), { now: () => T0 });
        expect(await none.getClient(reg.client_id)).toBeUndefined();
        expect(rejections).toEqual([{ kind: 'CLIENTE', value: reg.client_id }]);
    });

    it('cliente desconocido → recordRejection CLIENTE', async () => {
        const store = new DotClientsStore(makeCfg(), { now: () => T0 });
        expect(await store.getClient('no-existe')).toBeUndefined();
        expect(rejections).toEqual([{ kind: 'CLIENTE', value: 'no-existe' }]);
    });

    it('un fallo al registrar el rechazo no cambia el resultado', async () => {
        jest.spyOn(prisma.dotRejectedAttempt, 'create').mockRejectedValue(new Error('bd caída'));
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const store = new DotClientsStore(makeCfg(), { now: () => T0 });
        expect(await store.getClient('no-existe')).toBeUndefined();
        await expect(store.registerClient(dcrInput({ redirect_uris: [OTRA] }))).rejects.toBeInstanceOf(
            InvalidClientMetadataError,
        );
    });
});

describe('DotClientsStore — CIMD', () => {
    it('CIMD con allowlist vacía no descarga y registra CIMD_HOST', async () => {
        const fetchDoc = jest.fn(async (_url: string) => cimdDoc());
        const store = new DotClientsStore(makeCfg({ cimdHostAllowlist: [] }), { fetchDoc, now: () => T0 });
        expect(await store.getClient(CIMD)).toBeUndefined();
        expect(fetchDoc).not.toHaveBeenCalled();
        expect(rejections).toEqual([{ kind: 'CIMD_HOST', value: 'chatgpt.com' }]);
    });

    it('host fuera de la lista no se sirve ni desde la caché', async () => {
        rows.set(CIMD, {
            id: 1, clientId: CIMD, kind: 'CIMD', redirectUris: [CB], clientName: 'x',
            metadataFetchedAt: T0, createdAt: T0, lastUsedAt: null,
        } as OAuthClient);
        const fetchDoc = jest.fn(async (_url: string) => cimdDoc());
        const store = new DotClientsStore(makeCfg({ cimdHostAllowlist: ['otro.com'] }), { fetchDoc, now: () => T0 });
        expect(await store.getClient(CIMD)).toBeUndefined();
        expect(fetchDoc).not.toHaveBeenCalled();
    });

    it.each([
        ['http://chatgpt.com/oauth/client.json'],
        ['https://chatgpt.com:8443/oauth/client.json'],
        ['https://user:pw@chatgpt.com/oauth/client.json'],
        ['https://chatgpt.com/oauth/client.json#x'],
        [`https://chatgpt.com/${'a'.repeat(180)}`],
    ])('CIMD http o puerto 8443 → undefined (%s)', async url => {
        const fetchDoc = jest.fn(async (_url: string) => cimdDoc({ client_id: url }));
        const store = new DotClientsStore(makeCfg(), { fetchDoc, now: () => T0 });
        expect(await store.getClient(url)).toBeUndefined();
        expect(fetchDoc).not.toHaveBeenCalled();
    });

    it('acepta el puerto 443 explícito', async () => {
        const url = 'https://chatgpt.com:443/oauth/client.json';
        const fetchDoc = jest.fn(async (_url: string) => cimdDoc({ client_id: url }));
        const store = new DotClientsStore(makeCfg(), { fetchDoc, now: () => T0 });
        const got = await store.getClient(url);
        expect(got?.client_id).toBe(url);
        expect(fetchDoc).toHaveBeenCalledWith(url);
    });

    it('client_id del documento distinto → undefined', async () => {
        const fetchDoc = jest.fn(async (_url: string) => cimdDoc({ client_id: 'https://chatgpt.com/otro.json' }));
        const store = new DotClientsStore(makeCfg(), { fetchDoc, now: () => T0 });
        expect(await store.getClient(CIMD)).toBeUndefined();
        expect(rows.has(CIMD)).toBe(false);
    });

    it('documento válido: público, filtra redirect_uris y guarda como CIMD', async () => {
        const fetchDoc = jest.fn(async (_url: string) =>
            cimdDoc({ redirect_uris: [CB, OTRA], token_endpoint_auth_method: 'private_key_jwt' }));
        const store = new DotClientsStore(makeCfg(), { fetchDoc, now: () => T0 });
        const got = await store.getClient(CIMD);
        expect(got).toMatchObject({ client_id: CIMD, redirect_uris: [CB], token_endpoint_auth_method: 'none' });
        expect(rows.get(CIMD)?.kind).toBe('CIMD');
        expect(rows.get(CIMD)?.metadataFetchedAt).toEqual(T0);
        expect(JSON.stringify(logs)).not.toContain('redirect_uris');
    });

    it('sin intersección con la allowlist → undefined y REDIRECT_URI', async () => {
        const fetchDoc = jest.fn(async (_url: string) => cimdDoc({ redirect_uris: [OTRA] }));
        const store = new DotClientsStore(makeCfg(), { fetchDoc, now: () => T0 });
        expect(await store.getClient(CIMD)).toBeUndefined();
        expect(rejections).toContainEqual({ kind: 'REDIRECT_URI', value: OTRA });
    });

    it('caché de 10 min', async () => {
        let now = T0;
        const fetchDoc = jest.fn(async (_url: string) => cimdDoc());
        const store = new DotClientsStore(makeCfg(), { fetchDoc, now: () => now });
        expect(await store.getClient(CIMD)).toBeDefined();
        now = new Date(T0.getTime() + 9 * 60_000);
        expect(await store.getClient(CIMD)).toBeDefined();
        expect(fetchDoc).toHaveBeenCalledTimes(1);
        now = new Date(T0.getTime() + 10 * 60_000 + 1);
        expect(await store.getClient(CIMD)).toBeDefined();
        expect(fetchDoc).toHaveBeenCalledTimes(2);
    });

    it('red caída sirve copia vieja', async () => {
        let now = T0;
        const fetchDoc = jest.fn(async (_url: string) => cimdDoc());
        const store = new DotClientsStore(makeCfg(), { fetchDoc, now: () => now });
        expect(await store.getClient(CIMD)).toBeDefined();

        now = new Date(T0.getTime() + 60 * 60_000);
        fetchDoc.mockRejectedValueOnce(new Error('tiempo_agotado'));
        const stale = await store.getClient(CIMD);
        expect(stale?.redirect_uris).toEqual([CB]);

        // La copia vieja también se filtra con la allowlist vigente.
        const narrowed = new DotClientsStore(makeCfg({ redirectUriAllowlist: [OTRA] }), {
            fetchDoc: jest.fn(async (_url: string) => { throw new Error('red'); }),
            now: () => now,
        });
        expect(await narrowed.getClient(CIMD)).toBeUndefined();
    });

    it('un documento inválido se rechaza aunque haya copia vieja', async () => {
        let now = T0;
        const fetchDoc = jest.fn(async (_url: string) => cimdDoc());
        const store = new DotClientsStore(makeCfg(), { fetchDoc, now: () => now });
        expect(await store.getClient(CIMD)).toBeDefined();
        now = new Date(T0.getTime() + 60 * 60_000);
        fetchDoc.mockResolvedValueOnce('{no es json');
        expect(await store.getClient(CIMD)).toBeUndefined();
    });

    it('descargas concurrentes del mismo documento se agrupan', async () => {
        const fetchDoc = jest.fn(async (_url: string) => cimdDoc());
        const store = new DotClientsStore(makeCfg(), { fetchDoc, now: () => T0 });
        const [a, b] = await Promise.all([store.getClient(CIMD), store.getClient(CIMD)]);
        expect(a).toBeDefined();
        expect(b).toBeDefined();
        expect(fetchDoc).toHaveBeenCalledTimes(1);
    });
});
