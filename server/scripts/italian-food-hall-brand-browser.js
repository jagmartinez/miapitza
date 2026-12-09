/* global document */
/* eslint-disable @typescript-eslint/no-unused-vars -- script de consola: la función se invoca a mano */
/*
 * Marca "Italian Food Hall" para el selector de marcas del POS.
 * Crea la marca (si no existe) y se la asigna a los platos PROPIOS de SUC4 (branchId = SUC4).
 * Los platos globales que IFH comparte con Mia Pitza (p. ej. pizzas) NO se tocan: un plato solo tiene una marca.
 * Un plato de SUC4 que ya tiene OTRA marca se reporta y se salta (no se sobrescribe).
 * Idempotente. Uso (consola de la web con sesión de SUPERADMIN/ADMIN):
 *   await brandItalianFoodHall({ dryRun: true })   // simulación: solo lista lo que haría
 *   await brandItalianFoodHall({ dryRun: false })  // aplica
 */
async function brandItalianFoodHall({ apiBase = '/api', dryRun = true, branchCode = 'SUC4', brandName = 'Italian Food Hall', color = '#1F7A4D' } = {}) {
    const log = [];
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
        return json?.data;
    };
    const write = async (label, method, path, body) => {
        if (dryRun) { log.push(`[simulación] ${label}`); return null; }
        const data = await call(method, path, body);
        log.push(label);
        return data;
    };
    const norm = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

    const branch = (await call('GET', '/branches')).find((b) => b.code === branchCode);
    if (!branch) throw new Error(`No existe la sucursal ${branchCode}`);

    const brands = await call('GET', '/menu-brands');
    let brand = brands.find((b) => norm(b.name) === norm(brandName));
    if (brand) {
        log.push(`Marca existente #${brand.id} "${brand.name}"${brand.active ? '' : ' (INACTIVA: actívala en Menú › Marcas)'}`);
    } else {
        brand = await write(`Marca "${brandName}" creada`, 'POST', '/menu-brands', { name: brandName, color, active: true });
    }
    const brandNameById = new Map(brands.map((b) => [b.id, b.name]));

    const items = (await call('GET', `/menu-items?branchId=${branch.id}`)).filter((i) => i.branchId === branch.id);
    const counts = { asignados: 0, yaTenian: 0, otraMarca: 0 };
    for (const item of items) {
        if (brand && item.brandId === brand.id) { counts.yaTenian++; continue; }
        if (item.brandId != null) {
            counts.otraMarca++;
            log.push(`Saltado (ya es de "${brandNameById.get(item.brandId) ?? `#${item.brandId}`}"): ${item.name} (#${item.id})`);
            continue;
        }
        counts.asignados++;
        await write(`Marca asignada: ${item.name} (#${item.id})`, 'PUT', `/menu-items/${item.id}`, { brandId: brand ? brand.id : null });
    }
    log.push(`Platos de ${branch.name}: ${items.length} · a asignar ${counts.asignados} · ya con la marca ${counts.yaTenian} · con otra marca ${counts.otraMarca}`);
    return log;
}
