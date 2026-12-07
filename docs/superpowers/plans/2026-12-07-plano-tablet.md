# Plano de mesas en tablet — Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** En tablet, Mesas abre siempre el plano, el plano llena la pantalla y se puede girar 90° por tablet. En cualquier dispositivo, el encabezado del plano queda en una sola fila aunque se abra el panel de la mesa.

**Architecture:** La lógica pura vive en archivos pequeños con pruebas: detección de tablet, cálculo del ajuste, marco girado, histéresis del modo compacto y guardado del giro. `TableMap.tsx` la consume. Gira el contenedor `.table-map-scale` con `transform` (traslado + giro + escala) y contrarrota las etiquetas. Una barra compacta mueve filtros y acciones secundarias a un panel "Más". `Tables.tsx` fuerza la vista plano en tablet y separa "Orden para llevar" como acción principal.

**Tech Stack:** React 18 + TypeScript, Vite, Vitest + Testing Library, CSS del módulo (`TableMap.css`), lucide-react.

**Spec:** `docs/superpowers/specs/2026-12-07-plano-tablet-design.md`

## Global Constraints
- Tablet = `(pointer: coarse) and (min-width: 601px) and (min-height: 500px)` (ajustado tras la revisión: un teléfono en horizontal no cuenta). Los teléfonos y las computadoras con mouse no cambian su comportamiento, salvo el encabezado.
- El giro solo cambia la vista. No llama a la API ni modifica `areas` o `layout`.
- Clave de guardado: `tables.plan.rotation.<branchId>`, con valores `0 | 90 | 180 | 270`. Un valor inválido se toma como `0`.
- Durante la edición del plano el giro efectivo es 0. Al salir se recupera el giro guardado.
- Los textos de mesas y salones nunca quedan de cabeza.
- "Orden para llevar" siempre está visible en la barra.
- Textos en español, siguiendo el estilo del archivo.

## Review Focus
- Abrir y cerrar el panel de la mesa no debe hacer que la barra oscile entre el modo completo y el compacto. Lo cubre la histéresis de `nextCompactState` (Task 3).
- Cambiar de sucursal debe cargar el giro de la sucursal nueva, sin arrastrar el de la anterior (Task 2).
- `localStorage` puede no estar disponible (modo privado): el plano debe seguir funcionando en 0° (Task 2).
- Un plano sin mesas ni salones no debe generar un ajuste con valores NaN o infinitos (Task 2, `computeFitZoom`).
- Al girar en tablet, el plano debe volver a ajustarse y el desplazamiento volver a 0,0 (Task 2).

---

### Task 1: Detección de tablet y vista plano por defecto

**Files:**
- Create: `client/src/hooks/useIsTablet.ts`
- Test: `client/src/hooks/useIsTablet.test.ts`
- Modify: `client/src/pages/Tables.tsx`: el inicializador de `view` (líneas ~140-145) y `opsActions` (líneas ~1024-1034).

**Interfaces:**
- Produces:
  - `TABLET_MEDIA_QUERY = '(pointer: coarse) and (min-width: 601px) and (min-height: 500px)'`
  - `isTabletEnvironment(matchMedia?: (q: string) => { matches: boolean }): boolean`. Devuelve false sin `window.matchMedia`.
  - `useIsTablet(): boolean`. Escucha el evento `change` del media query.

- [ ] Prueba `isTabletEnvironment`: true con un stub cuyo `matches` sea true para `TABLET_MEDIA_QUERY`; false con `matches` false; false con matchMedia indefinido.
- [ ] Ejecutar `npx vitest run src/hooks/useIsTablet.test.ts`: falla.
- [ ] Implementar el hook. Ejecutar la prueba: pasa.
- [ ] En `Tables.tsx`, el inicializador de `view` devuelve `'plan'` si `isTabletEnvironment()`, sin leer lo guardado. `changeView` no cambia.
- [ ] Commit `feat(mesas): en tablet Mesas abre siempre el plano`.

### Task 2: Ajuste completo y giro del plano

**Files:**
- Create: `client/src/components/tableMapView.ts`
- Test: `client/src/components/tableMapView.test.ts`
- Modify: `client/src/components/TableMap.tsx` (props, `fitToViewport`, lienzo de líneas ~594-712, etiqueta del tipo de salón en la línea ~616) y `client/src/components/TableMap.css`

