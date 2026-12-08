# Impresión Bluetooth directa (ESC/POS) — diseño

Fecha: 2026-12-08 · Estado: revisado (constructor + 2 refutadores + Fable), pendiente de aprobación

## 1. Intención

El restaurante cambió a impresoras térmicas genéricas **PR-350BT** (80 mm, ESC/POS, USB + serial + LAN + Bluetooth, corte automático). Se quiere imprimir **directo por Bluetooth**, sin diálogo de impresión ni hoja "Compartir", desde las tablets.

Distribución real (decidida por el usuario):

| Equipo | Impresora | Imprime |
|---|---|---|
| Tablet salón 1 | propia, Bluetooth | cuenta (pre-factura), factura, cierre y arqueo |
| Tablet salón 2 | propia, Bluetooth | lo mismo |
| Tablet cocina (KDS) | la de cocina, Bluetooth | comandas, **automáticas** al llegar cada pedido |
| Laptop | — | no imprime directo: sigue con el diálogo actual |

No hay caja registradora ni puesto fijo de caja. Las tablets usan **la app Android** (Capacitor) en el día a día; la web en Chrome también debe poder imprimir (respaldo y uso ocasional en tablet). **Todos** los productos van a la comanda de cocina (bebidas incluidas; no hay estaciones). En cocina también se imprimen **avisos de cambio** sobre lo ya enviado.

## 2. Objetivos, no objetivos, anti-objetivos

**Objetivos**
- Emparejar una impresora por tablet una sola vez y que quede recordada.
- Imprimir cuenta, factura, cierre y arqueo con un toque desde la tablet de salón (web y app).
- Comandas automáticas en la tablet de cocina, **una por lote de cocina**, aunque la tablet recargue, se reinicie o haya dos pantallas de cocina abiertas.
- Que no se pierda ninguna comanda si la tablet de cocina estuvo apagada: lo pendiente sale al volver.
- Avisos de cambio impresos en cocina: anulación de productos ya enviados, pedido cancelado y cambio de mesa (§5.5).
- Botón "Reimprimir" manual en cada comanda del KDS.
- Corte de papel al final de cada documento; acentos y ñ correctos.

**Entrega "al menos una vez"**: se acepta un duplicado raro (impresión hecha y confirmación perdida sin posibilidad de reintento); no se acepta una comanda perdida.

**No objetivos**
- Cajón de dinero (no hay caja).
- Impresión por LAN/USB, servidor de impresión o agente local.
- Laptop con impresión directa.
- Logo/imagen o QR en el ticket.

**Anti-objetivos (fallaría aunque "funcione")**
- Comandas perdidas, o impresas de pedidos cancelados u otras sucursales.
- Que un fallo de impresión bloquee un cobro, el envío a cocina o el cierre.
- Que la tablet de un mesero se conecte a la impresora de cocina.
- Que la impresión automática de cocina quede esperando un diálogo de permisos.

## 3. Restricciones verificadas

