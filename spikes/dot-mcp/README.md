# dot-mcp (spike desechable)

Spike de viabilidad de la Fase 0 de los dots de ChatGPT: servidor MCP + OAuth 2.1 aparte del sistema.
**Sin datos reales**: solo tools falsas (`hora_servidor`, solicitudes de prueba). Se descarta al terminar.

## Despliegue en Railway (lo hace el dueño)

1. Servicio nuevo desde el repo, rama **`spike/dot-fase-0`** (no `main`), **Root Directory** `spikes/dot-mcp` (usa el `Dockerfile`).
2. Volumen montado en `/data`. El contenedor corre como **root a propósito** (los volúmenes de Railway se montan con dueño root); no hace falta ninguna variable de UID. Si el volumen no se puede escribir, el servicio no arranca y lo dice en el log (`arranque_error`); al arrancar bien registra `arranque` con cuántos clientes, suscripciones y tokens sobrevivieron.
3. Variables:
   - `SPIKE_PASSWORD` (contraseña de la pantalla de autorización)
   - `SPIKE_ADMIN_KEY` (clave para emitir eventos de prueba)
   - `PUBLIC_BASE_URL=https://<dominio-del-servicio>` — **con `https://`** y sin `/` final
   - `SPIKE_DATA_DIR=/data` (ya viene en el `Dockerfile`; solo si se cambia el punto de montaje)
   - opcional `SPIKE_TZ` (por defecto `America/Managua`)
   - opcional `SPIKE_FORZAR_ENLACE=1`: `decision_falsa` usa siempre el enlace de confirmación, aunque el cliente soporte elicitation (para probar la vía del enlace en T3)
   - opcional `SPIKE_ELICIT_TIMEOUT_MS` (por defecto 300000 = 5 min): cuánto espera la elicitation antes de caer al enlace
4. Generar el dominio público del servicio.

## Verificar

```bash
curl <base>/.well-known/oauth-authorization-server   # debe incluir "code_challenge_methods_supported":["S256"]
curl -i <base>/mcp                                   # 401 con resource_metadata en WWW-Authenticate
```

## Agregar en ChatGPT

Plugins → "+" → "Add custom MCP server" → URL `<base>/mcp` → autenticación OAuth (contraseña `SPIKE_PASSWORD`, **marcar la casilla "Proponer decisiones"**) → "Create as a plugin".
La pantalla de autorización muestra el nombre/id del cliente y el host al que volverá; comprobar que sea de ChatGPT antes de escribir la contraseña.

## Emitir un evento de prueba

```bash
curl -X POST "<base>/spike/emitir?n=1" -H "x-spike-key: <SPIKE_ADMIN_KEY>"
```

## Logs

Salida estándar en JSON (una línea por evento) en Railway → servicio → Logs. Ahí se ven redirect URI, `client_id`, `_meta`, headers de `tools/call` y entregas de eventos.
Cada petición deja una línea `request` y una `response` (status, ms, `WWW-Authenticate`). En `/token`: `token_ok` o `token_rechazado` con `causa` (`code_invalido`, `code_usado`, `code_expirado`, `redirect_mismatch`, `resource_mismatch`, `refresh_invalido`, `refresh_usado`, …). Un PKCE incorrecto lo rechaza el SDK y solo se ve como `response` 400 en `/token`.
`/spike/emitir` responde también `activas` y `expiradas` (suscripciones vigentes y vencidas antes de emitir).

## Protocolo de pruebas T1–T4 (con el dueño)

- **T1 (V2, V5):** agregar `<base>/mcp` (en la autorización, **marcar "Proponer decisiones"**), crear plugin, pedir "dime la hora del servidor de MiaPitza". Anotar del log redirect URI exacto, si ChatGPT usó DCR o CIMD, hosts de `client_id`, `_meta` y headers. V2 pasa solo si `hora_servidor` se llama en la ejecución programada de T4 sin el dueño chateando.
- **T2 (V4):** (timeout del callback: 10 s) pedir al dot que se suscriba a `prueba` y repita `emitidoEn` en cada aviso. Emitir 1 evento y medir latencia; luego ráfaga de 5 (`n=5`); dejar la suscripción 2-3 días y ver en el log si renovó antes de `refreshBefore`.
- **T3 (V6):** requiere haber marcado "Proponer decisiones" al autorizar (si no, `decision_falsa` no aparece: reconectar y marcarla). Pedir "aprueba la solicitud 1". Anotar si pidió confirmación, si llegó `elicitation/create` o se usó el enlace, y si el enlace se abrió y confirmó desde el celular.
- **T4:** programar "cada noche a las 23:00 dime la hora del servidor en español"; revisar al día siguiente y anotar la cuota usada.

Decisión: V1/V2/V3 fallan → plan B FCM; solo V4 falla → `novedades(desde)`; V6 falla → enlace firmado.
