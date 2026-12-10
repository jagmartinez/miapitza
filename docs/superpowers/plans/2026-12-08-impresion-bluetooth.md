# Impresión Bluetooth ESC/POS — plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Las tablets imprimen por Bluetooth directo en impresoras PR-350BT: cuenta, factura y cierre en salón; comandas y avisos de cambio automáticos en cocina, sin duplicados ni pérdidas.

**Architecture:** Generador ESC/POS puro en `client/src/printing/escpos/` (la app lo importa con `@web`). El servidor guarda cada impresión de cocina como `KitchenPrintJob`, creado en la misma transacción que el cambio de negocio, y la tablet de cocina lo reclama con token. Transporte por plataforma detrás de `PrinterTransport`: plugin nativo Java (app) y Web Serial (web).

**Tech Stack:** TypeScript, React, Capacitor 6 (plugin Java), Express + Prisma (MySQL), vitest (client, mobile), jest + @swc/jest (server).

**Spec:** `docs/superpowers/specs/2026-12-08-impresion-bluetooth-design.md`

## Global Constraints

- Papel 80 mm, **48 columnas**; todo texto pasa por `ticketText()` antes de codificarse.
- `ESC t n` usa índice de tabla: por defecto CP850 → 2, WPC1252 → 16, CP858 → 19; página por defecto **CP850**.
- Cada trabajo de impresión: tiempo máximo **15 s**, **1** reintento, un trabajo a la vez por tablet.
- Reclamo de cocina vence a los **2 min**; ciclo de impresión de cocina cada **30 s** + eventos + vuelta a primer plano.
- Ningún fallo de impresión bloquea cobro, envío a cocina, anulación, cancelación, traslado ni cierre (fallo de transporte/impresora; el registro del trabajo en BD sí es parte de la transacción del cambio).
- Entrega "al menos una vez": nunca perder una comanda; duplicado solo si se pierde la confirmación sin reintento posible.
- Sin impresora configurada, cada pantalla se comporta exactamente como hoy.
- Textos de interfaz en español; mensajes de error: "Impresora apagada o fuera de alcance", "Sin permiso de Bluetooth", "Navegador no compatible (usa Chrome)", "Vuelve a emparejar la impresora".
- Cambiar impresora o rol: permiso `printers.manage` (SUPERADMIN, ADMIN). Si la sesión de la tablet no lo tiene (siempre en cocina), la pantalla pide **autorización de administrador** con el mismo login de `DeviceSetupScreen` (`api.adminLogin`), sin reemplazar la sesión y descartando el token del admin al terminar. Los demás solo ven estado e imprimen prueba.
- Permiso Bluetooth en la app: se pide **solo** en la pantalla Impresora; la impresión automática nunca abre diálogos.
- Android: `minSdk` 28; el plugin se compila por línea de comandos en la Tarea 10 (`gradlew`); APK e instalación en Android Studio solo en la Tarea 11.
- `OrderItem` no tiene asiento: las líneas de comanda/aviso **no** llevan `seat`; sí `originTableNumber` cuando aplica.
- `ticketText` conserva además `¿ ¡`; `€` solo se conserva si la página es CP858 o WPC1252 (`ticketText(input, codePage?)`). `testPage` escribe su línea de caracteres sin pasar por `ticketText`.
- Tamaño doble (`GS ! 0x11`) = **24 columnas**.

## Review Focus

1. Tablet de cocina sin red unos minutos y luego vuelve: espera que salgan todas las comandas pendientes, una vez cada una, en orden de llegada. → Tarea 3 (`imprime pendientes en orden tras reconexión`) y Tarea 9 (`corre el ciclo al reconectar (CONNECTED) y en resume`).
2. Mesero anula una línea justo cuando cocina reclama la comanda: espera que la comanda salga sin la línea o que salga el aviso, nunca ninguno. → Tarea 6 (`anulación concurrente con reclamo: foto sin la línea o aviso, nunca ninguno`).
3. Anulación parcial de una línea con modificadores cuando la comanda ya salió: espera aviso con nombre, modificadores, notas, cantidad anulada y restante. → Tarea 4b (`aviso de anulación parcial lleva snapshot completo`).
4. Impresora apagada en salón al cobrar: el cobro termina y aparece "Reintentar / Usar método anterior". → Tarea 8b (`cobro completado aunque la impresión falle`).
5. Dos tablets de cocina abiertas a la vez: cada trabajo se imprime en una sola. → Tarea 6 (`dos reclamos concurrentes, un ganador`).

---

## Fase 0 — Prueba real (gate)

### Task 0: Spike con la PR-350BT en Chrome Android

**Files:**
- Create: `spikes/bt-printer/index.html` (desechable, no se integra)

- [ ] **Step 1:** Página única con botones: "Emparejar" (`navigator.serial.requestPort()`), "Probar CP850/1252/858" (para cada índice 2, 16, 19: `ESC @`, `ESC t n`, línea `á é í ó ú ñ Ñ ¿ ¡ €`, nombre de la página, `GS V 66 0`), "Comanda de ejemplo" (texto doble alto + corte). Escritura con `open({ baudRate: 9600 })`, trozos de 512 bytes, `releaseLock()` y `close()` en `finally`.
- [ ] **Step 2:** Servirla desde la laptop (`npx http-server spikes/bt-printer -p 8080`) y en la tablet habilitar `chrome://flags/#unsafely-treat-insecure-origin-as-secure` con `http://<IP-laptop>:8080` (Web Serial exige contexto seguro).
- [ ] **Step 3 (manual, con el usuario):** emparejar la PR-350BT en Ajustes de Android, abrir la página, imprimir cada prueba. Anotar: índice de página correcto, si recargar y reiniciar Chrome conserva el puerto (`getPorts()`), y qué pasa con la impresora apagada (error y tiempo).
- [ ] **Step 4:** Registrar resultados en `docs/superpowers/plans/CHECKPOINT-impresion-bluetooth.md`. Decisión:
  - La impresora no responde ESC/POS por SPP en absoluto (tampoco desde una app de prueba como RawBT): **detener todo** y replantear con el usuario.
  - Solo falla Web Serial (emparejar o persistencia de `getPorts()`): replantear **solo la Fase 5** y seguir con las Tareas 1–11.
  - Las Tareas 1–6 no esperan al spike; el spike solo fija el índice de página por defecto.
