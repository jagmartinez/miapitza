# Caja central y cierre detallado — Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Un mesero sin turno propio puede cobrar en efectivo, y el cobro entra a la caja abierta de la sucursal. Cada cobro cae en exactamente un cierre. El ticket de cierre trae totales, ventas por mesero, por categoría y por producto, y el billetaje completo.

**Architecture:** Una sola función de servidor, `resolveShiftFor`, decide a qué turno pertenece un cobro. La usan el cobro en efectivo, la devolución, el estado del turno y la atribución del cierre. El reporte de cierre agrega campos nuevos. El ticket ESC/POS compartido (`client/src/printing/escpos/cashReport.ts`) los imprime. La app y la web habilitan el efectivo con `centralShift`.

**Tech Stack:** Express + Prisma (MySQL) con jest unit; React web y app Capacitor con vitest; impresión ESC/POS compartida mediante `@web`.

**Spec:** `docs/superpowers/specs/2026-12-10-caja-central-design.md` (léelo completo). Cambio sobre el spec: el rótulo "Cobros" pasa a ser "Órdenes cobradas".

## Global Constraints

- **Sin migraciones ni cambios en `schema.prisma`.** Toda atribución se deriva al leer.
- **Regla de atribución.** Un cobro P (sucursal B, hora t, registrado por U) pertenece:
  1. al turno propio de U en B que cubre t;
  2. si no lo hay, entre los turnos de B que cubren t, a los que empezaron el mismo día calendario que t (zona horaria de la empresa); luego al de `startDate` más antiguo; en empate, el `id` menor. Así una caja olvidada abierta de ayer no captura los cobros de hoy mientras la caja de hoy está abierta.
  - "Cubre" significa `startDate <= t < endDate`, o `endDate` null y `startDate <= t`.
- **Cobro en efectivo sin turno propio:**
  - sin caja abierta en B: error `No hay caja abierta en esta sucursal: pide al cajero que abra turno.`;
  - la caja elegida es de otro día: error `La caja abierta de {cajero} es de otro día: pídele que la cierre y abra una nueva.`
- **Compatibilidad del estado del turno.** `GET /cash-shifts/active-status` conserva todos los campos actuales para el turno propio. Agrega `centralShift: { id, userName, branchId, requiresClose } | null` solo cuando el usuario no tiene turno propio; acepta `?branchId=`. Los APK viejos deben seguir funcionando igual.
- **Rótulos del ticket:** `TOTALES`, `Órdenes cobradas`, `Facturas`, `Ticket promedio`, `Anulaciones`, `POR MESERO`, `POR CATEGORÍA`, `POR PRODUCTO`, y la nota `Montos antes de descuento e IVA`.
- **Ancho del ticket.** Todo cabe en 32, 42 y 48 columnas. Los montos usan `formatAmount` (separador de miles y 2 decimales).
- **Billetaje.** Con desglose se imprimen todas las denominaciones, también las que van en cero. Sin desglose, solo el total, como hoy. Hay una sola lista de denominaciones compartida.
- Textos visibles en español; los comentarios de código, en inglés y breves.
- **Comandos:**
  - server: `npx jest --config jest.unit.config.cjs <path>`;
  - client y mobile: `npx vitest run <path>` y `npx tsc --noEmit -p .`.
- **No hacer:** tocar `server/.env*`, conectarse a bases de datos, ni hacer push o deploy.

## Review Focus

1. **Dos turnos abiertos en la sucursal.** El cobro de un mesero sin turno va al de `startDate` más antiguo y aparece en un solo cierre (cash, card, discount y tip).
2. **El cajero con turno propio que cobra** sigue yendo a su propio turno, aunque haya otra caja más antigua abierta.
3. **Turno ya cerrado al reimprimir.** Solo cuentan los cobros cuya hora cae en su ventana y que la regla le asigna.
4. **Conciliación del cierre.** La suma de las filas POR MESERO es igual a TOTAL VENTAS, y el efectivo por mesero es igual a las ventas en efectivo.
5. **Conteo sin desglose.** No imprime una tabla de denominaciones en cero.

---

### Task 1: Server — resolución de turno y atribución

**Files:**
- Modify:
  - `server/src/services/cash-shift.service.ts`: `salesBreakdown`, `getActiveShiftStatus`, y un nuevo `resolveShiftFor`.
  - `server/src/services/payment.service.ts`: el camino de efectivo, ~l.380-410, y el de devolución en efectivo, ~l.520-560.
  - El controller de `active-status`, para leer `?branchId=`.
