import type { DotNovedad } from '@prisma/client';
import prisma from '../../utils/prisma';
import type { DotConfig } from '../config';
import { PROPOSALS_PATH } from '../constants';
import { branchNames, localDateTime, sucursalOf } from '../tools/common';
import type { ToolCtx } from '../tools/registry';
import { sanitizeUntrusted, untrustedFields } from '../tools/untrusted';
import { CATALOGO, type TipoNovedad } from './catalogo';

/** Una novedad lista para salir por la tool: los textos de terceros viajan solo en `textoNoConfiable`. */
export interface ItemNovedad {
    id: number;
    tipo: TipoNovedad;
    titulo: string;
    urgente: boolean;
    visibleEn: string;
    ocurrioEn: string;
    entregas: number;
    sucursal: { id: number; nombre: string } | null;
    datos: Record<string, unknown>;
    textoNoConfiable?: Record<string, string | null> | null;
    enlace?: string;
    siguePendiente?: boolean | null;
}

const NOTA_RH = 'Decídela en MiaPitza › Asistente IA › Propuestas o en RH.';
const ES_CAJA: ReadonlySet<TipoNovedad> = new Set(['caja_descuadrada', 'caja_efectivo_alto', 'caja_turno_prolongado']);

type Datos = Record<string, unknown>;

/** `datos` se guarda solo con ids, números y booleanos; aun así, de aquí solo sale lo escalar. */
function escalares(raw: unknown): Datos {
    const out: Datos = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw as Datos)) {
        if (v === null || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    }
    return out;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

interface Resueltos {
    rhHoras: Map<number, { estado: string; empleado: string | null; puesto: string | null }>;
    rhPermisos: Map<number, { estado: string; empleado: string | null; puesto: string | null }>;
    turnos: Map<number, { cajero: string | null; caja: string | null }>;
    productos: Map<number, string>;
}

async function resolver(t: ToolCtx, filas: DotNovedad[]): Promise<Resueltos> {
    const companyId = t.ctx.companyId;
    const idsDe = (pred: (f: DotNovedad) => boolean, campo: string): number[] => [
        ...new Set(filas.filter(pred).map((f) => num((f.datos as Datos | null)?.[campo])).filter((n): n is number => n !== null)),
    ];
    const horas = idsDe((f) => f.tipo === 'solicitud_rh_nueva' && (f.datos as Datos)?.permiso !== true, 'id');
    const permisos = idsDe((f) => f.tipo === 'solicitud_rh_nueva' && (f.datos as Datos)?.permiso === true, 'id');
    const turnos = idsDe((f) => ES_CAJA.has(f.tipo as TipoNovedad), 'turnoId');
    const productos = [
        ...new Set(
            filas
                .filter((f) => f.tipo === 'stock_critico')
                .flatMap((f) => (Array.isArray((f.datos as Datos)?.productos) ? ((f.datos as Datos).productos as Datos[]) : []))
                .map((p) => num(p?.productoId))
                .filter((n): n is number => n !== null),
        ),
    ];
    const persona = { select: { name: true, employee: { select: { jobPosition: { select: { name: true } } } } } } as const;

    const [rhH, rhP, tur, prod] = await Promise.all([
        horas.length
            ? prisma.overtimeRequest.findMany({ where: { id: { in: horas }, companyId }, select: { id: true, status: true, user: persona } })
            : [],
        permisos.length
            ? prisma.leaveRequest.findMany({ where: { id: { in: permisos }, companyId }, select: { id: true, status: true, user: persona } })
            : [],
        turnos.length
            ? prisma.cashShift.findMany({
                where: { id: { in: turnos }, companyId },
                select: { id: true, user: { select: { name: true } }, cashRegister: { select: { name: true } } },
            })
            : [],
        productos.length ? prisma.product.findMany({ where: { id: { in: productos }, companyId }, select: { id: true, name: true } }) : [],
    ]);
    const rh = (r: { status: unknown; user: { name: string; employee: { jobPosition: { name: string } | null } | null } | null }) => ({
        estado: String(r.status),
        empleado: r.user?.name ?? null,
        puesto: sanitizeUntrusted(r.user?.employee?.jobPosition?.name),
    });
    return {
        rhHoras: new Map(rhH.map((r) => [r.id, rh(r)])),
        rhPermisos: new Map(rhP.map((r) => [r.id, rh(r)])),
        turnos: new Map(tur.map((r) => [r.id, { cajero: r.user?.name ?? null, caja: r.cashRegister?.name ?? null }])),
        productos: new Map(prod.map((p) => [p.id, p.name])),
    };
}

/**
 * Resuelve las novedades con consultas por lote filtradas por empresa. Una entidad que ya no
 * existe sale con `null`; una sucursal ajena o borrada, como `sucursal: null`. Mismo orden que `filas`.
 */
export async function describir(t: ToolCtx, filas: DotNovedad[], cfg: DotConfig): Promise<ItemNovedad[]> {
    if (filas.length === 0) return [];
    const companyId = t.ctx.companyId;
    const [res, nombres, previas] = await Promise.all([
        resolver(t, filas),
        branchNames(t, filas.map((f) => f.branchId)),
        prisma.dotNovedadEntrega.findMany({
            where: { companyId, userId: t.ctx.userId, novedadId: { in: filas.map((f) => f.id) } },
            select: { novedadId: true, entregas: true },
        }),
    ]);
    const entregas = new Map(previas.map((p) => [p.novedadId, p.entregas]));
    const enlace = new URL(PROPOSALS_PATH, cfg.webAppUrl).href;

    return filas.map((f): ItemNovedad => {
        const tipo = f.tipo as TipoNovedad;
        const def = CATALOGO[tipo];
        const datos = escalares(f.datos);
        const item: ItemNovedad = {
            id: f.id,
            tipo,
            titulo: def?.titulo ?? f.tipo,
            urgente: f.urgente,
            visibleEn: localDateTime(f.visibleDesde, t.tz),
            ocurrioEn: localDateTime(f.creadoEn, t.tz),
            entregas: entregas.get(f.id) ?? 0,
            sucursal: sucursalOf(f.branchId, nombres),
            datos,
        };
        if (tipo === 'solicitud_rh_nueva') {
            const id = num(datos.id);
            const r = id === null ? undefined : datos.permiso === true ? res.rhPermisos.get(id) : res.rhHoras.get(id);
            item.textoNoConfiable = r ? untrustedFields({ empleado: r.empleado }) : null;
            item.datos = { ...datos, puesto: r?.puesto ?? null, nota: NOTA_RH };
            item.siguePendiente = r ? r.estado === 'PENDING' : null;
            item.enlace = enlace;
        } else if (ES_CAJA.has(tipo)) {
            const id = num(datos.turnoId);
            const r = id === null ? undefined : res.turnos.get(id);
            item.textoNoConfiable = r ? untrustedFields({ cajero: r.cajero }) : null;
            item.datos = { ...datos, caja: r?.caja ?? null };
        } else if (tipo === 'stock_critico') {
            const lista = Array.isArray((f.datos as Datos)?.productos) ? ((f.datos as Datos).productos as Datos[]) : [];
            item.datos = {
                ...datos,
                productos: lista.map((p) => {
                    const pid = num(p?.productoId);
                    return {
                        productoId: pid,
                        existencia: typeof p?.existencia === 'number' ? p.existencia : null,
                        minimo: typeof p?.minimo === 'number' ? p.minimo : null,
                        textoNoConfiable: untrustedFields({ producto: pid === null ? null : (res.productos.get(pid) ?? null) }),
                    };
                }),
            };
        }
        return item;
    });
}
