# Checklist previo a encender el flag: novedades del dot (Fase 3)

Va en la descripción del PR y lo ejecuta la Fase 4 con ChatGPT real. Todo se prueba contra una BD `_test` o una empresa de prueba, nunca contra datos reales sin respaldo.

## Antes de encender

1. Una tarea programada del dot puede llamar `novedades` del conector personal.
2. Anotar la frecuencia mínima real de las tareas programadas y fijar `dot_occupancy_alert_expiry_minutes` y `dot_alert_expiry_hours` en al menos 2 veces esa frecuencia (si no, un aviso, incluso urgente, vence antes de la siguiente revisión y se pierde en silencio). La fila se cierra en la lectura que alcanza el tope, así que la última repetición llega a `(tope − 1) × max(10 min, frecuencia)` y el límite efectivo es `min(vigencia, (tope − 1) × max(10 min, frecuencia))`. Con frecuencia de 15 min: 30 min para las normales (tope 3) y 2 h 45 min para las urgentes (tope 12). Las lecturas del chat también cuentan como entrega si pasan más de 10 min de la anterior. Si eso queda corto, se reabre el ruling OQ2 (topes como constantes).
3. La notificación llega al celular solo cuando la tarea tiene contenido.
4. `confirmar_novedades` (`readOnlyHint: true`) no pide aprobación dentro de la tarea programada. Si la pide, se reabre la decisión 15.
5. El modelo llama `confirmar_novedades` después de avisar y no antes (limitación aceptada de la decisión 5).
6. Turnos de caja sin cerrar. El detector revisa los 100 turnos abiertos más recientes de cada empresa, y al encender avisará «turno prolongado» de cada uno que supere `dot_cash_shift_max_hours`. Revisar antes y cerrar los huérfanos:
   `SELECT companyId, COUNT(*) FROM CashShift WHERE endDate IS NULL GROUP BY companyId;`
7. Plan de consulta (copia de producción): `EXPLAIN` de `UPDATE DotDetectorEstado ... WHERE companyId = ? AND clave IN (...)` debe usar el índice único `(companyId, clave)` y no recorrer PRIMARY; si recorre PRIMARY, el orden de bloqueo con otra réplica puede dar un interbloqueo (se registra como `detector_error` y se reintenta a los 15 min, sin tocar el negocio).

## MCP Inspector (manual, BD `_test`)

Mismo procedimiento que Fase 1, Task 10, Step 4:

- `novedades` dos veces: la segunda repite los mismos avisos y no trae `estadoActual`.
- `confirmar_novedades` con los ids recibidos.
- Tercera lectura de `novedades`: "Sin novedades.".
- Anotar el resultado en el PR.

## Configuración del dot para el dueño (Fase 4)

- "Cada 15 minutos (o la frecuencia mínima que permita ChatGPT) llama `novedades` de MiaPitza. Si trae algo, avísame con un mensaje corto y **después** llama `confirmar_novedades` con los ids que me avisaste. Si no trae nada, no me escribas."
- "Si te pregunto en el chat qué hay de nuevo, usa `novedades`, pero no confirmes nada a menos que yo lo diga."

## Límites conocidos (para explicárselos al dueño)

- Las lecturas en el chat gastan entregas (una por lectura separada más de 10 min) y cuentan como revisión para el aviso "el asistente no ha revisado novedades" (N-1).
- Si el servidor se cae justo al detectar stock u ocupación, o entre reclamar y enviar un aviso de stock, ese aviso puede no salir hasta el siguiente episodio o el recordatorio del día siguiente (N-2).
- La agrupación al leer es por tipo (no por tipo y sucursal) y también recorta las urgentes: el 4.º aviso del mismo tipo en una revisión sale como cantidad más ids, sin detalle.
- Si una lectura se pasa del presupuesto de tiempo, no registra la entrega: un `confirmar_novedades` posterior con esos ids se ignora y el aviso se repite (doble notificación, nunca pérdida).
- Solo hay avisos con una conexión activa; no se generan por lo ocurrido antes de conectar. Stock: 500 productos por revisión y 20 por aviso.
- Un aviso sin confirmar deja de repetirse tras 12 revisiones si es urgente, o 3 si no, aunque no haya vencido (N-4).

> La guía para el dueño (conectar, configurar y límites) está en `docs/guia-dueno-asistente-ia.md`; las secciones «Configuración del dot» y «Límites conocidos» de arriba quedan como notas de prueba.
