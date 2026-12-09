import { promises as dns, type LookupAddress } from 'node:dns';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { isBlockedIp } from './ip-guard';

/**
 * Descarga de texto por HTTPS a prueba de SSRF, para documentos CIMD:
 * host exacto en la allowlist antes de tocar DNS, todas las IPs resueltas
 * revisadas, conexión a la IP ya validada (sin segunda resolución), sin
 * redirecciones, sin agente compartido, con tope de bytes y un único plazo
 * que cubre DNS, conexión, cabeceras y cuerpo.
 */

export type LookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export type SafeFetchErrorCode =
    | 'host_no_permitido'
    | 'ip_bloqueada'
    | 'dns_sin_resultado'
    | 'redireccion'
    | `http_${number}`
    | 'demasiado_grande'
    | 'tiempo_agotado'
    | 'red';

export class SafeFetchError extends Error {
    readonly code: SafeFetchErrorCode;

    constructor(code: SafeFetchErrorCode) {
        super(code);
        this.name = 'SafeFetchError';
        this.code = code;
    }
}

const defaultLookup: LookupFn = async hostname =>
    (await dns.lookup(hostname, { all: true, verbatim: true })) as LookupAddress[];

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * `lookup` para `https.request` que siempre devuelve la IP ya validada.
 * Node la llama con `{ all: true }` (espera un arreglo) cuando usa
 * autoSelectFamily, y sin él en el resto de los casos.
 */
export function pinnedLookup(address: string, family: number) {
    return (_hostname: string, options: { all?: boolean } | undefined, callback: LookupCallback): void => {
        if (options?.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
    };
}

/** Lee el stream como UTF-8 sin pasar de `max` bytes; si se excede, lo destruye. */
export async function readCappedStream(s: NodeJS.ReadableStream, max: number): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of s) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk as Uint8Array);
        total += buf.byteLength;
        if (total > max) {
            (s as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
            throw new SafeFetchError('demasiado_grande');
        }
        chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
}

function parseTarget(raw: string, allowHosts: string[]): URL {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new SafeFetchError('host_no_permitido');
    }
    const portOk = url.port === '' || url.port === '443';
    if (url.protocol !== 'https:' || !portOk || url.username || url.password) {
        throw new SafeFetchError('host_no_permitido');
    }
    if (!allowHosts.includes(url.hostname)) throw new SafeFetchError('host_no_permitido');
    return url;
}

export async function safeFetchText(
    url: string,
    opts: { allowHosts: string[]; timeoutMs: number; maxBytes: number; lookup?: LookupFn },
): Promise<string> {
    // 1. Host exacto en la allowlist, antes de cualquier resolución.
    const target = parseTarget(url, opts.allowHosts);
    const hostname = target.hostname;
    const lookup = opts.lookup ?? defaultLookup;

    let timer: NodeJS.Timeout | undefined;
    let req: ReturnType<typeof https.request> | undefined;
    let res: IncomingMessage | undefined;
    let timedOut = false;

    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            timedOut = true;
            const err = new SafeFetchError('tiempo_agotado');
            req?.destroy(err);
            res?.destroy(err);
            reject(err);
        }, opts.timeoutMs);
        timer.unref?.();
    });

    const run = async (): Promise<string> => {
        // 2. Todas las IPs resueltas deben ser públicas.
        let addresses: Array<{ address: string; family: number }>;
        try {
            addresses = await lookup(hostname);
        } catch {
            throw new SafeFetchError('dns_sin_resultado');
        }
        if (timedOut) throw new SafeFetchError('tiempo_agotado');
        if (!Array.isArray(addresses) || addresses.length === 0) throw new SafeFetchError('dns_sin_resultado');
        if (addresses.some(a => isBlockedIp(a.address) || isIP(a.address) !== a.family)) {
            throw new SafeFetchError('ip_bloqueada');
        }
        const pinned = addresses[0];

        // 3. Conexión a la IP fijada; SNI y Host = hostname.
        const response = await new Promise<IncomingMessage>((resolve, reject) => {
            req = https.request(
                {
                    method: 'GET',
                    host: hostname,
                    servername: hostname,
                    port: 443,
                    path: `${target.pathname}${target.search}`,
                    headers: { accept: 'application/json', 'accept-encoding': 'identity' },
                    lookup: pinnedLookup(pinned.address, pinned.family) as never,
                    agent: false,
                },
                resolve,
            );
            req.on('error', err => reject(err instanceof SafeFetchError ? err : new SafeFetchError('red')));
            req.end();
        });
        res = response;

        // 4. Sin redirecciones, solo 2xx, cuerpo con tope.
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) throw new SafeFetchError('redireccion');
        if (status < 200 || status >= 300) throw new SafeFetchError(`http_${status}`);
        const declared = Number(response.headers['content-length']);
        if (Number.isFinite(declared) && declared > opts.maxBytes) throw new SafeFetchError('demasiado_grande');
        try {
            return await readCappedStream(response, opts.maxBytes);
        } catch (err) {
            throw err instanceof SafeFetchError ? err : new SafeFetchError('red');
        }
    };

    const work = run();
    work.catch(() => undefined); // si gana el plazo, el rechazo tardío no queda sin manejar
    try {
        return await Promise.race([work, deadline]);
    } catch (err) {
        throw timedOut ? new SafeFetchError('tiempo_agotado') : err;
    } finally {
        clearTimeout(timer);
        res?.destroy();
        req?.destroy();
    }
}
