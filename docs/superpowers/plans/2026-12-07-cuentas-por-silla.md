# Cuentas por silla Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** En sucursales con "Cuentas por silla", el mesero anota la silla en cada producto y el cajero puede cobrar a cada silla lo suyo o a toda la mesa.

**Architecture:** Cada `OrderItem` lleva una columna opcional `seat`: `null` significa la mesa. La silla se identifica por mesa de origen más número. El cobro reutiliza la división `by-items` existente (`OrderSplitPlan` y `SplitInvoice`), precargada desde las sillas. Un ajuste por sucursal (`branchable`) enciende la interfaz.

**Tech Stack:** Express + Prisma (MySQL) y Vitest en `server/`; React 18 + TS + Vite y Vitest en `client/`.

**Spec:** `docs/superpowers/specs/2026-12-07-cuentas-por-silla-design.md`

## Global Constraints
- `seat` es `null` o un entero de 1 a 50.
- Mensaje de validación: `La silla debe ser un número entre 1 y 50`.
- Ajuste: clave `tables.seatAccounts`, `type: 'boolean'`, `default: 'false'`, `group: 'ventas'`, `section: 'propinas'`, `label: 'Cuentas por silla'`, `branchable: true`.
- Con el ajuste apagado, ninguna pantalla cambia.
- Etiquetas:
  - `Mesa` para una línea sin silla;
  - `Silla N` para una silla de la mesa actual;
  - `<número de mesa de origen> · Silla N` cuando la línea viene de otra mesa (`originTableId` distinto de la mesa de la orden).
- La silla de una línea solo se puede cambiar mientras la orden no tenga pagos `ACTIVE`. Si el cambio se hace con un `OrderSplitPlan` guardado, el plan se borra.
- Sillas de una mesa: su `capacity`. Si la mesa está en un `TableGroup` ACTIVE, es la suma de las capacidades de sus miembros. Con 1 silla no se muestra selector.
- Textos en español, con el estilo de la app.
- Commits terminan con `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Cada tarea pasa por un agente refutador antes de cerrarse (regla del usuario).

## Review Focus
1. **Línea de otra mesa tras un traslado o una unión.** "Silla 2" de M1 y "Silla 2" de M2 no se mezclan en un mismo comensal. Lo prueban la Tarea 4 (`buildSeatSplitPlan`) y la Tarea 1 (copia de `seat` en el traslado parcial).
2. **Anulación parcial de una línea con silla.** La fila nueva hereda `seat` y `originTableId`. Lo prueba la Tarea 1.
3. **Orden offline (cola) con sillas.** El cuerpo reenviado conserva `seat` por ítem. Lo prueba la Tarea 5 con una prueba del armado del payload.
4. **Cobro con un plan ya guardado.** La precarga por sillas no pisa `storedPlan`, y las líneas anuladas (cantidad 0) no entran. Lo prueba la Tarea 4 (`buildSeatSplitPlan` ignora la cantidad 0) y la Tarea 7 (la opción se oculta si hay `storedPlan`).
5. **Cambio de silla después de un pago.** Se rechaza con 409. Lo prueba la Tarea 2.

---

### Task 1: Columna `seat` y entrada en el servidor

**Files:**
- Create: `server/prisma/migrations/20261207000000_order_item_seat/migration.sql`. Contenido: `ALTER TABLE \`OrderItem\` ADD COLUMN \`seat\` INTEGER NULL;`
- Modify: `server/prisma/schema.prisma`. En `model OrderItem`, después de `notes`, agregar `seat Int?` con un comentario corto.
- Modify: `server/src/middlewares/validate-schemas.ts`. En `addOrderItem.body` agregar `seat: { type: 'number', min: 1, max: 50, integer: true }`. `createOrder` no valida `items[]` aquí: la validación va en el servicio.
- Modify: `server/src/services/order.service.ts`:
  - `static assertSeat(value: unknown): number | null`, junto a `assertGuests`. Acepta `undefined` y `null` (devuelve `null`) y enteros de 1 a 50; si no, lanza `Error('La silla debe ser un número entre 1 y 50')`, mapeado a 400 como `assertGuests`.
  - Pasar `seat` en los tres `tx.orderItem.create`: agregar a una orden existente (~l.856), crear la orden (~l.998) y `addItem` (~l.1113). En los tipos de entrada, `items[].seat?: number | null` y `data.seat?: number | null`.
  - En la anulación parcial (~l.1661), copiar `seat: item.seat` y `originTableId: item.originTableId`.