- Test: `server/src/tests/unit/cash-central-shift.test.ts`. Usa el mismo estilo de mocks de prisma que `cash-report-sales.test.ts` y `cash-shift-summary.test.ts`.

**Interfaces:**
- Produces:
  - `CashShiftService.resolveShiftFor(db, { userId, companyId, branchId, at: Date }): Promise<{ id, userId, startDate, endDate, userName } | null>`. Aplica la regla de atribución; `db` puede ser `tx` o `prisma`.
  - `CashShiftService.attributedPayments(shift, companyId)`: devuelve los pagos `ACTIVE` de la sucursal en la ventana del turno que la regla le asigna. Cada pago trae `orderId`, `methodType`, `amount`, `createdAt`, `registeredById`, `registeredBy.name` y `order.discount/tipAmount`. Task 2 lo usa.
- `salesBreakdown` deja de filtrar por `registeredById: shift.userId` y usa `attributedPayments`. La regla del "último pago" para descuento y propina compara contra la atribución, no contra `shift.userId`.

- [ ] **Escribir los tests.** Casos:
  - (a) Cajero con turno propio: el efectivo va a su turno.
  - (b) Mesero sin turno con una caja abierta en la sucursal: el efectivo se registra en esa caja y el movimiento queda en ese `shiftId`.
  - (c) Dos cajas abiertas: va a la de `startDate` más antigua.
  - (d) Sin caja: error con el texto exacto.
  - (e) La caja de otro día: error con el nombre del cajero.
  - (f) `salesBreakdown` de cada uno de dos turnos solapados: un pago con tarjeta de un mesero sin turno cuenta solo en el más antiguo, y el del cajero B solo en el de B.
  - (g) `getActiveShiftStatus` sin turno propio y con `branchId`: `hasActiveShift:false` y `centralShift` lleno. Con turno propio, la respuesta es igual a la de hoy.
  - (h) Devolución en efectivo de un mesero sin turno: resuelve la caja central.
- [ ] Correr los tests y confirmar que fallan.
- [ ] Implementar.
- [ ] Correr el archivo nuevo y todos los `cash-*` y `payment-*` de `src/tests/unit`. Todo debe pasar.
- [ ] Commit `feat(caja): caja central por sucursal y atribución única de cobros`.

### Task 2: Server — datos nuevos del reporte de cierre

**Files:**
- Modify: `server/src/services/cash-arqueo.service.ts` (`generateShiftReport`).
- Test: `server/src/tests/unit/cash-report-detail.test.ts`.

**Interfaces:**
- Consumes: `attributedPayments` de Task 1.
- Produces: campos nuevos en la respuesta del reporte, junto a `salesByMethod`:
  - `totals: { ordersPaid: number; invoices: number; averageTicket: number; voids: { count: number; amount: number } }`
  - `byWaiter: { userId: number | null; name: string; cash: number; card: number; transfer: number; total: number }[]`, ordenado por total desc.
  - `byCategory: { name: string; quantity: number; amount: number }[]`, ordenado por monto desc.
  - `byProduct: { name: string; quantity: number; amount: number }[]`, ordenado por monto desc.
- **Reglas:**
  - `byWaiter` agrupa por `registeredById`, con los mismos `methodType` que `salesByMethod`: CASH; CARD; y BANK_TRANSFER u OTHER como transfer. Las filas suman TOTAL VENTAS.
  - Producto y categoría salen de los ítems de las órdenes cuyo último pago la regla asigna a este turno (mismo criterio que descuento y propina).
  - Se usa la cantidad menos `voidedQuantity`; el monto es `precio × cantidad neta`, antes de descuento e IVA. El nombre de la categoría sale de la categoría del producto, o `Sin categoría`.
  - `invoices` cuenta las facturas fiscales emitidas para esas órdenes. `voids` son las cantidades anuladas de esas órdenes.
  - `averageTicket` = (total vendido ÷ órdenes cobradas), redondeado a centavos; 0 si no hay órdenes.

- [ ] **Escribir los tests:**
  - las filas de `byWaiter` suman cash+card+transfer de `salesByMethod`;
  - una cuenta dividida en dos pagos cuenta una vez en producto y categoría;
  - se excluyen los anulados;
  - turno sin ventas: arreglos vacíos y totales en 0.
- [ ] Correr los tests y confirmar que fallan.
- [ ] Implementar.
- [ ] Correr el archivo nuevo y `cash-report-sales.test.ts`. Todo debe pasar.
- [ ] Commit `feat(caja): reporte de cierre con totales, meseros, categorías y productos`.

