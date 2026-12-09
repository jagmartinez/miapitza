# Dot fase 0 — Resultados de viabilidad

| Prueba | Verifica | Resultado (pasa/falla) | Evidencia | Fecha |
|---|---|---|---|---|
| T0 | | | | |
| T1 | | | | |
| T2 | | | | |
| T3 | | | | |
| T4 | | | | |
| V1 | | | | |
| V2 | | | | |
| V3 | | | | |
| V4 | | | | |
| V5 | | | | |
| V6 | | | | |

## Protocolo de eventos (Task 3, Step 0)

Fuente: https://developers.openai.com/plugins/build/mcp-events.md, leída el 2026-12-08. La herramienta de lectura devolvió **resúmenes**, no el texto literal; los nombres de abajo salen de esos resúmenes (confirmados con tres preguntas puntuales). Si el dot real usa otros nombres, el fallback `-32601` los deja registrados (`jsonrpc_metodo_desconocido`).

**Capability.** `capabilities.events = {}` en el resultado de `initialize` (nivel superior, junto a `tools`; sin `listChanged`). En MCP 2.0 (`2026-07-28`) iría en `server/discover` — el spike solo implementa `initialize`. El SDK 1.32.2 no la conoce, pero `registerCapabilities({ events: {} })` sí llega al cliente (comprobado en test), así que **no** se usa `experimental`.

**`events/list`.** Params: `cursor` opcional. Resultado: `{ events: [{ name, description, delivery: ["webhook"], inputSchema, payloadSchema }], nextCursor? }`.

**`events/subscribe`.** Params:
- `name`, `arguments` (filtros según `inputSchema`)
- `delivery: { mode: "webhook", url: <https>, secret: "whsec_<base64 de 24–64 bytes>" }`
- `cursor` (`null` o la última posición guardada)
- `ttlMs` (omitido = TTL por defecto del servidor; número = máximo pedido, el servidor puede subirlo solo para imponer un mínimo; `null` = sin expiración).

Resultado: `{ id, refreshBefore, cursor, truncated }`. `id` es determinista (principal + URL del callback + nombre + argumentos canónicos). `refreshBefore` es ISO 8601 o `null`. La **renovación es otra llamada a `events/subscribe`** con la misma identidad, antes de `refreshBefore`.
- **Corrección al brief:** `refreshBefore` es campo del resultado, no un param. URL y secreto van dentro de `delivery`.

**`events/unsubscribe`.** Params: `name`, `arguments`, `delivery: { mode, url }` (sin secreto). Resultado `{}`; es idempotente.

**Challenge de verificación.** Antes de entregar datos, el servidor hace un POST firmado con el secreto de la suscripción:
- Cuerpo: `{ "type": "verification", "challenge": "<valor de un solo uso>" }`.
- Headers: `webhook-id` único, `webhook-timestamp`, `webhook-signature`, `X-MCP-Subscription-Id`.
- El callback debe responder 2xx con `{ "challenge": "<mismo valor>" }`; la comparación es en tiempo constante.
- Si falla, JSON-RPC `-32015` (`CallbackEndpointError`) con `data.reason` (`challenge_failed`, `timeout`, …).
- La verificación puede cachearse por principal + URL.

**Entrega (POST).**
- Cuerpo: `{ eventId, name, timestamp (ISO con zona), data (según payloadSchema), cursor }`.
- Headers: `Content-Type: application/json`, `webhook-id` (= `eventId`), `webhook-timestamp` (Unix s), `webhook-signature` (`v1,<base64 HMAC-SHA256 de "{id}.{timestamp}.{body}">`; durante una rotación pueden ir varias firmas separadas por espacio), `X-MCP-Subscription-Id`.
- Un evento por petición, cuerpo de 256 KiB como máximo, sin redirects (3xx = fallo).
- 2xx = recibido. Los reintentos usan backoff exponencial y el mismo `eventId` con timestamp y firma nuevos. No se reintenta tras 410 ni 413.

