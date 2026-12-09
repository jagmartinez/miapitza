import { isIP } from 'node:net';

/**
 * Decide si una IP resuelta es un destino prohibido para descargas salientes
 * (SSRF). Falla cerrada: lo que no se puede interpretar como IP literal (incluidas
 * las IPv6 con zona `%eth0`) se considera bloqueado.
 */

/** Rangos IPv4 bloqueados: [red, longitud de prefijo]. */
const BLOCKED_V4: ReadonlyArray<readonly [number, number]> = [
    [v4('0.0.0.0'), 8],
    [v4('10.0.0.0'), 8],
    [v4('100.64.0.0'), 10],
    [v4('127.0.0.0'), 8],
    [v4('169.254.0.0'), 16],
    [v4('172.16.0.0'), 12],
    [v4('192.168.0.0'), 16],
    [v4('224.0.0.0'), 4],
    [v4('240.0.0.0'), 4],
];

function v4(ip: string): number {
    return ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
}

function isBlockedV4Int(value: number): boolean {
    return BLOCKED_V4.some(([net, bits]) => {
        const size = 2 ** (32 - bits);
        return Math.floor(value / size) === Math.floor(net / size);
    });
}

/** Expande una IPv6 válida (según `net.isIP`) a sus 8 grupos de 16 bits. */
function v6Groups(ip: string): number[] | null {
    let text = ip.toLowerCase();
    const lastColon = text.lastIndexOf(':');
    const lastPart = text.slice(lastColon + 1);
    if (lastPart.includes('.')) {
        // IPv4 al final (`::ffff:a.b.c.d`): se reescribe como dos grupos hexadecimales.
        if (isIP(lastPart) !== 4) return null;
        const n = v4(lastPart);
        text = `${text.slice(0, lastColon + 1)}${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
    }
    const halves = text.split('::');
    if (halves.length > 2) return null;
    const parse = (s: string): number[] => (s === '' ? [] : s.split(':').map(h => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN)));
    const head = parse(halves[0]);
    const rest = halves.length === 2 ? parse(halves[1]) : [];
    const known = head.length + rest.length;
    if (halves.length === 1 ? known !== 8 : known > 7) return null;
    const groups = [...head, ...new Array<number>(8 - known).fill(0), ...rest];
    if (groups.some(g => !Number.isInteger(g))) return null;
    return groups;
}

const v4From = (hi: number, lo: number): number => hi * 65536 + lo;

function isBlockedV6(groups: number[]): boolean {
    const [g0, g1, g2, , , g5, g6, g7] = groups;
    const zeros = (from: number, to: number) => groups.slice(from, to).every(g => g === 0);

    if (zeros(0, 8)) return true; // ::
    if (zeros(0, 7) && g7 === 1) return true; // ::1
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8

    // IPv4 embebida: se bloquea si la IPv4 contenida está bloqueada.
    if (zeros(0, 5) && g5 === 0xffff) return isBlockedV4Int(v4From(g6, g7)); // ::ffff:a.b.c.d
    if (zeros(0, 6)) return isBlockedV4Int(v4From(g6, g7)); // ::a.b.c.d
    if (g0 === 0x64 && g1 === 0xff9b && zeros(2, 6)) return isBlockedV4Int(v4From(g6, g7)); // 64:ff9b::/96
    if (g0 === 0x2002) return isBlockedV4Int(v4From(g1, g2)); // 2002::/16 (6to4)
    return false;
}

export function isBlockedIp(ip: string): boolean {
    if (typeof ip !== 'string' || ip.includes('%')) return true;
    const family = isIP(ip);
    if (family === 4) return isBlockedV4Int(v4(ip));
    if (family === 6) {
        const groups = v6Groups(ip);
        return groups ? isBlockedV6(groups) : true;
    }
    return true;
}