**Interfaces:**
- Produces (`tableMapView.ts`):
  - `type PlanRotation = 0 | 90 | 180 | 270`
  - `nextRotation(r: PlanRotation): PlanRotation`. Sigue 0→90→180→270→0.
  - `loadPlanRotation(branchId: number | null | undefined, storage?: Pick<Storage,'getItem'>): PlanRotation`. Devuelve 0 si falla o el valor no es válido.
  - `savePlanRotation(branchId, rotation, storage?: Pick<Storage,'setItem'>): void`. Absorbe errores.
  - `rotatedFrame(rotation, boundsWidth, boundsHeight, zoom): { outerWidth: number; outerHeight: number; transform: string }`.
    - 0 → `{ boundsWidth*zoom, boundsHeight*zoom, 'scale(z)' }`
    - 90 → outer intercambiado, `translate(H*z px, 0px) rotate(90deg) scale(z)`
    - 180 → `translate(W*z px, H*z px) rotate(180deg) scale(z)`
    - 270 → `translate(0px, W*z px) rotate(270deg) scale(z)`
    - `transform-origin: 0 0`
  - `computeFitZoom({ availableWidth, availableHeight, boundsWidth, boundsHeight, rotation, fitWholePlan }): number | null`.
    - Con 90/270 intercambia los límites.
    - `fitWholePlan` true → `min(fitW, fitH)`. False → la fórmula actual `min(fitW, max(fitH, fitW*0.75))`.
    - Limita a `[FIT_MIN_ZOOM 0.5, FIT_MAX_ZOOM 1.15]` y redondea a 2 decimales.
    - Devuelve null si algún tamaño es ≤0 o no finito.
- Produces (props de `TableMap`):
  - `touchLayout?: boolean` (tablet): activa el ajuste completo y el botón de giro.
  - `primaryAction?: ReactNode` (lo usa la Task 3).

- [ ] Pruebas:
  - `nextRotation` recorre el ciclo completo.
  - `loadPlanRotation` devuelve 0 con `'45'`, `null` o un storage que lanza error, y 270 con `'270'`. La clave es exactamente `tables.plan.rotation.5`.
  - `rotatedFrame(90, 100, 50, 2)` da `{ outerWidth: 100, outerHeight: 200, transform: 'translate(100px, 0px) rotate(90deg) scale(2)' }`.
  - `rotatedFrame(180, 100, 50, 1).transform` es `'translate(100px, 50px) rotate(180deg) scale(1)'`.
  - `rotatedFrame(270, 100, 50, 1)` da outer 50×100 y `transform` `'translate(0px, 100px) rotate(270deg) scale(1)'`.
  - `computeFitZoom` con 1000×500 de espacio y 1000×1000 de límites: `fitWholePlan` da 0.5 y sin él da 0.75.
  - Con la rotación 90 y 500×1000 de espacio para 1000×500 de límites da 1.
  - Con límites 0 da null.
- [ ] Ejecutar las pruebas: fallan. Implementar `tableMapView.ts`. Ejecutar: pasan.
- [ ] En `TableMap`:
  - Estado `rotation`, cargado con `loadPlanRotation(plan.branchId)` y recargado cuando cambia `plan.branchId`.
  - `viewRotation = editing || !touchLayout ? 0 : rotation`.
  - `fitToViewport` usa `computeFitZoom` con `fitWholePlan: Boolean(touchLayout)` y `rotation: viewRotation`; si devuelve null no hace nada.
  - El efecto de reajuste depende también de `viewRotation`.
  - Con `viewRotation !== 0`, el lienzo usa `rotatedFrame` con `contentBounds`. Con 0 conserva el `canvasWidth*zoom` y el `scale(zoom)` actuales.
- [ ] Botón `IconButton` con el ícono `RotateCw`, etiqueta "Girar plano" y tooltip "Girar 90°". Va dentro del grupo de zoom, solo si `touchLayout && !editing`. Al pulsarlo: `nextRotation`, `savePlanRotation`, `setAutoFit(true)` y desplazamiento a 0,0.
- [ ] Contrarrotación:
  - Variable CSS `--plan-view-rotation: <n>deg` en `.table-map-scale`.
  - Envolver número, estado y capacidad o consumo de cada mesa en `<span className="map-table-label">`.
  - En CSS, `.map-table-label` y `.table-floor-area-label` llevan `transform: rotate(calc(-1 * var(--plan-view-rotation, 0deg)))`. La etiqueta de la mesa gira sobre su centro.