- La PR-350BT usa Bluetooth **clásico (SPP/RFCOMM)**; acepta una conexión a la vez.
- **Web**: Web Serial sobre RFCOMM existe en Chrome escritorio ≥117 y Chrome Android (2025). Requiere HTTPS (producción ya es HTTPS en Railway) y un gesto del usuario la primera vez (`navigator.serial.requestPort`). **No verificado en esta tablet ni con esta impresora**: que `getPorts()` conserve el permiso tras recargar y reiniciar Chrome, y el comportamiento al apagar/encender la impresora → Fase 0 lo comprueba antes de todo. En Android no hay eventos fiables de conexión: cada trabajo abre → escribe → cierra.
- **App**: el WebView de Capacitor **no** tiene Web Serial → plugin nativo propio (Kotlin) RFCOMM, UUID SPP `00001101-0000-1000-8000-00805F9B34FB`. `minSdk` 28 (`mobile/android/variables.gradle:2`) y el manifiesto no declara Bluetooth: hace falta `BLUETOOTH` + `BLUETOOTH_ADMIN` con `maxSdkVersion="30"` (Android 9–11) y `BLUETOOTH_CONNECT` en tiempo de ejecución (12+). Compilar y probar en Android Studio va **al final** (regla del proyecto).
- **Código compartido**: `mobile` ya importa código de `client` con el alias `@web` → `../client/src` (`mobile/vite.config.ts:9`, `mobile/tsconfig.json:20`). El build web (Railway, `client/Dockerfile` con `COPY . ./`) solo ve `client/`.
- **Tiempo real**: el servidor usa `ws`; cocina recibe `ORDER_SENT_TO_KITCHEN` y refresca `GET /orders/kitchen/queue` (una fila por `KitchenBatch`). La web de cocina (`Kitchen.tsx`) **no** consulta periódicamente; la app sí (60 s, `useKitchenQueue.ts:21`).
- `KitchenBatch` (`server/prisma/schema.prisma:4284`) no tiene campo de impresión. `getKitchenQueue` filtra `order.status notIn [CANCELLED, DELIVERED]` (`order.service.ts:3538`); cancelar un pedido no toca sus lotes (`cancelWithTransaction`, `order.service.ts:2881`).
- Lo ya enviado a cocina no se edita ni se borra (`order.service.ts:1211`, `:1398`): solo cambia por **anulación** (`voidItem`, cantidad parcial posible, `order.service.ts:1571+`), **cancelación del pedido** (`cancelWithTransaction`) o **traslado de consumo entre mesas** (`TableAccountService.transfer`, `table-account.service.ts:970`).
- Usuarios de alcance empresa (ADMIN) no tienen sucursal resuelta (`branch-scope.ts:40`): la cola sin filtro de sucursal mezcla sucursales.
- Datos de factura/cuenta: el servidor ya entrega `PrintableInvoiceSnapshot` (`invoicesAPI.getData(orderId)`, `issuePreInvoice`; uso en `Tables.tsx:572`).
- Texto de tickets: `mobile/src/features/print/closeTicket.ts` ya tiene `ticketText()` (transliteración segura a CP850) y `TICKET_WIDTH = 48`.

## 4. Enfoques considerados

1. **Elegido — Bluetooth directo, cada impresora con su tablet dueña.** Web Serial en la web; plugin nativo en la app; generador ESC/POS común; cocina imprime sola con reclamo en servidor. Sin hardware ni procesos extra; cada tablet solo habla con su impresora.
2. **Red (LAN) + agente local en un equipo fijo.** Más estable, pero requiere cableado y un equipo siempre encendido; no hay caja. Descartado por el usuario.
3. **Web Bluetooth (BLE).** Descartado: la impresora usa Bluetooth clásico.
4. **App externa (RawBT).** Descartado: depende de un tercero y no permite comandas automáticas.

## 5. Diseño

### 5.1 Generador ESC/POS (`client/src/printing/escpos/`)
TypeScript puro, sin dependencias. La app lo importa con el alias existente `@web/printing/escpos`.

- **Capa de texto única**: se mueven aquí `ticketText()` y `TICKET_WIDTH = 48` desde `closeTicket.ts` (que pasa a importarlos). Todo texto pasa por ahí antes de codificarse.
- `EscPosBuilder`: `init()`, `codePage(page)`, `align(l|c|r)`, `bold(on)`, `size(normal|doble)`, `text(s)`, `line(izq, der)`, `rule('-'|'=')`, `feed(n)`, `cut()`, `bytes(): Uint8Array`.
- **Páginas de códigos**: `ESC t n` usa un **índice de tabla del fabricante**, no el número de página. Mapa configurable página → índice + codificador por página. Valores por defecto típicos de clones: CP850 → 2, WPC1252 → 16, CP858 → 19. Por defecto CP850 (coincide con `ticketText`). La impresión de prueba muestra la página activa y una línea con á é í ó ú ñ ¿ ¡ €; si sale mal, se cambia en la configuración.
- **Plantillas** (datos → `Uint8Array`), 48 columnas:
  - `aviso(tipo, datos)` (ver §5.5).
  - `comanda(ticketLote, { reimpresion })`: pedido, mesa o "PARA LLEVAR", mesero, hora, nº de lote si `sequence > 1`, ítems en tamaño doble, modificadores, notas, asiento/mesa origen; "REIMPRESIÓN" si es manual. **Omite líneas anuladas** (cantidad 0 / `isVoidedOrderLine`).
  - `cuenta(snapshot)` y `factura(snapshot)` desde `PrintableInvoiceSnapshot`: mismo contenido que el HTML de 80 mm actual (`client/src/utils/invoicePrint.ts`).
  - `cierre(report)` / `arqueo(report)`: mismo contenido que `client/src/pages/cashShiftReport.ts` (web) y `closeTicket.ts` (app; se reutiliza su texto envuelto con init/página/corte).
  - `prueba(config)`.

