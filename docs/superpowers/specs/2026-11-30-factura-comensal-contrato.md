# Contrato: factura editable, método de pago, "consumo de restaurante", factura por comensal

Decisiones del usuario (2026-11-30):
1. La factura puede llevar nombre y RUC de una empresa (capturado antes de cobrar y editable después de emitida).
2. La factura muestra método(s) de pago y monto: "Efectivo C$ 500.00", "Tarjeta C$ 300.00".
3. Opción "Consumo de restaurante": la factura impresa/PDF muestra UNA sola línea "Consumo de restaurante" por el subtotal bruto, sin detalle. Totales, descuento, IVA y propina no cambian.
4. Dividir cuenta por comensal => 1 factura fiscal por comensal, cada una con número propio de la misma secuencia (FAC-{branch}-NNNNNN), nombre/RUC propio y opción de consumo propia. Cada factura es independiente "como si fueran mesas distintas": se anula sola, sin afectar a las demás. Nota de crédito sobre una factura de comensal: bloqueada en esta versión (mensaje claro: "anule la factura del comensal").

## Snapshot (InvoiceData server / PrintableInvoiceSnapshot client) — campos nuevos, todos OPCIONALES
- `displayMode?: 'DETAILED' | 'SUMMARY'` (ausente = DETAILED).
- `summaryLabel?: string` (default "Consumo de restaurante").
- `payments?: Array<{ methodName: string; methodType: string; amount: number; payerName?: string }>` — sólo pagos ACTIVE; para efectivo el monto aplicado (no el recibido).
- `splitInvoiceId?: number`, `payerName?: string`, `splitIndex?: number`, `splitCount?: number` (sólo facturas de comensal).
`items` SIEMPRE conserva las líneas reales (credit notes y validación dependen de ellas). En SUMMARY los renderers (HTML cliente y PDF servidor) colapsan a 1 línea = `grossSubtotal`. `deserializeInvoiceSnapshot` debe aceptar los nuevos campos opcionales (snapshots viejos siguen válidos).
Para facturas de comensal con estrategia "evenly"/"by-amount" (sin ítems asignables), `items` = una línea sintética `{ name: 'Consumo de restaurante', quantity: 1, price: X, subtotal: X }` sin orderItemId, y displayMode = SUMMARY forzado.

## Modelo de datos (server)
- Nueva tabla `SplitInvoice`: id, companyId, branchId, orderId (FK Restrict), payerName, invoiceNumber (@unique, misma InvoiceSequence), invoicedAt, snapshot Json, fiscalStatus ('ISSUED'|'CANCELLED'), cancelledAt?, cancelledById?, cancellationReason?, createdAt. Índices orderId, companyId+invoicedAt.
- Nueva tabla `OrderSplitPlan` (1 por orden, reemplazable mientras la orden no esté PAID): orderId @unique, strategy ('evenly'|'by-items'|'by-amount'), payers Json:
  `[{ payerName, amount, customerName?, customerTaxId?, customerTaxIdType?, displayMode?, units?: [{ orderItemId, quantity }] }]`.
- Migración SQL aditiva nueva en `server/prisma/migrations/20261130000000_split_invoices/` (NO `migrate reset`, NO `migrate dev` con reset; la BD local es la de costeo; aplicar con `prisma migrate deploy` o `db execute`).

