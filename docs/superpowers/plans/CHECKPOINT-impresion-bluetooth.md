# Checkpoint — impresión Bluetooth

## Fase 0 (prueba real)

Cómo servir la página (Step 2):

- Desde la laptop: `npx http-server spikes/bt-printer -p 8080`
- En la tablet, Chrome: `chrome://flags/#unsafely-treat-insecure-origin-as-secure` con `http://<IP-laptop>:8080`

Reglas de decisión:

- La impresora no responde ESC/POS por SPP en absoluto (tampoco desde una app de prueba como RawBT): **detener todo** y replantear con el usuario.
- Solo falla Web Serial (emparejar o persistencia de `getPorts()`): replantear **solo la Fase 5** y seguir con las Tareas 1–11.
- Las Tareas 1–6 no esperan al spike; el spike solo fija el índice de página por defecto.

Resultados (completar en la prueba real):

- Índice de página correcto: __
- Puerto persiste tras recargar: __
- Puerto persiste tras reiniciar Chrome: __
- Impresora apagada: __ (error: __ , tiempo: __ s)