### 5.2 Servicio de impresión y transportes
- `PrinterTransport { isSupported(): boolean; send(bytes: Uint8Array): Promise<void> }`. El emparejamiento **no** va en la interfaz: es propio de cada pantalla de configuración.
- `printService.print(kind, data)` (uno por plataforma, misma forma): carga la configuración, renderiza con la plantilla, mantiene **una cola de un trabajo a la vez**, aplica tiempo máximo (15 s) y un reintento, y devuelve `'printed' | 'fallback'` o un error con mensaje claro. Los puntos de impresión (§5.4) solo llaman a `printService`; nunca tocan bytes ni transportes.
- **Web** (`client/src/printing/webSerialTransport.ts`): toma el puerto con permiso (`getPorts()`), `open({ baudRate: 9600 })`, escribe en trozos de 512 bytes, `releaseLock()` del escritor y `close()` **en `finally`**; si el puerto ya estaba abierto, se cierra y reabre. Exclusión entre pestañas con `navigator.locks.request('printer')`.
- **App** (`mobile/android/app/src/main/java/com/miapitza/ops/BluetoothPrinterPlugin.java`, en Java como `KioskPlugin.java`, porque el proyecto no tiene Kotlin configurado; + `mobile/src/features/print/bluetoothTransport.ts`): `listBonded()`, `hasPermission()`, `requestPermission()`, `send({ address, base64 })` (conecta RFCOMM en hilo propio, escribe, `flush`, espera breve, cierra). Reemplaza el stub `printOut.print` sin tocar a sus llamadores; `PrinterUnavailable` sigue cayendo a "Compartir".

### 5.3 Configuración por tablet ("Impresora")
- Elegir impresora (web: selector del navegador; app: lista de emparejadas en Ajustes de Android). En la app, **el permiso Bluetooth se pide solo aquí**.
- Rol: **Salón** o **Cocina**. Página de códigos e índice. Botón "Imprimir prueba".
- Guardado local: web `localStorage` `printer.config.v1` `{ role, codePage, codePageIndex, branchId }`; app en el almacenamiento seguro existente (`mobile/src/core/session.ts`) `{ address, name, role, codePage, codePageIndex }`.
- En la app, rol por defecto según tipo de equipo: `KITCHEN_TABLET` → Cocina, `SERVICE_TABLET` → Salón.
- **Quién puede cambiarla**: solo ADMIN/SUPERADMIN o quien tenga un permiso nuevo `printers.manage` (*decisión mía*: evita que un mesero pase una tablet a Cocina). Los demás ven el estado y pueden imprimir prueba.
- Sin impresora configurada, todo sigue como hoy.

### 5.4 Salón: puntos de impresión
Con impresora de rol Salón, estos botones usan `printService`; si falla: aviso con **Reintentar** y **Usar método anterior** (HTML / compartir / PDF):
- Web: cuenta y factura (`Tables.tsx:597`, `PaymentModal.tsx:190`, `Orders.tsx`, `InvoiceHistory.tsx`, `InvoiceDetailsModal.tsx`; hoy vía `renderInvoiceHtml`/`writeAndPrint`); cierre/arqueo (`CashShift.tsx:393` `handlePrintReport`).
- App: cierre (`CloseReportScreen.tsx:89`); factura al terminar el cobro (`PaymentDone.tsx:62`) y en mesas (`TablesScreen.tsx:394`), con "Compartir PDF" como acción secundaria; **cuenta (pre-factura)** desde mesas: punto de entrada nuevo. La app usa los mismos endpoints que la web (`invoicesAPI.getData`, `issuePreInvoice`) para obtener el snapshot.
- Laptop y equipos sin impresora: sin cambios.