- [ ] La etiqueta del tipo de salón sale de `AREA_KIND_OPTIONS`, para que TAKEAWAY muestre "Retiro" y no "Salón".
- [ ] Ejecutar `npx vitest run src/components` y `npx tsc --noEmit -p .`: pasan.
- [ ] Commit `feat(mesas): ajuste completo y giro del plano en tablet`.

### Task 3: Encabezado compacto en una sola fila

**Files:**
- Create: `client/src/components/tableMapToolbar.ts` (lógica pura del modo compacto)
- Test: `client/src/components/tableMapToolbar.test.ts`
- Modify: `client/src/components/TableMap.tsx` (barra en las líneas ~523-583), `client/src/components/TableMap.css` y `client/src/pages/Tables.tsx` (`opsActions` y props de `TableMap`)

**Interfaces:**
- Produces: `nextCompactState(state: { compact: boolean; neededWidth: number }, measure: { clientWidth: number; scrollWidth: number }): { compact: boolean; neededWidth: number }`.
  - Si no está compacto y `scrollWidth > clientWidth + 1`, pasa a compacto y guarda `neededWidth = scrollWidth`.
  - Si está compacto y `clientWidth >= neededWidth`, vuelve al modo completo.
  - En otro caso devuelve el mismo objeto.
- Consumes: la prop `primaryAction` de la Task 2.

- [ ] Pruebas:
  - Completo con desborde (1000 de ancho, 1300 de contenido) da `{ compact: true, neededWidth: 1300 }`.
  - Compacto con 1200 de ancho y 1300 necesarios sigue compacto: es la histéresis y no oscila.
  - Compacto con 1300 de ancho vuelve a `compact: false`.
  - Completo sin desborde devuelve el mismo objeto (`toBe`).
- [ ] Ejecutar: fallan. Implementar. Ejecutar: pasan.
- [ ] En `TableMap`:
  - `ref` en `.table-map-toolbar`, que pasa a `flex-wrap: nowrap` fuera de la edición. Un `ResizeObserver` aplica `nextCompactState` con `clientWidth` y `scrollWidth`.
  - En compacto, la fila muestra: heading, `branchControl`, `themeControl`, el grupo de zoom con el botón de giro, el botón "Más" (`IconButton` o `Button` con el ícono `MoreHorizontal`, `aria-haspopup="menu"`, `aria-expanded`) y `primaryAction`.
  - El panel "Más" se posiciona como `.ui-topbar__menu` y se cierra con un clic afuera, con Escape o al elegir una acción. Contiene los filtros de estado y zona, "Editar plano", "Nueva mesa", "Administración" y `extraActions`.
  - En modo completo, el orden visual es el mismo de hoy, con `primaryAction` al final.
  - En edición la barra no se compacta y se comporta como hoy.
- [ ] En `Tables.tsx`, "Orden para llevar" sale de `opsActions` y se pasa como `primaryAction`. Históricos y la campana siguen en `extraActions`.
- [ ] En `≤600px` se conserva el CSS móvil actual: el compacto no aplica ahí.
- [ ] Ejecutar `npx vitest run src/components src/pages/Tables.test.tsx` y `npx tsc --noEmit -p .`: pasan.
- [ ] Commit `fix(mesas): encabezado del plano en una sola fila con panel Más`.

### Task 4: Revisión refutadora y verificación en el navegador
- [ ] Revisores refutadores, con el diff y no con mis conclusiones: uno para el giro y el ajuste, otro para la barra compacta y la vista por defecto. Verificar sus hallazgos y corregir.
- [ ] Navegador, Italian Food Hall y Bamboo:
  - 1920 y 1440 sin el panel de la mesa: una fila igual a la de hoy.
  - 1440 con el panel: una fila compacta.
  - 1024×768 y 768×1024 con toque: abre el plano, lo ajusta entero y gira en los cuatro ángulos con los textos derechos; se toca una mesa y se abre su panel.
  - 375: sin cambios.
- [ ] Commit de las correcciones.
