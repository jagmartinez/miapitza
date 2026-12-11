# Caja central y cierre de turno detallado — diseño

## Por qué
En Italian Food Hall el mesero cobra en la mesa (efectivo o tarjeta) y entrega el efectivo a una sola persona, que tiene la caja abierta. Hoy el servidor exige que quien registra un cobro en efectivo tenga turno propio, y el cierre solo cuenta los cobros hechos por el cajero. Además, el ticket de cierre no trae un resumen de ventas ni el billetaje completo.

## Metas
- Un mesero sin turno propio puede cobrar en efectivo. Ese efectivo entra al turno abierto de la sucursal (la caja central).
- Cada cobro, en efectivo o no, cae en exactamente un cierre de turno. Nunca en dos, nunca en ninguno.
- El ticket de cierre trae:
  - ventas por mesero: efectivo, tarjeta, transferencia y total, es decir, lo que cada uno entrega;
  - ventas por categoría y por producto;
  - totales generales;
  - el billetaje completo.

**No-metas:** no hay migraciones de base de datos ni cajas por mesero.

**Anti-metas:**
- un cobro contado dos veces;
- un mesero que no puede cobrar en efectivo sin saber por qué;
- un ticket de billetaje en ceros que contradiga el CONTADO.

## Enfoques
1. **Caja central (elegido).** El efectivo del mesero sin turno va al turno abierto de la sucursal, y el cierre se atribuye por una regla determinista.
2. **Turno por mesero.** Una caja por mesero, sin cambiar el código. Se descartó porque son muchos turnos al día y no refleja cómo se maneja el efectivo.

## Regla de atribución (servidor)
Un cobro P de la sucursal B, a la hora t, registrado por U, pertenece:
1. al turno propio de U en B que cubre t, si existe;
2. si no, entre los turnos de B que cubren t, a los que empezaron el mismo día calendario que t (zona horaria de la empresa); luego al de inicio más antiguo (en empate, el id menor). Una caja olvidada abierta de ayer no captura los cobros de hoy mientras la caja de hoy está abierta; si es la única abierta, el cobro en efectivo se rechaza con el mensaje de "otro día".

"Cubre t" significa inicio ≤ t < fin, o inicio ≤ t si el turno sigue abierto.

- **Al cobrar en efectivo:** se aplica la misma regla. Primero el turno abierto propio; si no hay, el turno abierto de la sucursal que empezó primero.
  - Si no hay ninguno, se rechaza con "No hay caja abierta en esta sucursal: pide al cajero que abra turno."
  - Si el turno elegido es de otro día, se rechaza con "La caja abierta de {cajero} es de otro día: pídele que la cierre y abra una nueva."
- **Devoluciones en efectivo** de un cobro hecho por un mesero: siguen la misma resolución del turno a la hora de la devolución.
- **Cobros sin conexión que se reenvían después:** se resuelven a la hora en que se reenvían, igual que hoy.
- **El cierre** (`salesBreakdown` y el reporte) usa la misma función para decidir qué cobros cuentan. Esto incluye efectivo, tarjeta y transferencia, y los descuentos y propinas, con la regla actual del "último pago" adaptada.
- **Cierres ya cerrados:** la regla se aplica también al reimprimirlos. Hasta ahora, los cobros con tarjeta de los meseros no aparecían en ningún cierre; ahora aparecerán en el de la caja que los cubría. Producción solo lleva desde el 2026-12-09.
- **Estado del turno para la app** (`GET` active-shift status):
  - Sigue igual para el turno propio.
  - Agrega `centralShift` (id, cajero, sucursal, si es de otro día) cuando el usuario no tiene turno propio. Acepta `branchId` como parámetro opcional.
  - Los APK viejos siguen funcionando como hoy.

## App y web
- `PaymentScreen`: si no hay turno propio pero sí `centralShift` vigente en la sucursal de la orden, el efectivo queda habilitado.
- Si no hay caja, o la que hay es de otro día, se muestra el motivo a cualquier usuario, no solo a los cajeros.
- El POS web aplica la misma regla, si consulta el mismo estado.
- Los meseros dejan de tener rol CAJERO. Lo cambia el usuario en Usuarios, **después** de que la API y el APK nuevos estén en producción.

## Ticket de cierre
Las secciones nuevas van después de VENTAS:

1. **TOTALES:** órdenes cobradas, facturas emitidas, ticket promedio, y anulaciones (cantidad y monto).
2. **POR MESERO:** una fila por quien registró el cobro, con efectivo, tarjeta, transferencia y total.
   - Las filas suman TOTAL VENTAS.
   - El efectivo por mesero suma las ventas en efectivo.
3. **POR CATEGORÍA:** cantidad y monto.
4. **POR PRODUCTO:** cantidad y monto.
   - Montos de línea antes de descuento e IVA, con un rótulo que lo diga.
   - Se excluyen las cantidades anuladas.
   - Las órdenes cuentan en el cierre donde cae su último pago, igual que descuentos y propinas, así una cuenta dividida no se cuenta dos veces.
5. **Billetaje:** si hubo conteo por denominación, se imprimen todas las denominaciones (billetes y monedas en C$, billetes en US$), incluso en cero, con su subtotal.
   - Si el conteo se ingresó como total, se imprime solo el total, como hoy.
   - Se usa una sola lista de denominaciones, compartida con la pantalla de conteo.
- Todo cabe en 32, 42 y 48 columnas.
- "DEBE HABER" incluye el efectivo que los meseros todavía no han entregado. Por eso existe la sección POR MESERO.

## Pruebas clave
- **Dos turnos abiertos en la sucursal:** el cobro de un mesero sin turno va al que empezó primero, y aparece en un solo cierre.
- **Sin caja abierta, y caja de otro día:** el rechazo trae el mensaje claro.
- **Conciliación:** la suma por mesero es igual a TOTAL VENTAS, y el efectivo por mesero es igual a las ventas en efectivo.
- **Producto y categoría:** sin anulados; una cuenta dividida cuenta una vez.
- **Billetaje:** con desglose imprime todas las denominaciones; sin desglose, solo el total.

## Orden de despliegue
1. API (compatible con los APK actuales).
2. Web.
3. APK.
4. Quitar el rol CAJERO a los meseros.

## Queda al implementador
Los nombres internos, la forma exacta de los campos nuevos del reporte y el formato de las columnas del ticket.
