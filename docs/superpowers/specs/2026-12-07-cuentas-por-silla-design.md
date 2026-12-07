# Cuentas por silla — diseño

Fecha: 2026-12-07 · Sucursal piloto: Italian Food Hall (SUC4)

## Para qué
En Italian Food Hall muchos clientes comparten mesa o sillón pero pagan cada uno lo suyo. Por ejemplo, en el sillón S1 se sientan tres desconocidos y en la barra cada banco es una persona. Hoy el cajero tiene que recordar quién pidió qué y repartir a mano cada producto en "¿Quién paga cada plato?". Se busca que el mesero anote la silla al pedir y que al cobrar la cuenta ya salga separada por silla. También debe poder cobrarse toda la mesa junta.

## Decisiones del usuario
- **A: la silla se guarda en el pedido**, en cada producto. No se crean órdenes separadas por silla.
- **Al cobrar hay dos opciones:** cada silla paga lo suyo, o se cobra toda la mesa junta.
- **Al tomar el pedido se elige primero la mesa.** Lo que se agrega va a la mesa (compartido), con la opción de cambiar a una silla.

## Qué se construye

### 1. Ajuste por sucursal
- Nuevo ajuste "Cuentas por silla", de tipo sí/no y por sucursal (`branchable`), en el grupo de ventas.
- Viene apagado por defecto y se enciende solo en Italian Food Hall.
- Con el ajuste apagado nada cambia en ninguna pantalla.

### 2. Dato
- `OrderItem.seat` es un entero opcional: `null` significa "mesa" (compartido) y 1..N es el número de silla.
- La cantidad de sillas de una mesa es su capacidad: S3 tiene 4, M1 tiene 4, B1 tiene 1. Se muestran como "Silla 1…N".
- Una mesa de capacidad 1 (barra, Caja) no muestra selector: todo es de la mesa.
- En mesas unidas, las sillas son la suma de las capacidades de las mesas del grupo.
- No se usa `Order.guests` (personas): una silla puede quedar vacía, y la capacidad está fija en el plano.
- Validación: `seat` es `null` o un entero de 1 a 50. Se valida al crear la orden (`items[]`) y al agregar productos.

### 3. Tomar el pedido (POS, orden de mesa)
- Arriba del carrito aparece un selector compacto: **Mesa · Silla 1 · Silla 2 · …**, con "Mesa" seleccionada al abrir.
- Todo lo que se agrega va al destino seleccionado. El mesero toca "Silla 2", agrega los platos de esa persona y vuelve a "Mesa" o pasa a otra silla.
- En el carrito los productos se agrupan por destino: primero Mesa, luego Silla 1, Silla 2…
- Dos productos iguales solo se juntan en una línea si son del mismo destino. El servidor nunca junta líneas; solo el carrito.
- Cada línea del carrito tiene "Cambiar silla" para moverla antes de enviar.

### 4. Después de enviar a cocina
- En el detalle de la mesa (panel lateral y POS con orden abierta), cada línea ya enviada muestra su silla y permite **cambiarla mientras la orden no tenga pagos**.
- Esto necesita un endpoint nuevo para cambiar la silla de líneas ya enviadas. El `PATCH` de línea actual solo acepta líneas sin enviar.
- Si ya hay un plan de división guardado y todavía no hay pagos, cambiar una silla borra ese plan, para que no quede viejo.
- Cambiar la silla no toca cocina ni inventario. Solo cambia a quién se le cobra.
- "Silla N" se muestra junto a la línea en el KDS (`Kitchen.tsx`) y en la comanda impresa (`ticket-printing.service.ts`), para que el mesero entregue el plato a la persona correcta. Si la línea es de la mesa no se muestra nada.