### Task 3: App y web — cobrar en efectivo con la caja central

**Files:**
- Modify:
  - `client/src/utils/paymentAccess.ts` (`CashShiftScope`, `hasUsableCashShift`);
  - `client/src/pages/Orders.tsx` (pide el estado con `branchId` de la orden, si aplica);
  - `mobile/src/data/waiterApi.ts` (`cashShiftStatus(branchId?)`);
  - `mobile/src/features/waiter/payment/PaymentScreen.tsx`: `shiftBlockOf`, la línea ~131, y la línea ~408 (`shiftIssue`, que hoy solo sale para `isCashier`).
- Test: los tests existentes de `paymentAccess` y de PaymentScreen, más casos nuevos.

**Interfaces:**
- Consumes: `centralShift` de Task 1.
- `hasUsableCashShift(status, orderBranchId)` es true con turno propio vigente en la sucursal (como hoy), o, si no hay turno propio, con `centralShift` de esa sucursal y `requiresClose` en false.
- **Mesero sin turno propio y sin caja central usable:** el efectivo queda deshabilitado y ve un aviso, sea cajero o no.
  - Sin caja: `No hay caja abierta en esta sucursal: pide al cajero que abra turno.`
  - Caja de otro día: `La caja abierta de {cajero} es de otro día: pídele que la cierre y abra una nueva.`
  - Al cajero se le sigue ofreciendo "Abrir turno" como hoy.

- [ ] **Escribir los tests:**
  - `hasUsableCashShift` con `centralShift` vigente da true; con `centralShift` de otro día o de otra sucursal da false;
  - en PaymentScreen, un mesero no cajero con caja central puede elegir Efectivo;
  - sin caja ve el aviso.
- [ ] Correr los tests y confirmar que fallan.
- [ ] Implementar.
- [ ] Correr vitest de `client/src/utils` y de `mobile/src/features/waiter/payment`, y tsc en client y mobile. Todo debe pasar.
- [ ] Commit `feat(cobro): efectivo con la caja central de la sucursal`.

### Task 4: Ticket de cierre — secciones nuevas y billetaje completo

**Files:**
- Create: `client/src/utils/cashDenominations.ts`, la lista única `{ bills: [1000,500,200,100,50,20,10], coins: [10,5,1,0.5,0.25], usdBills: [100,50,20,10,5,1] }`.
- Modify:
  - `client/src/pages/CashShift.tsx` y `mobile/src/features/cash/cashMath.ts`, para importar esa lista (mobile vía `@web/utils/cashDenominations`);
  - `client/src/printing/escpos/cashReport.ts`;
  - `mobile/src/features/cash/reportModel.ts` y el tipo `ShiftReport`, para mapear `totals`, `byWaiter`, `byCategory` y `byProduct`.
- Test: el test existente de `cashReport` y `reportModel`, más casos nuevos.

**Interfaces:**
- Consumes: campos de Task 2. Si faltan (API vieja), las secciones no se imprimen.

**Orden en el ticket, después de VENTAS:**
1. `TOTALES` (`Órdenes cobradas`, `Facturas`, `Ticket promedio`, `Anulaciones`). `Órdenes cobradas` reemplaza el rótulo actual `Cobros`.
2. `POR MESERO`: nombre en una línea; debajo, efectivo, tarjeta y transferencia; total a la derecha.
3. `POR CATEGORÍA` y `POR PRODUCTO`: con `qtyRow`-like o `padLine`, cantidad y monto a la derecha, y la nota `Montos antes de descuento e IVA`.

**Billetaje:** con desglose, todas las denominaciones de la lista en el orden billetes, monedas y US$, con `cantidad x valor  subtotal`, incluidas las que van en 0. Sin desglose, igual que hoy.

- [ ] **Escribir los tests:**
  - las secciones aparecen en orden;
  - `Cobros` ya no aparece y `Órdenes cobradas` sí;
  - con desglose salen las 18 denominaciones;
  - sin desglose no sale ninguna fila de denominación;
  - todo cabe a 32, 42 y 48 con nombres largos y montos de seis cifras;
  - con reporte sin los campos nuevos no aparecen las secciones.
- [ ] Correr los tests y confirmar que fallan.
- [ ] Implementar.
- [ ] Correr vitest de `client/src/printing` y `mobile/src/features/cash`, y tsc en ambos. Todo debe pasar.
- [ ] Commit `feat(caja): ticket de cierre con resumen de ventas y billetaje completo`.
