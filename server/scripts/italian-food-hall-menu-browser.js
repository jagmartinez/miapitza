/*
 * Carga el menú de Italian Food Hall (SUC4) usando la API de la app, desde una sesión de SUPERADMIN/ADMIN abierta en el navegador.
 * Fuente: artifact "Menú La Mia Pitza – Template" (8 páginas), transcrito el 2026-12-08.
 * Idempotente. Reglas:
 *  - Plato que ya existe en el catálogo global (branchId null) → solo se fija su precio para SUC4 (MenuItemBranchPrice).
 *    No cambia nombre, receta ni precio de las otras sucursales.
 *  - Plato que ya existe solo en SUC4 → se ajusta el precio si cambió.
 *  - Plato nuevo → se crea exclusivo de SUC4 e INACTIVO (la app exige receta para activarlo).
 *  - Precios "000" del template → no se cargan.
 *  - Extras y "Agrega proteína" → grupos de modificadores propios de IFH, asignados solo a platos exclusivos de SUC4
 *    (asignarlos a un plato global los mostraría en todas las sucursales).
 * Uso: pegar en la consola de la web con sesión iniciada y llamar  await loadItalianFoodHallMenu({ apiBase: '/api', dryRun: true })
 */
async function loadItalianFoodHallMenu({ apiBase = '/api', dryRun = true, branchCode = 'SUC4' } = {}) {
    const BOTELLA = ' — Botella';
    // [nombre, precio, descripción, tipo?] — tipo por defecto el de la categoría.
    const MENU = [
        { category: 'Antipastos', type: 'PREPARED', items: [
            ['Caprese 2.0', 395, 'Stracciatella fresca y tomate en tres versiones, servido con focaccia fina.'],
            ['Sliders de Mortadella', 410, 'Mortadella glaseada en hot honey, provolone y pesto.'],
            ['Ensalada de Rúcula', 495, 'Tomates cherry, stracciatella, prosciutto, melón, vinagreta y reducción de balsámico.'],
            ['Dip de Zucchini', 335, 'Estofado de zucchini y vegetales cremoso, gratinado con mezcla de quesos, acompañado con focaccia forno.'],
            ['Berenjena alla Parmigiana', 327, 'Berenjena rostizada, salsa de tomate natural, mozzarella y parmesano, gratinada.'],
            ['Sopa del Día', 0, 'Pregunta por la sopa de hoy.'],
        ] },
        { category: 'Pizzas', type: 'PREPARED', extras: true, items: [
            ['Dulce Fiery', 620, 'Pepperoni, jalapeño, romero y miel.'],
            ['La Reina', 545, 'Con espiral de pesto, reducción de balsámico y hojas de albahaca.'],
            ['Cotto & Tartufo', 775, 'Salsa blanca con trufa y prosciutto cotto.'],
            ['Della Nonna', 610, 'Chorizo italiano de res, cebolla fina y ricotta.'],
            ['Alla Vodka', 625, 'Salsa de tomate y vodka. Elige 2 toppings (no aplica stracciatella).'],
            ['Basilea', 650, 'Pesto, mozzarella fresca, tomate cherry y reducción de balsámico.'],
            ['La Pedroni', 640, 'Doble pepperoni, doble jalapeño.'],
            ['La Bianco', 745, 'Rúcula marinada y prosciutto encima de una Cheese Bar Pie.'],
            ['Pepperoni', 615, 'La de siempre.'],
            ['Cheese Bar Pie', 555, 'Clásica de queso con ricotta.'],
            ['Caprese', 600, 'Tomate cherry, mozzarella fresca y albahaca.'],
            ['La Cotto', 580, 'Jamón Selva Negra y mozzarella fresca.'],
            ['La Extra', 580, 'Pepperoni y hongos.'],
            ['La Sussanna', 645, 'Jamón Selva Negra, hongos frescos y mozzarella fresca.'],
            ['4 Quesos & Hongos', 630, 'Salsa blanca, 4 quesos con hongos.'],
            ['Maui Pitza', 645, 'Jamón Selva Negra, piña hawaiana, cebolla morada y tocino.'],
            ['La Mia Pitza', 735, 'Elige tus 4 favoritas y te la hacemos en 1.'],
        ] },
        { category: 'Pastas Frescas', type: 'PREPARED', protein: true, items: [
            ['Lasagna al Ragú', 465, 'Lasagna verde de espinaca, ragú de ossobuco, bechamel y mezcla de quesos, gratinada.'],
            ['Radiatori alla Vodka', 435, 'Gratinados y coronados con stracciatella fresca.'],
            ['Tagliatelle "Vero Alfredo"', 410, 'Mantequilla, parmesano y pimienta al gusto.'],
            ['Linguine al Basilico', 425, 'Salteados con tomates cherry, nueces tostadas, stracciatella fresca y reducción de balsámico.'],
            ['Mezzaluna Tartufata', 440, 'Mezzaluna de ricotta y parmesano, salsa blanca y pasta de trufa.'],
        ] },
        { category: 'Platos Fuertes', type: 'PREPARED', items: [
            ['Ribeye Pitzaiolo', 530, 'Acompañado de salsa roja natural, tomates rostizados, ensalada verde marinada y papas fritas.'],
            ['Pollo alla Parmigiana', 510, 'Pollo empanizado, gratinado con tomate natural y mezcla de quesos, con linguine al burro.'],
            ['Milanesa de Bistecca', 550, 'New York empanizado, papas fritas, alioli de romesco y limón.'],
            ['Polpette della Nonna', 485, 'Albóndigas de res y cerdo en salsa de tomate natural, con stracciatella, ensalada verde y focaccia.'],
        ] },
        { category: 'Postres', type: 'PREPARED', items: [
            ['Panna Cotta de Fresas', 168, null],
            ['Salame de Chocolate', 230, null],
        ] },
        { category: 'Bebidas y Vinos', type: 'DIRECT', items: [
            ['Coca-Cola', 52], ['Coca-Cola Zero', 52], ['Fanta Naranja', 52], ['Fanta Roja', 52], ['Fresca', 52],
            ['Sprite', 52], ['Ginger Ale', 52], ['Agua Luna', 40],
            ['Acqua Panna', 0], ['San Pellegrino', 0], ['Agua de soda', 0],
            ['Té helado de la casa', 60, null, 'PREPARED'], ['Limonada natural', 60, null, 'PREPARED'],
            ['Limonada Passion', 60, null, 'PREPARED'], ['Limonada Blood', 60, null, 'PREPARED'],
        ] },
        { category: 'Cocteles', type: 'PREPARED', items: [
            ['Fiery Julia', 380, 'Tequila, sandía, pepino, limón y sirope.'],
            ['Potenza', 425, 'Tequila, calala, limón, sirope, albahaca y pepino.'],
            ['Sardegna', 340, 'Tequila, limón, sirope y pepino.'],
            ['Basilicata', 230, 'Cristalino, albahaca, limón, pepino y sirope.'],
            ['Limoncello Spritz', 350, 'Limoncello, prosecco y soda.'],
            ['Lacio', 305, 'Prosecco, calala, sirope y limón.'],
            ['Veneto', 305, 'Vodka, toronja, sirope y soda.'],
            ['Negroni', 0], ['Aperol Spritz', 0], ['Martini', 0], ['Old Fashioned', 0], ['Cosmopolitan', 0], ['Gin Tonic', 0],
        ] },
        { category: 'Bebidas y Vinos', type: 'DIRECT', suffix: BOTELLA, items: [
            ['Canti Prosecco', 1090, 'Veneto · Prosecco DOC'],
            ['Pasqua Soave', 900, 'Veneto · Soave DOC'],
            ['Pasqua Bardolino', 900, 'Veneto · Bardolino DOC'],
            ['Pasqua Valpolicella', 1100, 'Veneto · Valpolicella DOC'],
            ['Pasqua Merlot', 900, 'Veneto · IGT'],
            ['Chianti Melini', 1100, 'Toscana · Chianti DOCG'],
            ['Lush & Zin Primitivo', 1300, 'Puglia · Primitivo di Manduria DOC'],
            ['Pasqua Passimento Rosso', 1300, 'Veneto · IGT'],
            ['Dibon Brut Reserva', 1090, 'España · Cava DO'],
            ['Montes Sauvignon Blanc', 900, 'Chile'],
            ['Abadia de San Campio Albariño', 1650, 'España · Rías Baixas DO'],
            ['La Vieille Ferme Rosé', 900, 'Francia'],
            ['La Vieille Ferme Rouge', 900, 'Francia · Ventoux AOC'],
            ['Saurus Pinot Noir', 1300, 'Argentina'],
            ['Altanza Capitoso', 900, 'España · Rioja DOCa'],
            ['Kaiken Malbec', 900, 'Argentina'],
            ['Altos las Hormigas Malbec', 1300, 'Argentina'],
            ['Finca Resalso', 1300, 'España · Ribera del Duero DO'],
        ] },
    ];
    // Nombre en el menú → nombre con que el plato ya existe en el catálogo global.
    const ALIASES = {
        'Pepperoni': 'Pitza Pepperoni', 'Caprese': 'Capresse', 'La Sussanna': 'La Sussana',
        '4 Quesos & Hongos': '4 Quesos y Hongos', 'La Pedroni': 'La Pedronni',
    };
    const MODIFIER_GROUPS = [
        { key: 'extras', name: 'Extras pizza (Italian Food Hall)', maxSelect: 21, modifiers: [
            ['Pepperoni', 78], ['Chorizo italiano de res', 78], ['Jamón Selva Negra', 72], ['Prosciutto crudo', 165],
            ['Prosciutto cotto', 140], ['Mortadella', 225], ['Pollo a la parrilla', 200], ['Pollo empanizado', 215],
            ['Ossobuco', 200], ['Anchoas', 185], ['Mozzarella fresca', 60], ['Ricotta', 60], ['Gorgonzola', 85],
            ['Stracciatella', 198], ['Hongos frescos', 72], ['Rúcula marinada', 102], ['Aceitunas negras', 78],
            ['Cebolla caramelizada', 72], ['Cebolla', 24], ['Jalapeño', 24], ['Piña golden', 42],
        ] },
        { key: 'protein', name: 'Agrega proteína (Italian Food Hall)', maxSelect: 10, modifiers: [
            ['Salami', 82], ['Chorizo italiano de res', 78], ['Jamón Selva Negra', 72], ['Prosciutto crudo', 165],
            ['Prosciutto cotto', 140], ['Mortadella', 225], ['Pollo a la parrilla', 200], ['Pollo empanizado', 215],
            ['Ossobuco', 200], ['Anchoas', 185],
        ] },
    ];

    const log = [];
    const pending = [];
    const norm = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[“”"]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const money = (n) => Number(n).toFixed(2);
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

    const branches = await call('GET', '/branches');
    const branch = branches.find((b) => b.code === branchCode);
    if (!branch) throw new Error(`No existe la sucursal ${branchCode}`);
    log.push(`Sucursal ${branch.code} ${branch.name} (#${branch.id})`);

    const categories = await call('GET', '/categories');
    const categoryByName = new Map(categories.map((c) => [norm(c.name), c]));
    const allItems = await call('GET', '/menu-items');
    const effective = await call('GET', `/menu-items?branchId=${branch.id}&effectivePricing=true`);
    const effectivePrice = new Map(effective.map((i) => [i.id, Number(i.price)]));
    // Solo se reutilizan platos globales ACTIVOS: uno inactivo con el mismo nombre suele ser otro producto (p. ej. una focaccia).
    const findAll = (name, scope) => allItems.filter((i) => (scope === 'global' ? i.branchId == null && i.active : i.branchId === branch.id) && norm(i.name) === norm(name));
    const findItem = (name, scope) => findAll(name, scope)[0];

    const ensureCategory = async (name) => {
        const found = categoryByName.get(norm(name));
        if (found) return found.id;
        const created = await write(`Categoría "${name}" creada`, 'POST', '/categories', { name });
        const id = created?.id ?? `nueva:${name}`;
        categoryByName.set(norm(name), { id, name });
        return id;
    };

    const ownedForGroup = { extras: [], protein: [] };
    const counts = { precioSucursal: 0, sinCambio: 0, ajustado: 0, creado: 0, omitido: 0 };
    for (const section of MENU) {
        for (const [baseName, price, description, typeOverride] of section.items) {
            const name = baseName + (section.suffix || '');
            if (!price) { counts.omitido++; log.push(`Omitido (precio 000 en el template): ${name}`); continue; }
            const type = typeOverride || section.type;
            const globalMatches = findAll(ALIASES[baseName] || name, 'global');
            if (globalMatches.length > 1) {
                counts.omitido++;
                log.push(`AMBIGUO, no se toca: "${name}" coincide con varios platos globales (${globalMatches.map((g) => `#${g.id}`).join(', ')})`);
                continue;
            }
            const global = globalMatches[0];
            const owned = findItem(name, 'branch');
            if (global && !owned) {
                const current = effectivePrice.get(global.id) ?? Number(global.price);
                if (money(current) === money(price)) { counts.sinCambio++; log.push(`Sin cambio: ${global.name} ya cuesta ${price} en ${branch.code}`); }
                else {
                    counts.precioSucursal++;
                    await write(`Precio ${branch.code}: ${global.name} (global #${global.id}) ${money(current)} → ${price}`,
                        'POST', `/advanced/pricing/${global.id}/branch/${branch.id}`, { price });
                }
                continue;
            }
            if (owned) {
                if (money(owned.price) === money(price)) { counts.sinCambio++; log.push(`Sin cambio: ${owned.name} (#${owned.id})`); }
                else { counts.ajustado++; await write(`Precio ajustado: ${owned.name} (#${owned.id}) ${money(owned.price)} → ${price}`, 'PUT', `/menu-items/${owned.id}`, { price }); }
                if (section.extras) ownedForGroup.extras.push(owned);
                if (section.protein) ownedForGroup.protein.push(owned);
                continue;
            }
            const categoryId = await ensureCategory(section.category);
            counts.creado++;
            const created = await write(`Nuevo (inactivo, sin receta): ${name} ${price} [${section.category}, ${type}]`, 'POST', '/menu-items', {
                name, price, categoryId, branchId: branch.id, type, ...(description ? { description } : {}),
            });
            pending.push(name);
            const item = created || { id: `nuevo:${name}`, name };
            if (section.extras) ownedForGroup.extras.push(item);
            if (section.protein) ownedForGroup.protein.push(item);
        }
    }

    const groups = await call('GET', '/modifiers/groups');
    for (const spec of MODIFIER_GROUPS) {
        let group = groups.find((g) => norm(g.name) === norm(spec.name));
        if (!group) {
            group = await write(`Grupo de modificadores "${spec.name}" creado`, 'POST', '/modifiers/groups', { name: spec.name, minSelect: 0, maxSelect: spec.maxSelect })
                || { id: `nuevo:${spec.name}`, modifiers: [] };
        } else log.push(`Grupo existente "${group.name}" (#${group.id})`);
        for (const [modName, extraPrice] of spec.modifiers) {
            const existing = (group.modifiers || []).find((m) => norm(m.name) === norm(modName));
            if (!existing) await write(`  + ${modName} ${extraPrice}`, 'POST', '/modifiers/modifiers', { groupId: group.id, name: modName, extraPrice });
            else if (money(existing.price) !== money(extraPrice)) await write(`  ~ ${modName} ${money(existing.price)} → ${extraPrice}`, 'PUT', `/modifiers/modifiers/${existing.id}`, { name: modName, extraPrice });
        }
        for (const item of ownedForGroup[spec.key]) {
            await write(`  Asignado a ${item.name}`, 'POST', '/modifiers/assign', { menuItemId: item.id, groupId: group.id });
        }
    }

    const others = groups.filter((g) => !MODIFIER_GROUPS.some((s) => norm(s.name) === norm(g.name))).map((g) => g.name);
    log.push(`Resumen: ${counts.precioSucursal} precios de sucursal, ${counts.ajustado} ajustados, ${counts.creado} nuevos, ${counts.sinCambio} sin cambio, ${counts.omitido} omitidos (000).`);
    if (pending.length) log.push(`Quedan INACTIVOS hasta cargarles receta (${pending.length}): ${pending.join(', ')}`);
    if (others.length) log.push(`Otros grupos de modificadores existentes (no se tocan): ${others.join(', ')}`);
    return log;
}
