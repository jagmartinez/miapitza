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

## Fase 0 — autotest de la impresora (2026-12-09)
- Nombre Bluetooth: DP80UBT-02 (PIN 0000), Bluetooth 5.0 Dual Mode (SPP clásico disponible).
- Modo de comandos EPSON ESC/POS, firmware 2.60N35, cortador sí, beeper sí.
- 48 caracteres por línea (48/64), ancho de impresión 72 mm, densidad 5/8.
- Página de códigos por defecto: Page2 (= PC850 en tabla Epson) → coincide con el valor por defecto CP850 de la app/web.
- Pendiente: prueba desde la app (tildes/ñ, corte, impresora apagada, persistencia del emparejamiento).