### 5.5 Cocina: comandas automáticas
**Servidor — trabajos de impresión de cocina** (migración Prisma):
- Tabla nueva `KitchenPrintJob`: `id`, `companyId`, `branchId`, `orderId`, `kind` (`COMANDA` | `ANULACION` | `CANCELACION` | `CAMBIO_MESA`), `kitchenBatchId?` (para COMANDA), `payload Json` (para avisos: líneas y cantidades afectadas, mesa origen/destino, motivo, usuario), `status` (`PENDING` | `PRINTED` | `SKIPPED`), `printClaimToken?`, `printClaimedAt?`, `printedAt?`, `createdAt`. Índice por (`branchId`, `status`, `createdAt`).
- Campo extra `ticketSnapshot Json?`: el ticket de la COMANDA **se congela la primera vez** que se reclama o se reimprime; todo reclamo o reimpresión posterior usa esa misma foto. Regla única: **"la comanda salió" = el trabajo tiene `ticketSnapshot`**.
- **Se crean en la misma transacción que el cambio de negocio**, así no se pierden aunque falle el WebSocket:
  - `COMANDA`: en un **helper único** que crea `KitchenBatch` + su trabajo, usado por los dos caminos que hoy crean lotes: `sendToKitchen` (`order.service.ts:2253`) y la aceptación automática de PedidosYa (`pedidosya.service.ts:375-388`).
  - `ANULACION`: en `voidKitchenItem` si la COMANDA de la línea ya salió; si no, no hay aviso (la foto se tomará después y ya excluye lo anulado). Payload: nombre, modificadores, notas, asiento, cantidad anulada y cantidad restante, motivo, usuario.
  - `CANCELACION`: en `cancelWithTransaction` (incluye la cancelación fiscal, `invoice-cancellation.service.ts:212`): las COMANDA sin foto del pedido pasan a `SKIPPED`; el aviso se crea solo si alguna comanda ya salió **y** algún lote no está `RELEASED` (si todo se entregó, no se avisa a cocina).
  - `CAMBIO_MESA`: solo el traslado **completo** mueve líneas enviadas (`table-account.service.ts:1010-1024`; el parcial rechaza líneas con lote, `:1040`); aviso si alguna comanda del pedido ya salió, con mesa origen y destino.
- **Bloqueos (evitan carreras anulación/reclamo)**: el reclamo bloquea primero el `Order` (`SELECT … FOR UPDATE`, mismo orden que `voidKitchenItem`, `order.service.ts:1618`) y luego el trabajo, y toma la foto en esa transacción. `voidKitchenItem`, `cancelWithTransaction` y `transfer` leen los trabajos COMANDA con `FOR UPDATE` después de su bloqueo del `Order`.
- `Branch` (o tabla de ajustes por sucursal) + `kitchenAutoPrintSince DateTime?`: se fija al guardar una impresora de rol Cocina (y se puede restablecer). Solo trabajos con `createdAt >= kitchenAutoPrintSince` se imprimen solos → no hay "avalancha" al activar. Migración: no se crean trabajos para lotes existentes.
- `GET /orders/kitchen/queue` agrega a cada fila `printedAt` de su COMANDA (marca "Sin imprimir").
- `GET /orders/kitchen/print-jobs/pending?branchId=` (permiso `kds.view`, **`branchId` explícito obligatorio**, validado contra el alcance del usuario; sin él → 400): trabajos `PENDING` desde `kitchenAutoPrintSince`, en orden de `createdAt`.
- `POST /orders/kitchen/print-jobs/:id/claim`: `updateMany` atómico donde `status = PENDING`, `createdAt >= kitchenAutoPrintSince`, y (`printClaimedAt IS NULL` o vencido > 2 min); para COMANDA sin foto, pasa a `SKIPPED` si el pedido está CANCELLED/DELIVERED, el lote está `RELEASED` o no le quedan líneas con cantidad > 0. Genera `printClaimToken` opaco. Respuesta `{ claimed: true, token, ticket }` o `{ claimed: false }`. El `ticket` de COMANDA es la foto (o se toma ahora: ítems de **ese lote** con cantidad restante, sin anuladas; nuevo generador por lote, `generateKitchenTicket` actual junta todo el pedido); el de avisos sale del `payload` + datos del pedido.
- `POST /orders/kitchen/print-jobs/:id/printed { token }`: pasa a `PRINTED` si el token coincide y sigue `PENDING`, **aunque el reclamo haya vencido**.
- `GET /orders/kitchen/print-jobs/:id/ticket` y `GET /orders/kitchen/batches/:batchId/ticket`: solo lectura, para Reimprimir.