### 5. Cobrar
El modal de cobro, con el ajuste encendido y al menos una línea con silla, ofrece:
- **"Cobrar toda la mesa"**: el cobro de siempre.
- **"Cada silla paga lo suyo"**: solo aparece si al menos dos sillas tienen productos. La división actual exige 2 comensales o más. Con una sola silla se cobra toda la mesa o se usa la división normal. Abre la división por productos que ya existe ("¿Quién paga cada plato?") **ya llenada**:
  - un comensal por cada silla que tenga productos, llamado "Silla N";
  - las unidades de cada línea asignadas a su silla;
  - las líneas de la mesa (compartidas) quedan sin asignar, resaltadas, y el cajero toca quién las paga; mientras falten, la pantalla muestra "Asigna los productos de la mesa";
  - de ahí en adelante el flujo es el actual: una factura por comensal, nombre fiscal y RUC opcional por persona, y cobro por partes;
  - la precarga se salta las líneas anuladas (cantidad 0) y no pisa un plan ya guardado.

No se crea un flujo de cobro nuevo. Se reutilizan `OrderSplitPlan` y `SplitInvoice` con la estrategia `by-items`.

### 6. Traslados y unión de mesas
- Al trasladar o unir mesas las líneas conservan su número de silla y su mesa de origen (`originTableId`, que ya existe).
- Una silla se identifica por **mesa de origen + número**. La Silla 2 de M1 y la Silla 2 de M2 son personas distintas: se muestran como "M1 · Silla 2" y "M2 · Silla 2" y pagan por separado. Se pueden cambiar a una silla de la mesa actual.
- Las dos copias de filas, la anulación parcial (`order.service.ts`) y el traslado parcial (`table-account.service.ts`), deben copiar `seat`. La consolidación mueve filas completas y la conserva sola.

## Enfoques considerados
- **Silla en cada producto del pedido** (elegido). Hay una sola orden por mesa, así que cocina, traslados e inventario no cambian. El cobro reutiliza la división por productos.
- **Una orden por silla.** Separa todo desde el inicio, pero choca con "una orden abierta por mesa": ocupación, traslados, unión de mesas y comandas. También complica cobrar toda la mesa junta. Se descarta.
- **Solo dividir al cobrar** (lo de hoy). No necesita cambios, pero el cajero adivina quién pidió qué. Es justo lo que se quiere evitar.

## No es parte de esto
- La app Android del mesero. Primero se hace la web; la app puede venir después con el mismo dato. Mientras tanto, lo que se pida desde la app en Italian Food Hall queda como "Mesa", y se puede pasar a una silla desde la web.
- Sillas con nombre propio ("Juan").
- Repartir por defecto un producto compartido en partes no enteras (media pizza por persona). La división actual reparte unidades enteras.
- Cambiar los reportes. Las ventas siguen contándose por orden y por mesa.

## Productos de la mesa al cobrar por silla (decidido 2026-12-07)
Opción **(a)**: los productos compartidos quedan sin asignar y resaltados, y el cajero toca quién paga cada uno. El plan no se puede guardar hasta asignarlos todos, y la pantalla lo indica. Se descartó repartirlos en partes iguales, porque necesita montos fraccionarios y trae casos de redondeo en la factura.

## Decisiones mías, para revisar
- Las sillas salen de la capacidad de la mesa; no se configuran aparte.
- El selector "Mesa / Silla N" se reinicia a "Mesa" cada vez que se abre una mesa.
- Las mesas de capacidad 1 no muestran selector.
- Se puede cambiar la silla de una línea ya enviada hasta el primer pago.
- En mesas unidas, las sillas son la suma de las capacidades.
- Las sillas que chocan al unir mesas no se renumeran: se muestran con la mesa de origen.
- "Silla N" sale en el KDS y en la comanda impresa.
- Con menos de dos sillas con productos no se ofrece "Cada silla paga lo suyo".

## Verificación
- Pruebas de servidor:
  - `seat` se guarda y se valida: entero de 1 a 50 o `null`;
  - el plan por sillas genera los comensales y unidades correctos;
  - en traslados y uniones la silla se conserva.
- Pruebas de cliente:
  - el carrito junta líneas por producto y silla;
  - la propuesta de división por sillas se arma bien.
- Navegador, local y luego producción, en Italian Food Hall:
  - pedido en el sillón S3 con productos de mesa y de las sillas 1, 2 y 4;
  - cambiar la silla de una línea ya enviada;
  - cobrar "cada silla paga lo suyo" (3 facturas) y, en otra prueba, "toda la mesa".
- En otra sucursal, con el ajuste apagado, todo se ve igual que hoy.
- Revisión refutadora con agentes en cada tarea.
