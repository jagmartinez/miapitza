/* global document */
/* eslint-disable @typescript-eslint/no-unused-vars -- script de consola: la función se invoca a mano */
/*
 * Crea Italian Food Hall (SUC4) usando la API de la app, desde una sesión de SUPERADMIN abierta en el navegador.
 * Se usó en producción el 2026-12-07 porque la base de Railway no es accesible desde fuera.
 * Idempotente: reutiliza sucursal, mesas, bodega y caja existentes; el plano solo se guarda si la sucursal no tiene uno (versión 0),
 * para no pisar ajustes hechos desde la pantalla.
 * Uso: pegar en la consola de la web con sesión iniciada y llamar  await createItalianFoodHall({ apiBase: '/api', dryRun: true })
 */
async function createItalianFoodHall({ apiBase = '/api', dryRun = true } = {}) {
    const LAYOUT = {"areas":[{"key":"salon","name":"Salón","kind":"DINING","x":35,"y":11,"width":813,"height":771,"color":"#DFF4E8"},{"key":"barra","name":"Barra","kind":"BAR","x":869,"y":13,"width":225,"height":766,"color":"#FFF1DB"},{"key":"delivery","name":"Delivery","kind":"TAKEAWAY","x":1131,"y":82,"width":203,"height":242,"color":"#E4EEFF"}],"pieces":[["S4",3,"salon",47,83,183,114,"RECTANGLE"],["S3",4,"salon",245,83,181,114,"RECTANGLE"],["S2",3,"salon",443,84,182,113,"RECTANGLE"],["S1",3,"salon",639,84,187,114,"RECTANGLE"],["M6",4,"salon",254,226,162,162,"SQUARE"],["M5",4,"salon",253,403,163,163,"SQUARE"],["M4",4,"salon",253,581,163,163,"SQUARE"],["M1",4,"salon",588,226,165,165,"SQUARE"],["M2",4,"salon",587,406,166,166,"SQUARE"],["M3",4,"salon",590,590,167,167,"SQUARE"],["B1",1,"barra",915,90,119,119,"ROUND"],["B2",1,"barra",915,228,119,119,"ROUND"],["B3",1,"barra",921,363,113,113,"ROUND"],["B4",1,"barra",921,484,116,116,"ROUND"],["B5",1,"barra",921,615,118,118,"ROUND"],["Caja",1,"delivery",1154,150,156,140,"RECTANGLE"]]};
    const BRANCH = { name: 'Italian Food Hall', code: 'SUC4', copyLocationFrom: 'SUC1' };
    const WAREHOUSE = { name: 'BOD Italian Food Hall', code: 'BOD4' };
    const CASH_REGISTER = { name: 'Caja Italian Food Hall' };
    const LOCATION = { salon: 'Salón', barra: 'Barra', delivery: 'Delivery' };
    const log = [];
    const csrf = () => sessionStorage.getItem('csrf_token')
        || decodeURIComponent((document.cookie.split('; ').find((c) => c.startsWith('csrf_token=')) || '=').split('=')[1] || '');
    const call = async (method, path, body, extraHeaders = {}) => {
        const res = await fetch(apiBase + path, {
            method, credentials: 'include',
            headers: { 'Content-Type': 'application/json', ...(method === 'GET' ? {} : { 'x-csrf-token': csrf() }), ...extraHeaders },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || json?.success === false) throw new Error(`${method} ${path} → ${res.status}: ${json?.message || 'sin detalle'}`);
        return json?.data;
    };
    const write = async (label, method, path, body, headers) => {
        if (dryRun) { log.push(`[simulación] ${label}`); return null; }
        const data = await call(method, path, body, headers);
        log.push(label);
        return data;
    };

    const branches = await call('GET', '/branches');
    const source = branches.find((b) => b.code === BRANCH.copyLocationFrom);
    if (!source || source.latitude == null) throw new Error(`Sin coordenadas en ${BRANCH.copyLocationFrom}`);
    let branch = branches.find((b) => b.code === BRANCH.code);
    if (branch && branch.name !== BRANCH.name) throw new Error(`El código ${BRANCH.code} ya es de "${branch.name}"`);
    if (!branch) {
        branch = await write(`Sucursal ${BRANCH.name} creada`, 'POST', '/branches', {
            name: BRANCH.name, code: BRANCH.code,
            latitude: Number(source.latitude), longitude: Number(source.longitude),
            geofenceRadiusM: 50, maxLocationAccuracyM: 30, timezone: source.timezone || 'America/Managua',
            attendanceEnabled: false, status: 'ACTIVE',
        });
        if (dryRun) return log.concat('[simulación] (mesas, plano, bodega y caja se crean después de la sucursal)');
    } else log.push(`Sucursal existente #${branch.id}`);

    const existingTables = await call('GET', `/tables?branchId=${branch.id}`);
    for (const [number, capacity, area] of LAYOUT.pieces) {
        if (existingTables.some((t) => t.number === number)) continue;
        await write(`Mesa ${number} creada`, 'POST', '/tables', { branchId: branch.id, number, capacity, location: LOCATION[area] });
    }

    const plan = await call('GET', `/tables/plan/${branch.id}`);
    if (plan.version === 0 && plan.areas.length === 0) {
        const byNumber = new Map(plan.tables.map((t) => [t.number, t]));
        const tables = LAYOUT.pieces.map(([number, , area, x, y, width, height, shape]) => {
            const table = byNumber.get(number);
            if (!table && !dryRun) throw new Error(`Falta la mesa ${number}`);
            return { id: table?.id, areaClientKey: area, x, y, width, height, rotation: 0, shape, expectedVersion: table?.mapVersion ?? 0 };
        });
        await write('Plano guardado', 'PUT', `/tables/plan/${branch.id}`, {
            expectedVersion: 0, canvas: { width: 1600, height: 1200 },
            areas: LAYOUT.areas.map((a) => ({ clientKey: a.key, name: a.name, kind: a.kind, x: a.x, y: a.y, width: a.width, height: a.height, rotation: 0, shape: 'RECTANGLE', color: a.color })),
            deletedAreaIds: [], tables,
        }, { 'X-Idempotency-Key': `ifh-plan-${branch.id}-${Date.now()}` });
    } else log.push(`Plano existente (versión ${plan.version}); no se toca`);

    const warehouses = await call('GET', '/warehouses');
    const warehouse = warehouses.find((w) => w.code === WAREHOUSE.code);
    if (warehouse && warehouse.branchId !== branch.id) throw new Error(`La bodega ${WAREHOUSE.code} es de otra sucursal`);
    if (!warehouse) await write(`Bodega ${WAREHOUSE.name} creada`, 'POST', '/warehouses', { name: WAREHOUSE.name, code: WAREHOUSE.code, type: 'BRANCH', branchId: branch.id });
    else log.push(`Bodega existente #${warehouse.id}`);

    const registers = await call('GET', `/cash-registers?branchId=${branch.id}`);
    const register = registers.find((r) => r.branchId === branch.id);
    if (!register) await write(`Caja ${CASH_REGISTER.name} creada`, 'POST', '/cash-registers', { name: CASH_REGISTER.name, branchId: branch.id });
    else log.push(`Caja existente #${register.id} (${register.name})`);

    return log;
}