- Modify: `server/src/services/table-account.service.ts`. En el `select` de ítems (~l.412) agregar `seat: true`. En la copia del traslado parcial (~l.1089), `seat: item.seat`.
- Modify: `server/src/controllers/order.controller.ts`. Reenviar `req.body.seat` en `addItem`.
- Test: `server/src/tests/unit/order-seat.test.ts`, con el mismo estilo de mocks de Prisma que los tests unitarios de `order.service` vecinos.

**Interfaces:**
- Produces: la columna `OrderItem.seat: number | null`, `OrderService.assertSeat(value: unknown): number | null` y las respuestas de orden con `items[].seat`.

- [ ] **Step 1: Write the failing tests**
  - `assertSeat`: `assertSeat(undefined)` y `assertSeat(null)` dan `null`; `assertSeat(3)` da `3`; `assertSeat(0)`, `assertSeat(51)`, `assertSeat(2.5)` y `assertSeat('x')` lanzan `La silla debe ser un número entre 1 y 50`.
  - `addItem` con `seat: 2` crea la fila con `seat: 2`.
  - La anulación parcial de una línea con `seat: 3, originTableId: 7` crea la fila anulada con `seat: 3, originTableId: 7`.
  - El traslado parcial de 1 de 2 unidades con `seat: 2` crea la fila destino con `seat: 2`.
- [ ] **Step 2:** `cd server && npx vitest run src/tests/unit/order-seat.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implementar lo de arriba, y además `npx prisma generate`.
- [ ] **Step 4:** Correr de nuevo esa prueba y luego `npx vitest run src/tests/unit`. Expected: PASS. Correr `npx tsc --noEmit`, que debe quedar limpio.
- [ ] **Step 5:** Aplicar la migración en local: `DATABASE_URL=mysql://root:@localhost:3306/miapitza_costeo_20261119 npx prisma migrate deploy`.
- [ ] **Step 6:** Refutador, luego commit `feat(ordenes): silla opcional por línea`.

### Task 2: Ajuste por sucursal y endpoint para cambiar la silla

**Files:**
- Modify: `server/src/constants/settings-registry.ts`. Agregar la definición `tables.seatAccounts` de Global Constraints, con `description: 'El mesero anota la silla de cada producto y el cobro puede separarse por silla.'`
- Modify: `server/src/services/order.service.ts`. Agregar `static async setItemsSeat(orderId: number, companyId: number, itemIds: number[], seat: number | null): Promise<{ id: number; seat: number | null }[]>`. Hace todo en una transacción:
  - bloquea la orden con `FOR UPDATE`, como `setGuests`;
  - si no existe → `Orden no encontrada` (404);
  - si está `CANCELLED` o `PAID` → 409 `No se puede cambiar la silla de una orden cerrada`;
  - si tiene un pago `ACTIVE` → 409 `La orden ya tiene pagos: la silla no se puede cambiar`;
  - si algún id no es de la orden o tiene cantidad 0 → 400 `Producto no válido para esta orden`;
  - aplica `updateMany` a `seat`;
  - si existe `OrderSplitPlan` para la orden, lo borra.
- Modify: `server/src/middlewares/validate-schemas.ts`. Nuevo `setOrderItemsSeat`: `params.id` requerido y `body.itemIds` requerido, arreglo de 1 a 200 enteros ≥ 1 (usar el tipo de arreglo que ya usa otro esquema; si no hay ninguno, validar en el controlador). `body.seat` admite `null` o un número de 1 a 50.
- Modify: `server/src/routes/order.routes.ts`: `router.patch('/:id/items/seat', requirePermission('orders.edit', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), validate(s.setOrderItemsSeat), OrderController.setItemsSeat);`. Va antes de las rutas `/:id/items/:itemId/...`.
- Modify: `server/src/controllers/order.controller.ts`: `setItemsSeat`. Valida el alcance de sucursal igual que `updateGuests` y emite el mismo evento de websocket de orden actualizada que `updateGuests`.
- Test: `server/src/tests/unit/order-seat.test.ts`, con un bloque nuevo.

