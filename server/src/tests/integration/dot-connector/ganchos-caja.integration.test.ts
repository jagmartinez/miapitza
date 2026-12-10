import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import prisma from '../../../utils/prisma';
import { esperarNovedadesPendientes } from '../../../dot-connector/novedades/ganchos';
import { CashArqueoService } from '../../../services/cash-arqueo.service';

/** Ganchos del cierre de caja sobre la BD de integración. A y B con conexión; el flag se enciende dentro de cada prueba. */

jest.setTimeout(60_000);
const RUN = `${Date.now()}_${process.pid}`;
const companies: number[] = [];
const roles: number[] = [];
let seq = 0;
let A = 0; let B = 0; let userA = 0; let registerA = 0; let branchA = 0;

async function seedCompany() {
    const c = await prisma.company.create({ data: { name: `DOT_GCJ_${RUN}_${companies.length}` } });
    companies.push(c.id);
    return c.id;
}
async function seedBranch(companyId: number) {
    seq += 1;
    return (await prisma.branch.create({ data: { companyId, name: `Suc ${RUN}_${seq}`, code: `C${seq}${process.pid}` } })).id;
}
async function seedUser(companyId: number, branchId: number) {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const role = await prisma.role.create({ data: { name: `DOT_GCJ_ROLE_${tag}`, companyId } });
    roles.push(role.id);
    return (await prisma.user.create({
        data: { name: `Dot gcj ${tag}`, email: `dot_gcj_${tag}@example.test`, username: `dot_gcj_${tag}`, password: 'x', roleId: role.id, companyId, branchId, status: 'ACTIVE' },
    })).id;
}
async function seedGrant(companyId: number, userId: number) {
    await prisma.oAuthGrant.create({
        data: { familyId: randomUUID(), clientId: `dot-gcj-${RUN}`, userId, companyId, scopes: ['dot:read'], resource: 'https://dot.test/mcp', authStamp: 'a'.repeat(64) },
    });
}
async function nuevoTurno() {
    return (await prisma.cashShift.create({ data: { companyId: A, cashRegisterId: registerA, userId: userA, startAmount: 1000 } })).id;
}

beforeAll(async () => {
    A = await seedCompany(); B = await seedCompany();
    branchA = await seedBranch(A); const branchB = await seedBranch(B);
    userA = await seedUser(A, branchA); const userB = await seedUser(B, branchB);
    await seedGrant(A, userA); await seedGrant(B, userB);
    registerA = (await prisma.cashRegister.create({ data: { companyId: A, branchId: branchA, name: `Caja ${RUN}` } })).id;
});
afterEach(() => { delete process.env.DOT_CONNECTOR_ENABLED; jest.restoreAllMocks(); });
afterAll(async () => {
    const where = { companyId: { in: companies } };
    await prisma.dotNovedad.deleteMany({ where });
    await prisma.cashCount.deleteMany({ where: { shift: { companyId: A } } });
    await prisma.cashShift.deleteMany({ where });
    await prisma.cashRegister.deleteMany({ where });
    await prisma.auditLog.deleteMany({ where });
    await prisma.oAuthGrant.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.role.deleteMany({ where: { id: { in: roles } } });
    await prisma.branch.deleteMany({ where });
    await prisma.company.deleteMany({ where: { id: { in: companies } } });
});

const encender = () => { process.env.DOT_CONNECTOR_ENABLED = 'true'; };
/** Cuenta 900 contra 1000 esperados: faltante de 100. */
const desglose = { bills: [{ denomination: 100, count: 9 }], coins: [] as { denomination: number; count: number }[] };
const cerrar = (turno: number, roles: string[], forceClose = false) =>
    CashArqueoService.closeShiftWithArqueo(turno, A, 900, roles, userA, forceClose ? 'Faltante justificado' : undefined, desglose, { forceClose });
const filas = (companyId: number) => prisma.dotNovedad.findMany({ where: { companyId, tipo: 'caja_descuadrada' }, orderBy: { id: 'asc' } });

describe('ganchos de caja (BD real)', () => {
    it('cierre forzado → caja_descuadrada { forzado: true, diferencia } en A y nada en B', async () => {
        encender();
        const turno = await nuevoTurno();
        const r = await cerrar(turno, ['ADMIN'], true);
        await esperarNovedadesPendientes();
        expect(r.forceClosed).toBe(true);
        const f = (await filas(A)).filter((n) => (n.datos as { turnoId: number }).turnoId === turno);
        expect(f).toHaveLength(1);
        expect(f[0]).toMatchObject({ branchId: branchA, urgente: true, datos: { turnoId: turno, forzado: true, diferencia: -100 } });
        expect(await filas(B)).toHaveLength(0);
    });

    it('dos rechazos del cajero y luego el forzado → 2 filas', async () => {
        encender();
        const turno = await nuevoTurno();
        for (let i = 0; i < 2; i += 1) {
            await expect(cerrar(turno, ['CAJERO'])).rejects.toMatchObject({ code: 'CASH_DIFF_EXCEEDS_TOLERANCE', statusCode: 403 });
            await esperarNovedadesPendientes();
        }
        await cerrar(turno, ['ADMIN'], true);
        await esperarNovedadesPendientes();
        const f = (await filas(A)).filter((n) => (n.datos as { turnoId: number }).turnoId === turno);
        expect(f.map((n) => (n.datos as { forzado: boolean }).forzado).sort()).toEqual([false, true]);
    });

    it('ADMIN sin forceClose → 403 y sin filas', async () => {
        encender();
        const turno = await nuevoTurno();
        await expect(cerrar(turno, ['ADMIN'])).rejects.toMatchObject({ code: 'CASH_DIFF_EXCEEDS_TOLERANCE' });
        await esperarNovedadesPendientes();
        expect((await filas(A)).filter((n) => (n.datos as { turnoId: number }).turnoId === turno)).toHaveLength(0);
    });

    it('bandeja lenta (5 s) → el cierre y el rechazo responden en menos de 1 s con el mismo error', async () => {
        encender();
        jest.spyOn(prisma.dotNovedad, 'create').mockImplementation((() => new Promise((r) => setTimeout(() => r({}), 5000))) as never);
        const turno = await nuevoTurno();
        let t = performance.now();
        await expect(cerrar(turno, ['CAJERO'])).rejects.toMatchObject({ code: 'CASH_DIFF_EXCEEDS_TOLERANCE', statusCode: 403 });
        expect(performance.now() - t).toBeLessThan(1000);
        t = performance.now();
        const r = await cerrar(turno, ['ADMIN'], true);
        expect(performance.now() - t).toBeLessThan(1000);
        expect(r.forceClosed).toBe(true);
        await esperarNovedadesPendientes();
    });

    it('flag apagado → sin filas', async () => {
        const turno = await nuevoTurno();
        await expect(cerrar(turno, ['CAJERO'])).rejects.toMatchObject({ code: 'CASH_DIFF_EXCEEDS_TOLERANCE' });
        const r = await cerrar(turno, ['ADMIN'], true);
        await esperarNovedadesPendientes();
        expect(r.forceClosed).toBe(true);
        expect((await filas(A)).filter((n) => (n.datos as { turnoId: number }).turnoId === turno)).toHaveLength(0);
    });
});