## API (server) — rutas
- Pago normal (single/mixed): el body de registro de pago acepta opcional `invoiceOptions: { customerName?, customerTaxId?, customerTaxIdType?, displayMode? }`. Si viene, se guarda en la orden (customerName/customerTaxId/...) y `displayMode` se usa al emitir. Validar RUC con `validateConfiguredFiscalTaxId`.
- `PUT /api/orders/:orderId/split-plan` body `{ strategy, payers[] }` (forma arriba). Valida: suma de amounts = TOTAL de la orden al centavo (sólo se crea sin pagos; ver «Reglas de consolidación»); para by-items cada unidad asignada exactamente una vez; nombres únicos normalizados. Se llama ANTES de cobrar los legs.
- Cuando la orden pasa a PAID y existe OrderSplitPlan: en la MISMA transacción se emiten N SplitInvoice (una por payer, en orden), NO se emite la factura de la orden (Order.invoiceNumber queda null; marcar `invoiceFiscalStatus` = 'SPLIT' o equivalente que bloquee cancel/credit-note a nivel orden). Asignación al centavo de descuento, IVA y propina proporcional a la base de cada comensal (método del mayor residuo) y la suma de los N totales = order.total exactamente. Cada snapshot incluye los `payments` cuyo payerName coincide con el comensal.
- Respuesta del pago que completa la orden: además de `fiscalInvoice` (null en split) añade `fiscalInvoices: InvoiceData[]` (las N de comensal). Mantener compatibilidad con mobile (`mobile/src/features/waiter/payment`).
- `PATCH /api/invoices/:orderId/details` y `PATCH /api/invoices/split/:splitInvoiceId/details` body `{ customerName?, customerTaxId?, customerTaxIdType?, displayMode? }`: enmienda SOLO esos campos del snapshot (nunca montos/número), AuditLog `INVOICE_DETAILS_AMENDED` con antes/después; bloqueado si anulada o con nota de crédito. Devuelve el snapshot actualizado.
- `GET /api/invoices/split/:splitInvoiceId` (data), `GET .../pdf`, `POST /api/invoices/split/:splitInvoiceId/cancel` body `{ reason }` — anula sólo esa factura (AuditLog; mismo permiso que anular factura). Reversión de pagos/inventario: replicar lo que hace `invoice-cancellation.service` pero limitado a los pagos de ese payerName; si eso no es seguro, anular sólo el documento fiscal y documentarlo.
- `GET /api/orders/:orderId/split-invoices` lista las de la orden.
- `listInvoices` incluye filas de SplitInvoice con `kind: 'SPLIT'`, `splitInvoiceId`, `payerName`; las de orden `kind: 'ORDER'`.

## Cliente
- `invoicePrint.ts`: renderiza displayMode, bloque "Método de pago" (una línea por pago: método + monto; si hay payerName en split no hace falta repetirlo), y `renderInvoicesHtml(snapshots[])` que imprime N facturas en UNA ventana con `page-break-after`. Encabezado de comensal "Comensal 2 de 3" si splitCount.
- PaymentModal: panel "Datos de factura" (nombre/razón social, RUC, toggle "Consumo de restaurante") en single/mixed y por comensal en split; llama split-plan antes de cobrar legs; imprime todas las facturas en la ventana pre-abierta (no N popups).
- InvoiceHistory/Orders: acción "Editar datos" (nombre, RUC, consumo) para ORDER y SPLIT, reimprimir, anular SPLIT individual, filas SPLIT en el historial.

## Reglas de consolidación (revisión final 2026-11-30)
- El plan (`PUT split-plan`) reparte el TOTAL de la orden y sólo se crea sin pagos ACTIVOS. Con pagos, sólo se acepta el mismo plan (estrategia, nombres, montos y unidades iguales; nombre/RUC/consumo sí pueden cambiar). Una orden con abonos previos ajenos a un plan se puede cobrar dividida, pero emite UNA factura de orden.
- El plan aplica al emitir sólo si cada comensal pagó exactamente su monto con su nombre (`splitPlanMatchesPayments`); si no (otro canal, uno paga por otro, pago sin comensal) el plan se descarta y se emite la factura de la orden.
- Reabrir el cobro: el cliente lee `GET split-plan` + pagos y retoma el plan; los comensales ya cobrados no se repiten.
- Anular factura de comensal: es sólo documental y exige revertir antes los pagos de ese comensal (igual que la factura de orden). Para reemitirla hay que volver a cobrarle su monto exacto con su nombre; una orden ya facturada por comensal no admite otros cobros. La orden no puede cancelarse mientras tenga facturas de comensal vigentes.
- Vista previa por productos y facturas usan la misma función (`allocateItemsAcrossPayers`): IVA y propina siguen el subtotal neto.