**Interfaces:**
- Consumes: Task 1.
- Produces: `PATCH /api/orders/:id/items/seat` con body `{ itemIds: number[], seat: number | null }`, que responde `{ success: true, data: [{ id, seat }] }`. También el ajuste `tables.seatAccounts`, que se lee con `GET /settings/resolved?branchId=`.

- [ ] **Step 1: Failing tests**
  - Cambia la silla de 2 líneas y devuelve `[{id, seat}]`.
  - Con un pago ACTIVE → 409 con el mensaje exacto.
  - Con un `OrderSplitPlan` → lo borra (`orderSplitPlan.deleteMany` llamado).
  - Con un id de otra orden → 400.
  - `seat: null` → las deja en la mesa.
  - La definición `tables.seatAccounts` existe con `branchable: true` y default `'false'`.
- [ ] **Step 2:** Correr. Expected: FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Correr los unitarios y `tsc`. Expected: PASS.
- [ ] **Step 5:** Refutador, luego commit `feat(ordenes): cambiar silla de líneas y ajuste por sucursal`.

### Task 3: "Silla N" en la comanda y el KDS

**Files:**
- Create: `client/src/utils/seatLabel.ts`, con `export function seatLabel(seat: number | null | undefined, originTableNumber?: string | null): string | null`:
  - `null` cuando no hay silla;
  - `Silla N` sin mesa de origen;
  - `<origen> · Silla N` con mesa de origen.
  - Test: `client/src/utils/seatLabel.test.ts`.
- Modify: `client/src/pages/Kitchen.tsx`. En las dos listas de líneas (~l.603 y ~l.856), anteponer `seatLabel(item.seat)` al `detail`: `[seat, modifiers, item.notes].filter(Boolean).join(' · ')`. El tipo de ítem del KDS gana `seat?: number | null`.
- Modify: `server/src/services/ticket-printing.service.ts` (~l.202). Cada ítem lleva `seat: item.seat ?? null`. En el formateo de líneas (~l.286), si hay `seat`, imprimir `  Silla N` debajo del nombre, igual que las notas.
- Test: el test existente de `ticket-printing` (si no hay, `server/src/tests/unit/ticket-printing-seat.test.ts`) prueba que una línea con `seat: 2` imprime `Silla 2` y una sin silla no imprime nada.

**Interfaces:** Produces `seatLabel(seat, originTableNumber?)`, que usan las Tareas 5, 6 y 7.

- [ ] Steps: tests fallan → implementar → `npx vitest run` en client y server más `tsc` → refutador → commit `feat(cocina): mostrar silla en KDS y comanda`.

### Task 4: Lógica pura de sillas en el cliente

**Files:**
- Create: `client/src/utils/seatAccounts.ts`.
- Test: `client/src/utils/seatAccounts.test.ts`.

**Interfaces (Produces):**
```ts
export type SeatTarget = number | null;                       // null = Mesa
export interface SeatLine { id: number; quantity: number; seat: number | null; originTableId?: number | null }
export function seatCountFor(table: { id: number; capacity: number }, group?: { memberTableIds: number[] } | null, tables?: Array<{ id: number; capacity: number }>): number
export function cartMergeKey(menuItemId: number, seat: SeatTarget): string                 // `${menuItemId}|${seat ?? 'mesa'}`
export function groupBySeat<T extends { seat?: number | null }>(lines: T[]): Array<{ seat: SeatTarget; lines: T[] }>  // Mesa primero, luego sillas ascendentes
export function seatKey(line: SeatLine, currentTableId: number): string | null             // null si es de la mesa; si no `${originTableId ?? currentTableId}:${seat}`
export function buildSeatSplitPlan(lines: SeatLine[], currentTableId: number, tableNumberById: Map<number, string>): {
    payers: Array<{ payerName: string; key: string }>;
    owners: Record<number, Array<number | null>>;            // mismo formato que itemUnitOwners de PaymentModal
    sharedLineIds: number[];                                  // líneas de la mesa, sin asignar
} | null                                                      // null si menos de 2 sillas tienen productos
```