- [ ] **Step 5:** Commit del checkpoint (la carpeta `spikes/bt-printer` también, marcada como desechable en su `<title>`).

---

## Fase 1 — Generador ESC/POS

### Task 1: Texto, páginas de códigos y builder

**Files:**
- Create: `client/src/printing/escpos/text.ts`, `codepages.ts`, `builder.ts`, `index.ts`
- Modify: `mobile/src/features/print/closeTicket.ts:5,17` (importa `TICKET_WIDTH` y `ticketText` desde `@web/printing/escpos`, elimina sus copias)
- Test: `client/src/printing/escpos/escpos.test.ts`

**Interfaces:**
- Produces:
  - `TICKET_WIDTH = 48`; `DOUBLE_WIDTH = 24`; `ticketText(input: string, codePage?: CodePage): string` (movido; añade `¿ ¡` a lo conservado y `€` solo con CP858/WPC1252); `padLine(left: string, right: string, width = TICKET_WIDTH): string`; `wrap(text: string, width = TICKET_WIDTH): string[]`.
  - `type CodePage = 'CP850' | 'CP858' | 'WPC1252'`; `DEFAULT_CODEPAGE_INDEX: Record<CodePage, number>`; `encode(text: string, page: CodePage): Uint8Array`.
  - `interface EscPosConfig { codePage: CodePage; codePageIndex: number }`.
  - `class EscPosBuilder(cfg: EscPosConfig)` con `init() align(a: 'left'|'center'|'right') bold(on) size(s: 'normal'|'double') invert(on) text(s) line(l, r) rule(ch: '-'|'=') feed(n) cut() bytes(): Uint8Array` (encadenables).

- [ ] **Step 1: Tests que fallan**

```ts
it('init + página de códigos', () => {
  expect([...new EscPosBuilder({ codePage: 'CP850', codePageIndex: 2 }).init().bytes()]).toEqual([0x1b, 0x40, 0x1b, 0x74, 2]);
});
it('corte parcial con avance', () => { expect([...b().cut().bytes()].slice(-4)).toEqual([0x1d, 0x56, 0x42, 0x00]); });
it('negrita, doble, invertido, alineado', () => {
  expect([...b().bold(true).bytes()]).toEqual([0x1b, 0x45, 1]);
  expect([...b().size('double').bytes()]).toEqual([0x1d, 0x21, 0x11]);
  expect([...b().invert(true).bytes()]).toEqual([0x1d, 0x42, 1]);
  expect([...b().align('center').bytes()]).toEqual([0x1b, 0x61, 1]);
});
it('codifica acentos en CP850', () => { expect([...encode('ñá', 'CP850')]).toEqual([0xa4, 0xa0]); });
it('codifica en WPC1252', () => { expect([...encode('ñá', 'WPC1252')]).toEqual([0xf1, 0xe1]); });
it('padLine rellena a 48', () => { expect(padLine('Total', '12.50')).toHaveLength(48); });
it('conserva ¿¡ y € según página', () => {
  expect(ticketText('¿Sí? ¡Ya! 5€')).toBe('¿Sí? ¡Ya! 5E');
  expect(ticketText('5€', 'CP858')).toBe('5€');
});
it('envuelve líneas largas y translitera', () => {
  const lines = wrap(ticketText('Pizza cuatro quesos con orilla rellena y extra de jalapeños 🔥 sin cebolla'));
  expect(lines.every((l) => l.length <= 48)).toBe(true);
  expect(lines.join(' ')).not.toMatch(/[^\x20-\x7eñÑáéíóúÁÉÍÓÚ·]/);
  expect(lines[0].endsWith(' ')).toBe(false);
});
```
(`b()` = builder CP850/2 sin `init`.)

- [ ] **Step 2:** `cd client && npx vitest run src/printing/escpos/escpos.test.ts` → FAIL (módulos no existen).
- [ ] **Step 3:** Implementar. `encode` usa tablas de 128 entradas (0x80–0xFF) por página; caracteres sin entrada → `?`. `wrap` corta por palabra; palabra > ancho se parte.
- [ ] **Step 4:** Mismo comando → PASS. Además `cd mobile && npx vitest run src/features/print` → PASS (closeTicket igual salvo `¿ ¡`).
- [ ] **Step 5:** Commit `feat(impresion): generador ESC/POS base`.

### Task 2: Plantillas