**Errores documentados.** Solo `-32015`. No hay código definido para una URL inválida o http.

### Supuestos del spike (lo que el doc no define)
- **410:** el doc solo dice "no reintentar". El spike además marca la suscripción como `terminada` (brief) y deja de entregarle eventos. Es un supuesto, no una contradicción.
- **URL http o inválida, secreto inválido o evento desconocido:** `-32602` (InvalidParams). El host del callback se registra siempre (`events_subscribe`), incluso cuando se rechaza.
- **TTL:** por defecto 24 h, mínimo 60 s, máximo 7 días. `null` da `refreshBefore: null`. Las suscripciones vencidas no reciben eventos (`events_expirada`).
- **Principal:** el `clientId` del token (el spike tiene un solo usuario).
- **Challenge:**
  - Se hace al suscribirse. Al renovar se omite si la suscripción está activa, con el mismo secreto, y se verificó hace menos de 24 h (`verificadaEn`); el log dice `verificacion: cache|challenge`.
  - Se acepta `{challenge}` en JSON o el valor como texto plano, y se registra la `forma` que llegó.
  - Los `data.reason` propios son `redirect`, `http_status` y `network_error`, además de `challenge_failed` y `timeout`.
- **Entregas:**
  - Sin reintentos y sin replay: `cursor: null` y `truncated: false` siempre.
  - Timeout de 10 s. Se registran status, latencia y una lista blanca de headers de respuesta (`content-type`, `retry-after`, `x-request-id`, `server`, `date`) en `events_entrega`. El cuerpo se lee hasta 4 KiB; uno mayor no cambia el status (`cuerpo: demasiado_grande`).
- **Eventos:** un único evento, `prueba`, con `arguments` `{}`. `data` = `{ secuencia, emitidoEn (ISO), mensaje }`.
- **Emisión manual:** `POST /spike/emitir?n=1..5`, con `x-spike-key` = `SPIKE_ADMIN_KEY`. Sin la variable, la ruta da 404. Con una clave errónea o ausente, 401. La respuesta incluye `activas` y `expiradas` además de `entregas`.

## Notas para Fase 1

Atajos aceptables en el spike que **no** deben pasar a la implementación real:

- **CIMD sin autenticar = SSRF ligero.** El servidor descarga cualquier URL `https://` que llegue como `client_id`. El spike limita tamaño (5 KiB), timeout (5 s) y no sigue redirects, pero no filtra IPs privadas ni restringe hosts. Fase 1: lista de hosts permitidos (los de OpenAI) o bloqueo de rangos privados/loopback tras resolver DNS.
- **Phishing en la pantalla de consentimiento con DCR abierto.** Cualquiera puede registrar un cliente con un nombre engañoso y un `redirect_uri` propio, y mandar el enlace de `/authorize` al dueño. El spike solo muestra nombre/id y host de retorno. Fase 1: limitar los `redirect_uri` a hosts de ChatGPT o cerrar DCR.
- **Reuso de refresh token sin revocar la familia.** Un segundo canje del mismo refresh se rechaza y se registra (`refresh_reuse`), pero los tokens emitidos en el primer canje siguen vivos. Fase 1: revocar toda la familia al detectar reuso (con un margen para reintentos legítimos de ChatGPT).
- **Sesión MCP atada al `clientId`.** Con CIMD todas las instalaciones comparten el mismo `client_id`, así que el chequeo de sesión no separa usuarios. Fase 1: atar la sesión al usuario/grant del token, no solo al cliente.
- **Lista de tools fija al `initialize`.** Las tools visibles dependen de los scopes del token con que se abrió la sesión; si el token cambia de scopes, la lista no se actualiza (la tool sí revisa el scope en cada llamada). Fase 1: `notifications/tools/list_changed` o recalcular por petición.
- **Callbacks a IPs privadas permitidos.** `events/subscribe` exige `https://` pero no valida que el host resuelva a una IP pública. Fase 1: mismo filtro anti-SSRF que CIMD antes del challenge y de cada entrega.