- [ ] **Step 1: Failing tests**
  - `seatCountFor`: con capacidad 4 da 4; en un grupo [4, 3] da 7; con capacidad 1 da 1.
  - `cartMergeKey(5, null) !== cartMergeKey(5, 2)`.
  - `groupBySeat` ordena: Mesa, Silla 1, Silla 3.
  - `buildSeatSplitPlan`:
    - con líneas de sillas 1 y 2 y una línea de la mesa → 2 payers, `Silla 1` y `Silla 2`; `owners` con el índice de cada payer por unidad; la línea de la mesa queda en `sharedLineIds`, con owners `null`;
    - con `seat: 2` de la mesa actual y `seat: 2, originTableId: 9` (número `M2`) → 2 payers, `Silla 2` y `M2 · Silla 2`;
    - con una sola silla con productos → `null`;
    - una línea con `quantity: 0` se ignora.
- [ ] **Step 2:** `cd client && npx vitest run src/utils/seatAccounts.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implementar, usando `seatLabel` de la Tarea 3 para `payerName`.
- [ ] **Step 4:** Correr. Expected: PASS.
- [ ] **Step 5:** Refutador, luego commit `feat(pos): lógica de cuentas por silla`.

### Task 5: Tomar el pedido por silla en el POS

**Files:**
- Create: `client/src/hooks/useSeatAccounts.ts`, con `export function useSeatAccounts(branchId: number | null | undefined): boolean`. Usa `fetchResolved(branchId)` de `services/settingsScope.ts` y lee `values['tables.seatAccounts'].value === 'true'`. Ante un error devuelve `false`. Guarda en memoria el resultado por sucursal.
- Create: `client/src/components/pos/SeatSelector.tsx` + `.css`. Props: `{ seats: number; value: SeatTarget; onChange(v: SeatTarget): void }`. Muestra chips `Mesa`, `Silla 1`…`Silla N` en un `SegmentedControl` o con botones del kit `@/ui`, con desplazamiento horizontal si no caben.
- Modify: `client/src/pages/POS.tsx`:
  - `CartItem` gana `seat: SeatTarget`.
  - Estado `seatTarget`, que se reinicia a `null` al cambiar `selectedTable`.
  - `seatMode = useSeatAccounts(selectedTable?.branchId) && orderType === 'DINE_IN' && seats > 1`, con `seats` de `seatCountFor`.
  - Al agregar, `seat: seatMode ? seatTarget : null`. El merge (~l.602) usa `cartMergeKey`.
  - Se pasa `seat` en el payload de crear la orden y en el de agregar a una orden existente, incluida la cola offline: es el mismo objeto, así que se verifica.
- Modify: `client/src/components/OrderCart.tsx`. Props opcionales:
  - `seatMode?: boolean`;
  - `seatCount?: number`;
  - `onChangeLineSeat?(lineId: string, seat: SeatTarget): void`.

  Con `seatMode`, agrupa las líneas con `groupBySeat` bajo los encabezados `Mesa` y `Silla N`, y cada línea tiene un menú "Cambiar silla" con las opciones Mesa y Silla 1…N. Si al cambiar queda junto a una línea igual, se juntan.
- Test: `client/src/utils/seatAccounts.test.ts` gana la prueba del payload: extraer `export function toOrderItemsPayload(cart)` de POS a `seatAccounts.ts` y probar que conserva `seat`. Además, un test de contrato para `OrderCart`, como los `*.contract.test.ts` existentes: con `seatMode` muestra los encabezados `Mesa` y `Silla 2`.

- [ ] Steps: tests fallan → implementar → vitest y `tsc` → verificar en el navegador en local (Italian Food Hall con el ajuste encendido): pedido en S3 con productos de Mesa, Silla 1 y Silla 2, y la orden enviada guarda `seat` (`read_network_requests`) → refutador → commit `feat(pos): tomar pedido por silla`.

### Task 6: Cambiar la silla de líneas ya enviadas

**Files:**
- Modify: `client/src/services/api.ts`. En `ordersAPI`, agregar `setItemsSeat: (orderId: number, itemIds: number[], seat: number | null) => api.patch(\`/orders/${orderId}/items/seat\`, { itemIds, seat })`.
- Modify: el componente que lista las líneas enviadas en el POS con la orden abierta, y `client/src/components/TableDetailPanel.tsx`:
  - con `seatMode`, cada línea con cantidad > 0 muestra su etiqueta (`seatLabel`, o `Mesa`) y la acción "Cambiar silla", que abre un menú con Mesa y Silla 1…N;
  - al elegir llama `setItemsSeat` y recarga la orden;
  - ante un 409 muestra el mensaje del servidor con `showError`.

  Para la mesa de origen, `TableDetailPanel` recibe el mapa `tableNumberById` desde `Tables.tsx`.
- Test: un test de contrato del panel: con `seatMode` aparece "Cambiar silla"; sin él, no.

- [ ] Steps: test falla → implementar → vitest y `tsc` → navegador: cambiar la silla de una línea enviada y verla en el KDS → refutador → commit `feat(mesas): cambiar silla de productos enviados`.

### Task 7: Cobro "Cada silla paga lo suyo"

**Files:**
- Modify: `client/src/components/PaymentModal.tsx`:
  - nuevas props `seatMode?: boolean`, `currentTableId?: number` y `tableNumberById?: Map<number, string>`;
  - calcular `seatPlan = seatMode && !storedPlan ? buildSeatSplitPlan(orderItems, currentTableId, tableNumberById) : null`;
  - si `seatPlan` existe, al inicio del selector de modo aparecen dos acciones: **Cobrar toda la mesa** (el modo de siempre) y **Cada silla paga lo suyo**;
  - **Cada silla paga lo suyo** hace `setMode('split')`, `setSplitStrategy('by-items')`, crea `buildSplitLegs(seatPlan.payers.length)` con el `payerName` de cada payer y aplica `setItemUnitOwners(seatPlan.owners)`;
  - las líneas de `sharedLineIds` se resaltan (clase `is-shared`) mientras tengan unidades sin asignar, con el aviso `Asigna los productos de la mesa` encima de la lista;
  - el resto del flujo no cambia.
- Modify: `client/src/pages/Tables.tsx` y `client/src/pages/POS.tsx`, donde se monta `PaymentModal`, para pasar `seatMode`, `currentTableId` y `tableNumberById`.
- Test: `client/src/components/PaymentModal.contract.test.ts`. Con `seatMode` y sin `storedPlan`, el código contiene la acción `Cada silla paga lo suyo` y aplica `buildSeatSplitPlan`. La lógica en sí ya la cubre la Tarea 4.

- [ ] Steps: test falla → implementar → vitest y `tsc` → navegador local: cobro por sillas con 2 sillas y un producto de la mesa asignado a mano, que genera 2 facturas, y en otra orden "Cobrar toda la mesa" → refutador → commit `feat(cobro): cada silla paga lo suyo`.

### Task 8: Activar y desplegar

- [ ] Encender `tables.seatAccounts` en Italian Food Hall en local, desde Configuración → Propinas y cobro con la sucursal elegida, y repetir la verificación de las Tareas 5, 6 y 7. En otra sucursal, comprobar que nada cambió.
- [ ] Revisión refutadora de toda la rama (todas las tareas juntas).
- [ ] Desplegar el API (`server`, servicio `miapitza`). La migración corre sola en `docker-entrypoint.sh`. Después desplegar la web (`miapitza-web`) con `railway up . --path-as-root --project 37553a42-f509-4f81-a15f-ef09a213387b --environment production --service <servicio> --ci`.
- [ ] En producción, encender el ajuste para Italian Food Hall (sucursal 5) desde Configuración, con la sesión del usuario, y hacer una prueba corta.