**Files:**
- Create: `client/src/printing/escpos/templates.ts`, `client/src/printing/escpos/types.ts`
- Test: `client/src/printing/escpos/templates.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces (en `types.ts`, contrato con el servidor de la Tarea 4):

```ts
export interface KitchenTicketLine { quantity: number; name: string; modifiers: string[]; notes: string | null; originTableNumber: string | null }
export interface KitchenTicket { orderNumber: string; table: string; waiter: string; time: string; batchSequence: number; items: KitchenTicketLine[]; notes: string | null }
export type KitchenNoticeKind = 'ANULACION' | 'CANCELACION' | 'CAMBIO_MESA';
export interface KitchenNoticeLine { name: string; modifiers: string[]; notes: string | null; voidedQuantity: number; remainingQuantity: number }
export interface KitchenNotice { kind: KitchenNoticeKind; orderNumber: string; table: string; fromTable?: string; toTable?: string; at: string; actor: string; reason: string | null; lines: KitchenNoticeLine[] }
export type KitchenPrintPayload = { kind: 'COMANDA'; ticket: KitchenTicket } | { kind: KitchenNoticeKind; notice: KitchenNotice };
```
- Produces (en `templates.ts`): `comanda(t: KitchenTicket, cfg: EscPosConfig, opts?: { reprint?: boolean }): Uint8Array`; `aviso(n: KitchenNotice, cfg, opts?: { reprint?: boolean }): Uint8Array`; `kitchenPayload(p: KitchenPrintPayload, cfg, opts?): Uint8Array`; `invoiceTicket(s: PrintableInvoiceSnapshot, kind: 'cuenta' | 'factura', cfg): Uint8Array` (rótulos de `renderPreInvoiceHtml` para cuenta y `renderInvoiceHtml` para factura, `invoicePrint.ts:185,189`); `textDocument(text: string, cfg): Uint8Array` (init + página + texto + corte, para `closeTicket`); `testPage(cfg): Uint8Array`.
- Helper de prueba: `decode(bytes): string` que quita secuencias ESC/GS y decodifica la página, en `templates.test.ts`.

- [ ] **Step 1: Tests que fallan**
  - `comanda`: contiene `MESA 5`, `#000123`, `2 x PIZZA MARGARITA` en doble tamaño (cada línea en doble ≤ 24 columnas, nombre largo se parte), modificadores con `  + `, nota con `  * `, `De mesa 3` si hay `originTableNumber`; con `batchSequence: 2` muestra `ENVÍO 2`; con `reprint` muestra `REIMPRESIÓN`; termina en corte.
  - `aviso`: `ANULACION` muestra `*** ANULACIÓN ***` invertido, `Anulado: 1  Queda: 2`, modificadores y notas; `CAMBIO_MESA` muestra `Mesa 3 -> Mesa 7`; `CANCELACION` muestra `*** PEDIDO CANCELADO ***` y el motivo.
  - `invoiceTicket`: con un snapshot de ejemplo (`client/src/utils/invoicePrint.ts:3` como tipo) produce los mismos rótulos que `renderInvoiceHtml` en 80 mm: razón social, RUC, número de factura (solo `factura`), ítems, subtotal, descuento, impuesto, propina, total, pagos; `cuenta` dice `PRE-CUENTA` y no tiene número de factura.
  - `testPage`: contiene el nombre de la página y `á é í ó ú ñ ¿ ¡ €` codificados con la página activa (sin `ticketText`).
  - Todas las líneas decodificadas ≤ 48.
- [ ] **Step 2:** `cd client && npx vitest run src/printing/escpos/templates.test.ts` → FAIL.
- [ ] **Step 3:** Implementar con `EscPosBuilder`; rótulos en el mismo orden y textos que el HTML correspondiente.
- [ ] **Step 4:** Mismo comando → PASS.
- [ ] **Step 5:** Commit `feat(impresion): plantillas comanda, avisos, cuenta, factura y prueba`.

### Task 3: Cola de impresión y transporte común

**Files:**
- Create: `client/src/printing/transport.ts`, `client/src/printing/printQueue.ts`, `client/src/printing/kitchenCycle.ts`
- Test: `client/src/printing/printQueue.test.ts`, `client/src/printing/kitchenCycle.test.ts`

**Interfaces:**
- Produces:
  - `interface PrinterTransport { isSupported(): boolean; send(bytes: Uint8Array): Promise<void> }`
  - `type PrinterErrorKind = 'unavailable' | 'permission' | 'unsupported' | 'timeout' | 'io' | 'not-configured'`; `class PrinterError extends Error { kind: PrinterErrorKind }`; `printerErrorMessage(kind): string` (mensajes de Global Constraints).
  - `createPrintQueue(transport: PrinterTransport, opts?: { timeoutMs?: number; retries?: number }): { run(bytes: Uint8Array): Promise<void> }` — serie estricta; `timeout` y `retries` por defecto 15000 / 1; no reintenta `permission`, `unsupported`, `not-configured`.
  - `interface KitchenPrintApi { pending(branchId: number): Promise<{ id: number; createdAt: string }[]>; claim(jobId: number, branchId: number): Promise<{ claimed: true; token: string; payload: KitchenPrintPayload } | { claimed: false }>; confirm(jobId: number, token: string): Promise<boolean>; reprintBatch(batchId: number, branchId: number): Promise<{ jobId: number; payload: KitchenPrintPayload; token: string | null }> }`
  - `interface PendingConfirmStore { list(): Promise<{ jobId: number; token: string }[]>; add(e): Promise<void>; remove(jobId: number): Promise<void> }`
  - `runKitchenPrintCycle(deps: { api: KitchenPrintApi; store: PendingConfirmStore; print: (bytes: Uint8Array) => Promise<void>; render: (p: KitchenPrintPayload) => Uint8Array; branchId: number }): Promise<{ printed: number; failed: number; lastError?: PrinterError }>` — primero confirma los guardados; luego por cada pendiente en orden de `createdAt`: claim → print → `store.add` → `confirm` → `store.remove`; al primer fallo de impresión se detiene (no salta comandas). Una confirmación guardada que responde `false` (el trabajo ya no está pendiente) se borra; un error de red la deja guardada.
  - `reprintKitchenBatch(deps & { batchId: number }): Promise<void>` — `reprintBatch` → print con `reprint: true` → si hay token, `add`/`confirm`/`remove`.

- [ ] **Step 1: Tests que fallan**
  - Cola: dos `run` simultáneos llaman a `send` en serie; `send` que nunca resuelve → `PrinterError('timeout')` a los 15 s (fake timers); `io` reintenta 1 vez; `permission` no reintenta.
  - Ciclo: `imprime pendientes en orden tras reconexión` (3 pendientes desordenados → impresos por `createdAt`); confirmación guardada se reintenta antes de reclamar; `claimed:false` se salta sin imprimir; fallo de impresión no confirma ni sigue con los demás; error de red en `confirm` deja la entrada guardada; `confirm` → `false` la borra.
  - Reimpresión con token confirma; sin token no confirma.
- [ ] **Step 2:** `cd client && npx vitest run src/printing` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Mismo comando → PASS.
- [ ] **Step 5:** Commit `feat(impresion): cola serie y ciclo de impresión de cocina`.

---

## Fase 2 — Servidor

### Task 4a: Modelo, migración, permiso y tipos

