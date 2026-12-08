# dot-mcp (spike desechable)

Spike de viabilidad de la Fase 0 de los dots de ChatGPT: servidor MCP + OAuth 2.1 aparte del sistema.
**Sin datos reales**: solo tools falsas (`hora_servidor`, solicitudes de prueba). Se descarta al terminar.

## Despliegue en Railway (lo hace el dueño)

1. Servicio nuevo desde el repo, **Root Directory** `spikes/dot-mcp` (usa el `Dockerfile`).
2. Volumen montado en `/data`.
3. Variables:
   - `SPIKE_PASSWORD` (contraseña de la pantalla de autorización)
   - `SPIKE_ADMIN_KEY` (clave para emitir eventos de prueba)
   - `SPIKE_DATA_DIR=/data`
   - `PUBLIC_BASE_URL=https://<dominio-del-servicio>` (sin `/` final)
   - opcional `SPIKE_TZ` (por defecto `America/Managua`)
4. Generar el dominio público del servicio.

## Verificar

```bash
curl <base>/.well-known/oauth-authorization-server   # debe incluir "code_challenge_methods_supported":["S256"]
curl -i <base>/mcp                                   # 401 con resource_metadata en WWW-Authenticate
```

## Agregar en ChatGPT

Plugins → "+" → "Add custom MCP server" → URL `<base>/mcp` → autenticación OAuth (contraseña `SPIKE_PASSWORD`) → "Create as a plugin".

## Emitir un evento de prueba

```bash
curl -X POST "<base>/spike/emitir?n=1" -H "x-spike-key: <SPIKE_ADMIN_KEY>"
```

## Logs

Salida estándar en JSON (una línea por evento) en Railway → servicio → Logs. Ahí se ven redirect URI, `client_id`, `_meta`, headers de `tools/call` y entregas de eventos.

## Protocolo de pruebas T1–T4 (con el dueño)

- **T1 (V2, V5):** agregar `<base>/mcp`, crear plugin, pedir "dime la hora del servidor de MiaPitza". Anotar del log redirect URI exacto, si ChatGPT usó DCR o CIMD, hosts de `client_id`, `_meta` y headers. V2 pasa solo si `hora_servidor` se llama en la ejecución programada de T4 sin el dueño chateando.
- **T2 (V4):** pedir al dot que se suscriba a `prueba` y repita `emitidoEn` en cada aviso. Emitir 1 evento y medir latencia; luego ráfaga de 5 (`n=5`); dejar la suscripción 2-3 días y ver en el log si renovó antes de `refreshBefore`.
- **T3 (V6):** pedir "aprueba la solicitud 1". Anotar si pidió confirmación, si llegó `elicitation/create` o se usó el enlace, y si el enlace se abrió y confirmó desde el celular.
- **T4:** programar "cada noche a las 23:00 dime la hora del servidor en español"; revisar al día siguiente y anotar la cuota usada.

Decisión: V1/V2/V3 fallan → plan B FCM; solo V4 falla → `novedades(desde)`; V6 falla → enlace firmado.