**Tablet de cocina** (app `useKitchenQueue.ts` y web `Kitchen.tsx`), solo con impresora de rol Cocina:
- Ciclo de impresión: al abrir, en cada evento de cocina (`ORDER_SENT_TO_KITCHEN`, `ORDER_UPDATE`) o refresco, **cada 30 s por temporizador propio** y al volver a primer plano. Pide `pending` y, por cada trabajo: reclamar → imprimir → guardar `{jobId, token}` en almacenamiento local → confirmar `printed` → borrar. **Antes de reclamar nada**, reintentar las confirmaciones guardadas.
- Plantilla `aviso(tipo, datos)`: encabezado grande e invertido ("*** ANULACIÓN ***", "*** PEDIDO CANCELADO ***", "*** CAMBIO DE MESA ***"), pedido, mesa(s), hora, quién lo hizo, líneas y cantidades afectadas, motivo.
- Si la impresión falla: no se confirma; el reclamo vence y se reintenta; la tarjeta muestra "Sin imprimir" y la cabecera un aviso. Si falta el permiso Bluetooth (app): falla al instante con "Sin permiso de Bluetooth", sin diálogo.
- La tablet de cocina debe quedar con pantalla siempre encendida: en la app, el modo kiosco/keep-awake existente (`mobile/src/core/kiosk.ts`); en la web, Wake Lock API mientras la vista de Cocina está abierta, y se indica en la guía de instalación.
- "Reimprimir" en cada tarjeta: usa `/ticket` (que toma la foto si aún no existe, con el mismo bloqueo), marca REIMPRESIÓN. Si la reimpresión de una COMANDA pendiente sale bien, la confirma como `PRINTED` para que el ciclo automático no la imprima otra vez.

### 5.6 Errores
Mensajes en español claro: "Impresora apagada o fuera de alcance", "Sin permiso de Bluetooth", "Navegador no compatible (usa Chrome)", "Vuelve a emparejar la impresora" (si el permiso del navegador se perdió). Ningún fallo de impresión bloquea cobro, envío a cocina ni cierre.

## 6. Fases (cada una entregable)

La app es el uso diario, así que va primero; la web queda como respaldo.

0. **Prueba real (spike, desechable)**: página mínima en Chrome Android con la PR-350BT (sin compilar nada): emparejar, imprimir prueba de páginas de códigos, comanda de ejemplo y corte; recargar, reiniciar Chrome, apagar/encender la impresora. Fija el índice de página de códigos real y confirma que la impresora responde por SPP. **Si falla, se para y se replantea.**
1. Generador + plantillas (comanda, avisos, cuenta, factura, cierre, arqueo, prueba) con pruebas.
2. Servidor: `KitchenPrintJob`, creación en envío/anulación/cancelación/traslado, reclamo, tickets, `kitchenAutoPrintSince`.
3. App: servicio de impresión, pantalla "Impresora", salón (cuenta, factura, cierre/arqueo) y cocina automática, con transporte simulado y pruebas unitarias.
4. Plugin Kotlin + permisos + APK en Android Studio y prueba real con las 3 impresoras.
5. Web: transporte Web Serial, pantalla "Impresora", salón y cocina web (respaldo).

## 7. Pruebas
- Generador: bytes exactos de init, página de códigos (índice), corte, alineado a 48 columnas, transliteración.
- Plantillas: instantáneas de texto (comanda sin anuladas, cuenta, factura, cierre).
- Servidor: dos reclamos simultáneos → uno gana; vencimiento; `printed` con token tras vencer; token ajeno rechazado; pedido cancelado → COMANDA `SKIPPED`; sin `branchId` → 400; `kitchenAutoPrintSince` respetado; aviso creado solo si la comanda ya salió (anulación parcial, cancelación, traslado completo), y en la misma transacción (si el cambio falla, no hay aviso); carrera anulación vs reclamo (dos transacciones concurrentes) → o la comanda excluye la línea o existe el aviso, nunca ninguno; reclamo tras fallo reimprime la misma foto; lote vacío o RELEASED → `SKIPPED`; PedidosYa crea COMANDA; cancelación con todo RELEASED no avisa.
- Cliente/app: transporte simulado; cada lote se imprime una vez; confirmación pendiente se reintenta tras recargar; sin impresora no cambia nada; puerto atascado se recupera.
- Prueba real: Fase 0 y Fase 5.

## 8. Queda a criterio del constructor
- Detalles del plugin Kotlin (hilos, tiempos) y del troceado.
- Formato fino de cada plantilla, manteniendo el contenido de hoy.
- Dónde vive `kitchenAutoPrintSince` (columna en `Branch` o tabla de ajustes), según lo que ya exista.