**Files:**
- Modify: `server/prisma/schema.prisma` (modelo nuevo + relaciones inversas en `Order`, `KitchenBatch`, `Branch`)
- Create: `server/prisma/migrations/20261208000000_kitchen_print_jobs/migration.sql`
- Create: `server/src/types/kitchen-print.ts` (copia de los tipos de `client/src/printing/escpos/types.ts`)
- Modify: `server/prisma/seed.ts:108-109`, `server/src/services/company-provisioning.service.ts:35-36` (permiso `printers.manage`)
- Test: `server/src/tests/unit/kitchen-print-types.contract.test.ts`

**Interfaces:**
- Produces:

```prisma
enum KitchenPrintJobKind { COMANDA ANULACION CANCELACION CAMBIO_MESA }
enum KitchenPrintJobStatus { PENDING PRINTED SKIPPED }
model KitchenPrintJob {
  id Int @id @default(autoincrement())
  companyId Int
  branchId Int
  orderId Int
  kitchenBatchId Int?
  kind KitchenPrintJobKind
  status KitchenPrintJobStatus @default(PENDING)
  payload Json?
  ticketSnapshot Json?
  printClaimToken String? @db.VarChar(64)
  printClaimedAt DateTime?
  printedAt DateTime?
  createdAt DateTime @default(now())
  company Company @relation(fields: [companyId], references: [id])
  branch Branch @relation(fields: [branchId], references: [id])
  order Order @relation(fields: [orderId], references: [id])
  kitchenBatch KitchenBatch? @relation(fields: [kitchenBatchId], references: [id])
  @@index([branchId, status, createdAt])
  @@index([orderId, kind])
}
```
  - Inversas `kitchenPrintJobs KitchenPrintJob[]` en `Company`, `Branch`, `Order`, `KitchenBatch`.
  - Migración: `CREATE TABLE` + `INSERT IGNORE` de `printers.manage` en `Permission` y `_PermissionToRole` para SUPERADMIN y ADMIN (patrón `20261120_operational_devices_pin/migration.sql:40-47`). Sin backfill de trabajos.

- [ ] **Step 1: Test que falla**: contrato — `server/src/types/kitchen-print.ts` y `client/src/printing/escpos/types.ts` son idénticos salvo la primera línea de comentario; si el archivo del cliente no se puede leer, el test **falla** (no se salta).
- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs src/tests/unit/kitchen-print-types.contract.test.ts` → FAIL.
- [ ] **Step 3:** Esquema, migración, seed, provisión, tipos; `npx prisma generate`.
- [ ] **Step 4:** Mismo comando → PASS; `npx tsc --noEmit -p .` → sin errores.
- [ ] **Step 5:** Commit `feat(cocina): modelo KitchenPrintJob y permiso printers.manage`.

### Task 4b: Servicio de trabajos de impresión de cocina

**Files:**
- Create: `server/src/services/kitchen-print.service.ts`
- Test: `server/src/tests/unit/kitchen-print.service.test.ts`

**Interfaces:**
- Consumes: Task 4a.
- Produces:
  - `kitchen-print.service.ts`, clase `KitchenPrintService` (todos `static`, `tx: Prisma.TransactionClient`):
    - `createComandaJob(tx, a: { companyId; branchId; orderId; kitchenBatchId }): Promise<void>`
    - `lockOrderJobs(tx, orderId): Promise<KitchenPrintJob[]>` — `SELECT … FROM KitchenPrintJob WHERE orderId = ? AND kind = 'COMANDA' FOR UPDATE`.
    - `hasPaperOut(job): boolean` — `ticketSnapshot != null`.
    - `recordVoid(tx, a: { companyId; orderId; kitchenBatchId; line: KitchenNoticeLine; actorName: string; reason: string | null }): Promise<void>`
    - `recordCancel(tx, a: { companyId; orderId; actorName; reason }): Promise<void>` — `SKIPPED` a COMANDA sin foto; aviso solo si alguna con foto y algún lote no `RELEASED`.
    - `recordFullTransfer(tx, a: { companyId; orderId; fromTable: string; toTable: string; actorName }): Promise<void>`
    - `pending(companyId, branchId): Promise<{ id: number; createdAt: Date }[]>`
    - `claim(companyId, branchId, jobId): Promise<{ claimed: true; token: string; payload: KitchenPrintPayload } | { claimed: false }>` — lee `orderId` del trabajo con el cliente global **fuera** de la transacción (como `readOrderTableIdOutsideTransaction`); dentro de `transactionWithP2034Retry` la primera sentencia es `OrderService.lockTableThenOrder` (Table → Order), luego el trabajo `FOR UPDATE` (si su `orderId` cambió, no reclama); aplica reglas de §5.5 (vencimiento 2 min, `kitchenAutoPrintSince`, `SKIPPED` si pedido CANCELLED/DELIVERED, lote RELEASED o sin líneas > 0); toma la foto si no hay; token `crypto.randomBytes(24).toString('hex')`.
    - `confirm(companyId, jobId, token): Promise<boolean>` — `updateMany` por `id`, `printClaimToken`, `status: PENDING`.
    - `reprintBatch(companyId, branchId, batchId): Promise<{ jobId: number; payload: KitchenPrintPayload; token: string | null }>` — mismo orden de bloqueo; si el lote no tiene trabajo COMANDA (lotes anteriores a la migración) lo crea con estado `PRINTED`; toma foto si no hay; si sigue `PENDING`, toma el reclamo (ignora vencimiento) y devuelve token.
    - `autoPrintSince(companyId, branchId): Promise<Date | null>` / `enableAutoPrint(companyId, branchId, userId): Promise<Date>` — `BranchSettingOverride` con `name = 'kitchen.autoPrintSince'`, valor ISO.
    - `kitchenTicketForBatch(tx, batchId): Promise<KitchenTicket>` — ítems del lote con cantidad > 0 y sin `voidedAt`; mismas fuentes de datos que `generateKitchenTicket` (`ticket-printing.service.ts:179`), pero con el tipo `KitchenTicket`: `time` ISO string, `notes` `null` si vacío, `batchSequence` = `KitchenBatch.sequence`.
    - `actorName(tx, userId?: number): Promise<string>` — `tx.user.findUnique({ select: { name } })`; sin usuario → `'Sistema'`.

- [ ] **Step 1: Tests que fallan** (patrón de mock `order-kitchen-line-void.test.ts:19,120-135`):
  - `createComandaJob` crea `PENDING` con lote.
  - `claim`: la primera sentencia del `tx` es el bloqueo Table→Order y el trabajo se bloquea después (orden en `$queryRaw.mock.invocationCallOrder`); reclamo vigente de otro → `claimed:false`; vencido (>2 min) → reclama; antes de `kitchenAutoPrintSince` → `claimed:false`; pedido CANCELLED → `SKIPPED`; lote RELEASED → `SKIPPED`; lote sin líneas → `SKIPPED`; segunda vez devuelve la **misma** foto.
  - `confirm` con token correcto tras vencer → true; token ajeno → false.
  - `recordVoid` sin foto → no crea aviso; con foto → crea `ANULACION` con `payload.lines[0]` completo (`aviso de anulación parcial lleva snapshot completo`).
  - `recordCancel`: sin foto → todas `SKIPPED` y sin aviso; con foto y lote no RELEASED → aviso; todo RELEASED → sin aviso.
  - `recordFullTransfer` con foto → `CAMBIO_MESA` con origen/destino.
  - `reprintBatch` de un lote sin trabajo crea uno `PRINTED` con foto y devuelve `token: null`.
- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs src/tests/unit/kitchen-print.service.test.ts` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Mismo comando → PASS; `npx tsc --noEmit -p .` → sin errores.
- [ ] **Step 5:** Commit `feat(cocina): trabajos de impresión con reclamo y avisos`.

