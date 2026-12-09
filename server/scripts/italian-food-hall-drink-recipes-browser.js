/* global document */
/* eslint-disable @typescript-eslint/no-unused-vars -- script de consola: la función se invoca a mano */
/*
 * Receta (1 unidad del producto de inventario) y activación de las gaseosas/agua de Italian Food Hall (SUC4).
 * Complementa italian-food-hall-menu-browser.js. Vinos, té y limonadas quedan fuera: no tienen producto o receta definidos.
 * Idempotente: un plato que ya tiene receta no se toca. Si un producto no existe o es ambiguo, el plato se salta y se reporta.
 * Uso (consola de la web con sesión de SUPERADMIN/ADMIN):
 *   await loadItalianFoodHallDrinkRecipes({ apiBase: 'https://miapitza-production.up.railway.app/api', dryRun: true })
 */
async function loadItalianFoodHallDrinkRecipes({ apiBase = '/api', dryRun = true, branchCode = 'SUC4' } = {}) {
    // Plato → nombres de producto aceptados, en orden de preferencia (se usa el primero que exista activo y en "unidad").
    const DRINKS = {
        'Coca-Cola': ['COCA COLA REGULAR', 'COCA REGULAR'],
        'Coca-Cola Zero': ['COCA CERO'],
        'Fanta Naranja': ['FANTA NARANJA'],
        'Fanta Roja': ['FANTA ROJA'],
        'Fresca': ['FRESCA'],
        'Sprite': ['SPRITE'],
        'Ginger Ale': ['CANADA DRY GINGER ALE', 'GINGER'],
        'Agua Luna': ['AGUA LUNA', 'BOTELLA DE AGUA 600 ml'],
    };
    const log = [];
    const norm = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const csrf = () => sessionStorage.getItem('csrf_token')
        || decodeURIComponent((document.cookie.split('; ').find((c) => c.startsWith('csrf_token=')) || '=').split('=')[1] || '');
    const call = async (method, path, body) => {
        const res = await fetch(apiBase + path, {
            method, credentials: 'include',
            headers: { 'Content-Type': 'application/json', ...(method === 'GET' ? {} : { 'x-csrf-token': csrf() }) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || json?.success === false) throw new Error(`${method} ${path} → ${res.status}: ${json?.message || 'sin detalle'}`);
        return json;
    };

    const branch = (await call('GET', '/branches')).data.find((b) => b.code === branchCode);
    if (!branch) throw new Error(`No existe la sucursal ${branchCode}`);
    const items = (await call('GET', '/menu-items')).data.filter((i) => i.branchId === branch.id);
    const products = [];
    for (let page = 1; ; page++) {
        const res = await call('GET', `/products?active=true&limit=500&page=${page}`);
        products.push(...res.data);
        if (res.data.length < 500 || page >= (res.pagination?.totalPages ?? page)) break;
    }
    log.push(`Sucursal ${branch.code} (#${branch.id}); ${products.length} productos activos leídos`);

    let done = 0;
    for (const [dish, candidates] of Object.entries(DRINKS)) {
        const owned = items.filter((i) => norm(i.name) === norm(dish));
        if (owned.length !== 1) { log.push(`SALTADO ${dish}: ${owned.length} platos con ese nombre en ${branch.code}`); continue; }
        const item = owned[0];
        if ((item._count?.recipes ?? 0) > 0) { log.push(`Ya tiene receta: ${dish} (#${item.id}, ${item.active ? 'activo' : 'inactivo'})`); continue; }
        let chosen = null;
        for (const name of candidates) {
            const matches = products.filter((p) => norm(p.name) === norm(name) && norm(p.unit) === 'unidad');
            if (matches.length > 1) { chosen = 'ambiguo'; log.push(`SALTADO ${dish}: hay ${matches.length} productos "${name}" (${matches.map((p) => `#${p.id}`).join(', ')})`); break; }
            if (matches.length === 1) { chosen = matches[0]; break; }
        }
        if (chosen === 'ambiguo') continue;
        if (!chosen) { log.push(`SALTADO ${dish}: no existe ninguno de ${candidates.join(' / ')} activo en unidad`); continue; }
        const label = `${dish} (#${item.id}) ← 1 unidad de ${chosen.name} (#${chosen.id}, costo ${Number(chosen.cost ?? 0).toFixed(2)}) y se activa`;
        if (dryRun) { log.push(`[simulación] ${label}`); continue; }
        await call('PUT', `/menu-items/${item.id}/recipes`, { recipes: [{ productId: chosen.id, quantity: 1, unit: chosen.unit }], menuItem: { active: true } });
        log.push(label);
        done++;
    }
    if (!dryRun) log.push(`Listo: ${done} bebidas con receta y activas.`);
    return log;
}