### Task 5: Enganchar los trabajos a los flujos de negocio

**Files:**
- Modify: `server/src/services/order.service.ts` (`sendToKitchen` ~l.2164-2177; `voidKitchenItem` ~l.1494-1650; `cancelWithTransaction` ~l.2792-3063)
- Modify: `server/src/services/pedidosya.service.ts:375-388` (`handleNewOrder`)
- Modify: `server/src/services/table-account.service.ts:1009-1024` (`transfer`, rama FULL)
- Test: amplía `server/src/tests/unit/kitchen-batch.test.ts`, `order-kitchen-line-void.test.ts`, `order-cancel-waiter-boundary.test.ts`, `pedidosya-operational-contract.test.ts`, `table-account.service.test.ts`

**Interfaces:**
- Consumes: Task 4b (`createComandaJob`, `lockOrderJobs`, `recordVoid`, `recordCancel`, `recordFullTransfer`, `actorName`).

- [ ] **Step 1: Tests que fallan**
  - `sendToKitchen` llama `createComandaJob` con el `kitchenBatch.id` recién creado, dentro del mismo `tx`; sin lote nuevo, no lo llama.
  - `handleNewOrder` (PedidosYa) igual.
  - `voidKitchenItem`: tras `lockTableThenOrder` llama `lockOrderJobs` y `recordVoid` con nombre, modificadores, notas, cantidad anulada y restante; en reintento idempotente (replay) no llama `recordVoid`.
  - `cancelWithTransaction` llama `recordCancel` después de `lockTableThenOrder`.
  - `transfer` FULL llama `recordFullTransfer` con números de mesa origen/destino; parcial no lo llama.
  - Un error en `recordVoid` hace fallar la transacción completa (no queda anulación sin aviso).
- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs src/tests/unit/kitchen-batch.test.ts src/tests/unit/order-kitchen-line-void.test.ts src/tests/unit/order-cancel-waiter-boundary.test.ts src/tests/unit/pedidosya-operational-contract.test.ts src/tests/unit/table-account.service.test.ts` → FAIL en los nuevos.
- [ ] **Step 3:** Implementar los llamados (actor con `KitchenPrintService.actorName(tx, actorUserId | cancelledById | actorId)`, leído después de los bloqueos).
- [ ] **Step 4:** Mismo comando → PASS; `npm run test:unit` completo → PASS.
- [ ] **Step 5:** Commit `feat(cocina): crear comandas y avisos en envío, anulación, cancelación y traslado`.

### Task 6: Rutas, evento en tiempo real y prueba de concurrencia

**Files:**
- Modify: `server/src/routes/order.routes.ts:30-33` (antes de `/:id`), `server/src/controllers/order.controller.ts`, `server/src/middlewares/validate-schemas.ts`
- Modify: `server/src/services/order.service.ts` `getKitchenQueue` (~l.3437) — cada fila agrega `printJobId: number | null`, `printedAt: string | null` de su COMANDA.
- Modify: `server/src/services/websocket.service.ts` — `broadcastKitchenPrintJob(criteria)` con tipo `KITCHEN_PRINT_JOB`.
- Test: `server/src/tests/unit/kitchen-print-routes.test.ts`, amplía `operational-route-permissions.test.ts`; integración `server/src/tests/integration/kitchen-print-claim.test.ts`

**Interfaces:**
- Produces (todas bajo `/orders`; `branchId` obligatorio: usuario de empresa sin `branchId` → 400 `"Indique la sucursal"`; `branchId` explícito validado con `assertBranchAccess(req.user, branchId)` → sucursal ajena = error de alcance):
  - `GET /kitchen/print-jobs/pending?branchId=` (`kds.view`) → `{ data: { id, createdAt }[] }`
  - `POST /kitchen/print-jobs/:id/claim { branchId }` (`kds.view`) → `{ data: { claimed, token?, payload? } }`
  - `POST /kitchen/print-jobs/:id/printed { token }` (`kds.view`) → `{ data: { ok: boolean } }`
  - `POST /kitchen/batches/:batchId/reprint { branchId }` (`kds.view`) → `{ data: { jobId, payload, token } }`
  - `POST /kitchen/print-settings/enable { branchId }` (`printers.manage`) → `{ data: { since } }`
  - Después del commit de envío, PedidosYa `handleNewOrder`, anulación, cancelación y traslado, `broadcastKitchenPrintJob({ companyId, branchId, roles: ['COCINA','CHEF','ADMIN','SUPERADMIN'] })`.

- [ ] **Step 1: Tests que fallan**: permisos de cada ruta; sin `branchId` con usuario de empresa → 400; `branchId` de otra sucursal con usuario de sucursal → error de alcance (`assertBranchAccess`); respuesta con forma exacta; la cola incluye `printJobId` y `printedAt`.
- [ ] **Step 2:** Integración (BD de prueba, con bodega/insumos de fixture que `voidKitchenItem` necesita, `order.service.ts:1630-1636`):
  - `dos reclamos concurrentes, un ganador`: `Promise.all` de dos `claim` → exactamente un `claimed:true`.
  - `anulación concurrente con reclamo: foto sin la línea o aviso, nunca ninguno`: forzar el solapamiento con una barrera (un hook de prueba en `claim` que espera una promesa después de bloquear) y correr la anulación mientras el reclamo mantiene el bloqueo; repetir con el orden inverso (anulación retiene, reclamo espera). En ambos órdenes: o la foto excluye la línea o existe `ANULACION`.
- [ ] **Step 3:** `cd server && npx jest --config jest.unit.config.cjs src/tests/unit/kitchen-print-routes.test.ts src/tests/unit/operational-route-permissions.test.ts` → FAIL; implementar; → PASS.
- [ ] **Step 4:** `cd server && npm run test:integration` → PASS (incluye el nuevo).
- [ ] **Step 5:** Commit `feat(cocina): API de trabajos de impresión y evento KITCHEN_PRINT_JOB`.

---

## Fase 3 — App (con transporte simulado)

### Task 7: Configuración de impresora y servicio de impresión en la app

**Files:**
- Modify: `mobile/src/core/session.ts` (métodos nuevos en `createSessionStore`), `mobile/src/features/device/DeviceSetupScreen.tsx` (guardar `branchId` si no se guarda ya)
- Create: `mobile/src/features/print/printerConfig.ts`, `mobile/src/features/print/printService.ts`, `mobile/src/features/print/bluetoothTransport.ts`, `mobile/src/features/print/fakeTransport.ts`
- Modify: `mobile/src/features/print/printOut.ts:55-58,81-90` (`print(text)` usa `printService` con `textDocument`; `printOrShare` cae a compartir con `PrinterUnavailable` **o cualquier `PrinterError`**)
- Test: `mobile/src/features/print/printService.test.ts`, amplía `printOut.test.ts`

**Interfaces:**
- Consumes: Tasks 1-3.
- Produces:
  - `interface DevicePrinterConfig { address: string; name: string; role: 'SALON' | 'COCINA'; codePage: CodePage; codePageIndex: number }`
  - En el session store: `printerConfig(): Promise<DevicePrinterConfig | null>`, `savePrinterConfig(c): Promise<void>`, `clearPrinterConfig(): Promise<void>` (clave `printer.config.v1`); `branchId(): Promise<number | null>`, `saveBranchId(id)`; `pendingPrintConfirms(): PendingConfirmStore` (clave `printer.pendingConfirm.v1`).
  - `interface BluetoothPrinterPlugin { listBonded(): Promise<{ devices: { name: string; address: string }[] }>; checkPermission(): Promise<{ granted: boolean }>; requestPermission(): Promise<{ granted: boolean }>; send(o: { address: string; base64: string }): Promise<void> }` vía `registerPlugin<BluetoothPrinterPlugin>('BluetoothPrinter')`.
  - `createBluetoothTransport(getAddress: () => Promise<string | null>): PrinterTransport` — `checkPermission` antes de enviar; sin permiso → `PrinterError('permission')` sin pedirlo; errores nativos `unavailable`/`io` por código.
  - `createPrintService(deps: { store; transport: PrinterTransport }): { config(): Promise<DevicePrinterConfig | null>; printBytes(build: (cfg: EscPosConfig) => Uint8Array): Promise<void>; printTest(): Promise<void> }` — sin config → `PrinterError('not-configured')`; usa `createPrintQueue`.
  - `fakeTransport()` para pruebas: guarda los bytes enviados, falla a demanda.
- [ ] **Step 1: Tests que fallan**: sin config → `not-configured`; con config envía bytes con el índice configurado; permiso negado → `permission` sin llamar `requestPermission`; `printOrShare` con impresora → `'printed'`, sin → `'shared'` (como hoy), impresora con error `io`/`timeout`/`unavailable` → `'shared'`.
- [ ] **Step 2:** `cd mobile && npx vitest run src/features/print` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Mismo comando → PASS.
- [ ] **Step 5:** Commit `feat(app): configuración y servicio de impresión Bluetooth`.

### Task 8a: Pantalla Impresora en la app

**Files:**
- Create: `mobile/src/features/print/PrinterScreen.tsx`, `mobile/src/features/device/AdminAuthorize.tsx` (formulario de login de admin extraído de `DeviceSetupScreen.tsx:92-115`, reutilizado por ambas pantallas)
- Modify: `mobile/src/features/device/DeviceSetupScreen.tsx` (usa `AdminAuthorize`), `mobile/src/features/waiter/WaiterHome.tsx:17` (ruta `printer`), `mobile/src/features/waiter/tables/TablesScreen.tsx:297-308` (botón Impresora), `mobile/src/features/kitchen/KitchenBoard.tsx:178-197` (botón Impresora)
- Test: `mobile/src/features/print/PrinterScreen.test.tsx`, `DeviceSetupScreen.test.tsx` sin regresión

**Interfaces:**
- Consumes: Task 7, Task 6 (`POST /orders/kitchen/print-settings/enable`), `testPage`, `can(user, perm)` (`mobile/src/core/permissions.ts:5`).
- Produces: `AdminAuthorize({ api, onAuthorized: (admin: LoginUser, token: string) => void, onCancel })`; `PrinterScreen({ services, user: LoginUser, onBack })`. Si `can(user, 'printers.manage')` o tras `AdminAuthorize` con un admin que lo tenga: lista de emparejadas, rol (por defecto según `deviceType`), página de códigos, "Guardar" (pide permiso Bluetooth aquí; rol COCINA llama `enable` con el token del admin, que se descarta al salir), "Imprimir prueba". Sin permiso: estado + "Imprimir prueba" + "Cambiar (administrador)".
- [ ] **Step 1: Tests que fallan**: sin permiso no se ven los controles de cambio; "Cambiar (administrador)" con admin válido los muestra y al salir se descarta el token; guardar con rol COCINA llama `enable`; Bluetooth negado → mensaje "Sin permiso de Bluetooth" y no guarda.
- [ ] **Step 2:** `cd mobile && npx vitest run src/features/print src/features/device` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Mismo comando → PASS.
- [ ] **Step 5:** Commit `feat(app): pantalla Impresora con autorización de administrador`.

### Task 8b: Impresión en salón (app)

**Files:**
- Modify: `mobile/src/data/waiterApi.ts` (`invoiceData(orderId): Promise<PrintableInvoiceSnapshot>` → `GET /invoices/:id`; tipar `preinvoice` como `PrintableInvoiceSnapshot`, ambos devuelven `InvoiceData`)
- Modify: `mobile/src/features/waiter/tables/TableActionsSheet.tsx:73` (acción "Imprimir cuenta"), `TablesScreen.tsx:383-395` (factura: imprimir; "Compartir PDF" secundario), `mobile/src/features/waiter/payment/PaymentDone.tsx:25` (imprimir factura al terminar), `mobile/src/features/cash/CloseReportScreen.tsx:83-95`
- Test: amplía `payment.invoice.test.tsx`, `tableActions.test.tsx`, `cash.report.test.tsx`

**Interfaces:**
- Consumes: Task 7, `invoiceTicket`, `textDocument`.
- [ ] **Step 1: Tests que fallan**: cuenta imprime `invoiceTicket(…, 'cuenta')`; `cobro completado aunque la impresión falle` (PaymentDone muestra éxito del cobro y el aviso con "Reintentar" y "Usar método anterior" → `sharePdf`); sin impresora, factura se comparte en PDF como hoy; cierre imprime por Bluetooth y si falla cae a compartir.
- [ ] **Step 2:** `cd mobile && npx vitest run src/features/waiter src/features/cash` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Mismo comando → PASS.
- [ ] **Step 5:** Commit `feat(app): impresión de cuenta, factura y cierre en salón`.

### Task 9: Cocina automática en la app

**Files:**
- Modify: `mobile/src/features/kitchen/kitchenApi.ts:35` (métodos de `KitchenPrintApi`), `mobile/src/features/kitchen/kitchenTypes.ts` (`printJobId`, `printedAt` en `KitchenBatch`)
- Create: `mobile/src/features/kitchen/useKitchenPrinter.ts`
- Modify: `mobile/src/features/kitchen/KitchenBoard.tsx` (indicador en la barra, "Reimprimir" y "Sin imprimir" en `KitchenCard`), `useKitchenQueue.ts:24` (`KITCHEN_PRINT_JOB` en `REFETCH_TYPES`)
- Test: `mobile/src/features/kitchen/useKitchenPrinter.test.tsx`, amplía `KitchenCard.test.tsx`

**Interfaces:**
- Consumes: `runKitchenPrintCycle`, `reprintKitchenBatch`, `kitchenPayload`, Task 7, Task 6 (rutas).
- Produces: `useKitchenPrinter(o: { api: KitchenPrintApi; service; store: PendingConfirmStore; realtime: KitchenRealtime; branchId: number | null; enabled: boolean; intervalMs?: number }): { status: 'off' | 'ok' | 'error'; lastError?: string; reprint(batchId: number): Promise<void> }` — corre el ciclo al montar, cada 30 s, con `KITCHEN_PRINT_JOB`/`ORDER_SENT_TO_KITCHEN`/`ORDER_UPDATE`/`CONNECTED` y con `App` `resume`; nunca dos ciclos a la vez. `enabled` = config con rol COCINA.
- [ ] **Step 1: Tests que fallan**: sin rol COCINA no llama a `pending`; con evento corre el ciclo; `corre el ciclo al reconectar (CONNECTED) y en resume`; dos eventos seguidos → un solo ciclo a la vez; error → `status: 'error'` y mensaje; Reimprimir usa `reprintBatch` con el id del lote; tarjeta con `printedAt: null` muestra "Sin imprimir".
- [ ] **Step 2:** `cd mobile && npx vitest run src/features/kitchen` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Mismo comando → PASS; `cd mobile && npx vitest run` completo → PASS; `npx tsc --noEmit` → sin errores.
- [ ] **Step 5:** Commit `feat(app): comandas y avisos automáticos en cocina`.

---

## Fase 4 — Nativo Android

### Task 10: Plugin Java BluetoothPrinter

**Files:**
- Create: `mobile/android/app/src/main/java/com/miapitza/ops/BluetoothPrinterPlugin.java`
- Modify: `mobile/android/app/src/main/java/com/miapitza/ops/MainActivity.java:10` (`registerPlugin(BluetoothPrinterPlugin.class)`), `mobile/android/app/src/main/AndroidManifest.xml:40-44`

**Interfaces:**
- Consumes: el contrato `BluetoothPrinterPlugin` de la Tarea 7.
- Produces: `@CapacitorPlugin(name = "BluetoothPrinter", permissions = { @Permission(alias = "bluetooth", strings = { Manifest.permission.BLUETOOTH_CONNECT }) })`; `listBonded`, `checkPermission`, `requestPermission`, `send` (RFCOMM `createRfcommSocketToServiceRecord(UUID 00001101-0000-1000-8000-00805F9B34FB)`, `cancelDiscovery()`, `connect`, escribir en trozos de 512, `flush`, esperar 300 ms, cerrar en `finally`; todo en un hilo propio con timeout de 10 s). Errores con `call.reject(msg, code)`: `PERMISSION`, `UNAVAILABLE`, `IO`. En Android < 12 `checkPermission` devuelve `granted: true`.
- Manifest: `BLUETOOTH` y `BLUETOOTH_ADMIN` con `android:maxSdkVersion="30"`; `BLUETOOTH_CONNECT`.

- [ ] **Step 1:** Implementar plugin y manifiesto.
- [ ] **Step 2:** `cd mobile && npm run build && npx cap sync android && cd android && ./gradlew :app:compileDebugJavaWithJavac` → BUILD SUCCESSFUL.
- [ ] **Step 3:** Commit `feat(app): plugin nativo BluetoothPrinter`.

### Task 11: APK y prueba real (Android Studio, al final)

- [ ] **Step 1:** Compilar en Android Studio e instalar en las 3 tablets.
- [ ] **Step 2 (manual con el usuario):** salón 1 y 2: emparejar, guardar, prueba, cuenta, factura, cierre; impresora apagada → aviso y reintento. Cocina: emparejar con rol COCINA; enviar pedido desde salón → comanda sola; anular parcial → aviso; cambio de mesa completo → aviso; cancelar → aviso; apagar Wi-Fi de la tablet de cocina 2 min mientras se envían 2 pedidos → al volver salen ambos una vez; reimprimir.
- [ ] **Step 3:** Anotar resultados en el checkpoint y commit.

---

## Fase 5 — Web (respaldo)

### Task 12: Transporte Web Serial y pantalla Impresora web

**Files:**
- Create: `client/src/printing/webSerialTransport.ts`, `client/src/printing/webPrinterConfig.ts`, `client/src/printing/usePrintService.ts`, `client/src/pages/PrinterSettings.tsx`
- Modify: rutas y menú del cliente (entrada "Impresora", visible solo en Chrome/Edge con `'serial' in navigator`), `client/src/utils/authz.ts:106` (`printers.manage`)
- Test: `client/src/printing/webSerialTransport.test.ts`

**Interfaces:**
- Produces: `createWebSerialTransport(): PrinterTransport & { pair(): Promise<void>; isPaired(): Promise<boolean> }` — `getPorts()[0]`; `open({ baudRate: 9600 })`; si `InvalidStateError` por puerto abierto, cerrar y reabrir; trozos de 512; `releaseLock()` + `close()` en `finally`; todo dentro de `navigator.locks.request('printer', …)`; sin puerto → `PrinterError('not-configured')` con mensaje "Vuelve a emparejar la impresora". Config `localStorage` `printer.config.v1` `{ role, codePage, codePageIndex, branchId }`.
- [ ] **Step 1: Tests que fallan** (Web Serial simulado): escribe en trozos y cierra; `close` tras error de escritura; puerto ya abierto se recupera; sin puerto → `not-configured`; sin `navigator.serial` → `isSupported()` false.
- [ ] **Step 2:** `cd client && npx vitest run src/printing/webSerialTransport.test.ts` → FAIL; implementar; → PASS.
- [ ] **Step 3:** Verificar `PrinterSettings` en el navegador (dev server, `read_page` + captura): entrada visible solo en Chrome/Edge, controles de cambio solo con `printers.manage`, mensajes de error en español.
- [ ] **Step 4:** Commit `feat(web): transporte Web Serial y pantalla Impresora`.

### Task 13a: Salón web

**Files:**
- Modify: `client/src/pages/Tables.tsx:575-576` (cuenta/factura), `client/src/components/PaymentModal.tsx:144` (factura al cobrar): con impresora SALÓN, `invoiceTicket`; si falla, aviso "Reintentar / Usar método anterior" → la ventana HTML actual (`renderInvoiceHtml`/`renderPreInvoiceHtml` + `document.write`). `Orders.tsx` e `InvoiceHistory.tsx` solo descargan PDF: sin cambios.
- Create: `client/src/printing/escpos/cashReport.ts` — `type CashShiftReportInput = Parameters<typeof buildCashShiftReportHtml>[0]` (exportado desde `cashShiftReport.ts:48`); `cashReportTicket(data: CashShiftReportInput, cfg): Uint8Array` con los mismos datos que el HTML
- Modify: `client/src/pages/CashShift.tsx:393` (`handlePrintReport`)
- Test: `client/src/printing/escpos/cashReport.test.ts`, contrato en `client/src/components/hardware-failure.contract.test.ts`

- [ ] **Step 1: Tests que fallan**: `cashReportTicket` contiene los totales y conteos del HTML; sin impresora, `Tables.tsx` y `PaymentModal.tsx` siguen abriendo la ventana HTML.
- [ ] **Step 2:** `cd client && npx vitest run src/printing src/components/hardware-failure.contract.test.ts` → FAIL; implementar; → PASS.
- [ ] **Step 3:** Verificación en navegador (Chrome): cuenta, factura y cierre con impresora y con el método anterior.
- [ ] **Step 4:** Commit `feat(web): impresión Bluetooth en salón`.

### Task 13b: Cocina web

**Files:**
- Create: `client/src/printing/useWebKitchenPrinter.ts` (usa `runKitchenPrintCycle`; ciclo 30 s, eventos WS incl. `KITCHEN_PRINT_JOB`, `visibilitychange`; `navigator.wakeLock.request('screen')` mientras la vista está abierta)
- Modify: `client/src/pages/Kitchen.tsx` (indicador, "Sin imprimir", "Reimprimir"), `client/src/services/api.ts` (métodos de `KitchenPrintApi`)
- Test: `client/src/printing/useWebKitchenPrinter.test.ts`

- [ ] **Step 1: Tests que fallan**: el hook corre el ciclo al montar, con temporizador de 30 s, con `KITCHEN_PRINT_JOB` y en `visibilitychange`; nunca dos ciclos a la vez; sin rol COCINA no hace nada; pide Wake Lock al montar y lo suelta al desmontar.
- [ ] **Step 2:** `cd client && npx vitest run src/printing` → FAIL; implementar; → PASS; `npx vitest run` completo y `npx tsc --noEmit` → PASS.
- [ ] **Step 3:** Verificación en navegador (Chrome, `localhost`): vista Cocina con indicador, "Sin imprimir", "Reimprimir" y comanda automática.
- [ ] **Step 4:** Commit `feat(web): comandas y avisos automáticos en cocina web`.
