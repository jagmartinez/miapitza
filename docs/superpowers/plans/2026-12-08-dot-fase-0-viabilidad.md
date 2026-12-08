# Conector dot — Fase 0 (viabilidad) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Comprobar V1–V6 del spec en máximo 3 días con un servidor MCP desechable, sin datos reales, antes de invertir en las fases 1–4.

**Architecture:** Paquete aparte `spikes/dot-mcp/` (no toca `server/`), Express 5 + `@modelcontextprotocol/sdk` 1.32.2 con un `OAuthServerProvider` en memoria persistido a un JSON, dos tools falsas y la extensión de eventos. Se despliega como servicio aparte en Railway. Todo lo que ChatGPT envía se registra para descubrir lo que la documentación no dice (redirect URI, DCR/CIMD, métodos de eventos, elicitation).

**Tech Stack:** Node 20, TypeScript 5.9, Express 5, `@modelcontextprotocol/sdk@1.32.2`, zod, jest + @swc/jest + supertest, `standardwebhooks` (solo como oráculo de pruebas).

**Spec:** `docs/superpowers/specs/2026-12-08-conector-dot-chatgpt-design.md` (§3 V1–V6, §6 Fase 0).

## Global Constraints
- El spike **no importa nada de `server/`**, no usa la BD de MiaPitza ni datos reales.
- Un único usuario de prueba: contraseña en env `SPIKE_PASSWORD`; nunca se escribe en el repo ni en el chat.
- Scopes del spike: `dot:read`, `dot:hr.decide` (mismos nombres que el spec).
- PKCE solo `S256`; access token 1 h, refresh 30 días, código 60 s (mismos valores que el spec).
- Endpoints: `/.well-known/*`, `/authorize`, `/token`, `/register`, `/revoke` (los del router del SDK), `/mcp`, `/confirmar/:token`, `/spike/emitir`.
- Toda petición entrante se registra en una línea JSON (`método`, `ruta`, `jsonrpc.method` y `params._meta` si aplica, headers sin `authorization` ni `x-spike-key`, cuerpo recortado a 2 KiB) — es la fuente de los hallazgos. **Redactar** en cuerpos: `password`, `code`, `code_verifier`, `refresh_token`, `client_secret`, `secret`.
- El logger no consume el stream: se monta después de `express.json()` y `/mcp` llama `transport.handleRequest(req, res, req.body)`.
- `app.set('trust proxy', 1)` (Railway; el SDK aplica `express-rate-limit` en `/authorize` y `/token`).
- Textos visibles en español.
- Límite de tiempo de la fase: 3 días desde el despliegue. Al vencer, se decide con lo que haya.

## Review Focus
1. **Redeploy a mitad de T2:** clientes DCR, tokens y suscripciones deben sobrevivir un reinicio → estado persistido en `SPIKE_DATA_DIR/state.json` (prueba en Task 1). Las sesiones MCP del transporte se pierden siempre: anotar si ChatGPT reabre sesión tras el 404.
2. **Método JSON-RPC desconocido** (p. ej. un nombre de eventos distinto al documentado): no debe tumbar la sesión; se registra y responde `-32601` (prueba en Task 3).
3. **Doble canje del mismo refresh token** por reintento de ChatGPT: el spike lo registra y responde, no se cae (prueba en Task 1).
4. **Callback de suscripción con host no OpenAI o http://:** se rechaza http, se registra el host siempre (prueba en Task 3).
5. **Enlace de confirmación abierto dos veces** (vista previa del mensajero + clic real): el GET no consume; solo el POST de Confirmar consume (prueba en Task 2).

---

### Task 0: T0 sin código — ¿el dot notifica al celular? (lo hace el dueño)

**Files:**
- Create: `docs/superpowers/plans/2026-12-08-dot-fase-0-resultados.md`

- [ ] **Step 1: Crear el archivo de resultados** con una tabla `Prueba | Verifica | Resultado (pasa/falla) | Evidencia | Fecha` y filas T0–T4, V1–V6 vacías.
- [ ] **Step 2: El dueño, en la app ChatGPT del celular:** crear un dot con la instrucción "En 10 minutos mándame un aviso que diga 'prueba MiaPitza'". Bloquear el teléfono.
- [ ] **Step 3: Registrar:** ¿pudo crear el dot (V1)? ¿llegó notificación con pantalla bloqueada, en cuánto tiempo, con sonido (V3)? Captura de pantalla como evidencia.
- [ ] **Step 4: Puerta temprana:** si V1 o V3 fallan, detener el plan y pasar a la decisión D2 del spec (FCM). No ejecutar Tasks 1–5.
- [ ] **Step 5: Commit**

```bash
git add docs/superpowers/plans/2026-12-08-dot-fase-0-resultados.md
git commit -m "docs(dot): resultados T0 de la fase 0"
```

### Task 1: Paquete del spike + OAuth en memoria persistido

**Files:**
- Create: `spikes/dot-mcp/package.json`, `tsconfig.json`, `jest.config.cjs`, `.gitignore` (`dist/`, `data/`)
- Create: `spikes/dot-mcp/src/store.ts`
- Create: `spikes/dot-mcp/src/oauth-provider.ts`
- Create: `spikes/dot-mcp/src/request-log.ts`
- Create: `spikes/dot-mcp/src/app.ts`, `src/index.ts`
- Test: `spikes/dot-mcp/test/oauth-provider.test.ts`, `test/store.test.ts`

**Interfaces:**
- Produces:
  - `class SpikeStore { constructor(file: string); get<T>(key: string): T | undefined; set(key: string, v: unknown): void /* escribe el JSON síncrono */ }`
  - `class SpikeOAuthProvider implements OAuthServerProvider` (de `@modelcontextprotocol/sdk/server/auth/provider.js`), constructor `(store: SpikeStore, opts: { password: string; baseUrl: string })`.
  - `logRequest(req): void` y middleware `requestLogger`.
  - `createApp(opts: { store: SpikeStore; password: string; baseUrl: string }): express.Express`.
  - `verifyAccessToken` devuelve `AuthInfo` con `expiresAt` en **segundos** (obligatorio: sin él `requireBearerAuth` responde 401), `scopes`, `resource`, `extra = { userId: 'spike-owner' }`.

- [ ] **Step 1: Write the failing tests**

```ts
// test/store.test.ts
test('state survives a restart (clients, tokens, subscriptions)', () => {
  const f = tmpFile(); new SpikeStore(f).set('k', { a: 1 });
  expect(new SpikeStore(f).get('k')).toEqual({ a: 1 });
  // + registrar un cliente DCR, recargar store/provider y canjear su refresh_token en /token → 200
});

// test/oauth-provider.test.ts — PKCE lo valida el /token del SDK, así que se prueba por HTTP
test('/token accepts the right S256 verifier once', async () => {
  const { clientId, code, verifier } = await authorizeViaHttp(app, 'pw-ok'); // GET /authorize → POST /authorize/consent
  const r = await request(app).post('/token').type('form').send({ grant_type:'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: REDIRECT, resource: RESOURCE });
  expect(r.status).toBe(200); expect(r.body.access_token).toHaveLength(43); expect(r.body.expires_in).toBe(3600);
  const again = await request(app).post('/token').type('form').send({ /* mismo código */ });
  expect(again.status).toBe(400);
});
test('/token with a wrong verifier answers 400 invalid_grant', /* ... */);
test('/token rejects a code redeemed with another redirect_uri or resource', /* el proveedor lo valida en exchangeAuthorizationCode */);
test('code expires after 60 s', /* fake timers: +61 s → 400 */);
test('wrong password renders the form again with "Contraseña incorrecta" and issues no code', /* supertest POST /authorize/consent */);
test('consent id is single-use and expires in 10 min', /* segundo POST con el mismo id → 400 */);
test('metadata advertises S256 and client_id_metadata_document_supported', /* GET /.well-known/oauth-authorization-server */);
test('refresh token reuse is logged and answered, not a crash', async () => {
  const t1 = await provider.exchangeRefreshToken(client, rt);
  await expect(provider.exchangeRefreshToken(client, rt)).rejects.toThrow(); // y queda una línea de log 'refresh_reuse'
});
test('verifyAccessToken rejects unknown and expired tokens', /* ... */);
test('registerClient logs redirect_uris and client_id', /* spy on logger, assert payload */);
```

- [ ] **Step 2: Run** `cd spikes/dot-mcp && npx jest` — Expected: FAIL (módulos no existen).
- [ ] **Step 3: Implementar** `SpikeStore`, `SpikeOAuthProvider` y `createApp`:
  - Tokens: `crypto.randomBytes(32).toString('base64url')`; guardar solo SHA-256 en el store.
  - `authorize(client, params, res)` (solo recibe `res`): guarda `{client_id, redirectUri, codeChallenge, scopes, resource, state}` bajo un id aleatorio de un solo uso (10 min) y responde un HTML mínimo (contraseña + casilla "Proponer decisiones" desmarcada + `<input type=hidden name=req>`) que hace POST a `/authorize/consent`.
  - Ruta propia `POST /authorize/consent`: consume el id, valida la contraseña con `timingSafeEqual`, crea el código ligado a esos valores y redirige a `redirect_uri?code=…&state=…`.
  - `challengeForAuthorizationCode(client, code)` devuelve el `codeChallenge` guardado (el `/token` del SDK verifica PKCE). `exchangeAuthorizationCode` **no** exige el verificador (llega `undefined`) pero sí compara `redirect_uri` y `resource` con el código y lo consume una vez.
  - Montar, en este orden: `express.json()`/`urlencoded`, `requestLogger`, un `GET /.well-known/oauth-authorization-server` propio que devuelve `{ ...createOAuthMetadata(...), client_id_metadata_document_supported: true }`, y luego `mcpAuthRouter({ provider, issuerUrl: new URL(baseUrl), resourceServerUrl: new URL(baseUrl + '/mcp'), scopesSupported: ['dot:read','dot:hr.decide'] })` (de `@modelcontextprotocol/sdk/server/auth/router.js`).
  - CIMD: en `clientsStore.getClient`, si `client_id` es una URL https, descargar el documento (timeout 5 s), registrarlo en el log y devolver `{ client_id, redirect_uris: doc.redirect_uris, token_endpoint_auth_method: 'none' }`. Los clientes DCR se guardan en el store.
- [ ] **Step 4: Run** `npx jest` — Expected: PASS.
- [ ] **Step 5: Commit** `git add spikes/dot-mcp && git commit -m "spike(dot): oauth en memoria y registro de peticiones"`

### Task 2: Servidor MCP con tools falsas y confirmación

**Files:**
- Create: `spikes/dot-mcp/src/mcp.ts`, `src/confirm.ts`
- Modify: `spikes/dot-mcp/src/app.ts`
- Test: `spikes/dot-mcp/test/mcp.test.ts`, `test/confirm.test.ts`

**Interfaces:**
- Consumes: `createApp`, `SpikeStore`, `requireBearerAuth` (`@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js`) con `SpikeOAuthProvider`.
- Produces:
  - `buildMcpServer(ctx: { store: SpikeStore; baseUrl: string; authInfo: AuthInfo }): McpServer` (de `@modelcontextprotocol/sdk/server/mcp.js`), construido **por sesión** en el `initialize` con `req.auth`; servido en `/mcp` con `StreamableHTTPServerTransport` (`.../server/streamableHttp.js`), sesiones con `sessionIdGenerator`, `enableJsonResponse: false`.
  - `/mcp` protegido con `requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL(baseUrl + '/mcp')), expectedResource: new URL(baseUrl + '/mcp') })`.
  - Al `initialize` se registran en el log las capabilities del cliente (evidencia de V6).
  - `createConfirmation(store, summary: string): { token: string; url: string }`; rutas `GET/POST /confirmar/:token`.

- [ ] **Step 1: Write the failing tests**

```ts
test('tools/list without hr.decide hides decision_falsa', /* token solo dot:read → solo hora_servidor */);
test('hora_servidor returns ISO time and datosA', async () => {
  const r = await callTool('hora_servidor', {});
  expect(r.structuredContent).toMatchObject({ datosA: expect.stringMatching(/^\d{2}:\d{2}$/) });
});
test('decision_falsa falls back to a link when client has no elicitation', async () => {
  const r = await callTool('decision_falsa', { id: 1, decision: 'APROBAR' }); // cliente de prueba sin capability elicitation
  expect(r.structuredContent.confirmUrl).toMatch(/\/confirmar\/[A-Za-z0-9_-]{43}$/);
});
test('decision_falsa sends elicitation/create inside the tools/call SSE response (no GET stream opened)', /* fetch crudo: initialize con capabilities.elicitation.form, POST tools/call SIN abrir GET → el stream SSE de ese POST trae elicitation/create con message que contiene "¿Aprobar"; responder accept → resultado confirmado */);
test('decision_falsa falls back to the link when elicitation errors or the client only declares elicitation.url', /* ... */);
test('GET /confirmar/:token does not consume; POST Confirmar consumes once', async () => {
  await request(app).get(url).expect(200); await request(app).get(url).expect(200);
  await request(app).post(url).send('accion=confirmar').expect(200);
  await request(app).post(url).send('accion=confirmar').expect(410);
});
test('/mcp without bearer answers 401 with resource_metadata', /* WWW-Authenticate contiene resource_metadata= */);
```

- [ ] **Step 2: Run** `npx jest` — Expected: FAIL.
- [ ] **Step 3: Implementar:**
  - `hora_servidor`: `readOnlyHint: true`, `openWorldHint: false`, devuelve `{ ahora, datosA }`.
  - `decision_falsa` `{ id: number, decision: 'APROBAR'|'RECHAZAR' }`: `destructiveHint: true`; se registra solo si `authInfo.scopes` incluye `dot:hr.decide`, y el handler lo vuelve a comprobar con `extra.authInfo.scopes`. Si `server.server.getClientCapabilities()?.elicitation?.form` existe: `server.server.elicitInput({ message: '¿Aprobar 90 min de horas extra a Persona de Prueba?', requestedSchema: { type:'object', properties:{ confirmar:{ type:'boolean' } }, required:['confirmar'] } }, { relatedRequestId: extra.requestId })` dentro de `try/catch`; ante error o timeout → `createConfirmation` y devolver el enlace. Registrar en log `decision_falsa` con lo que pasó.
  - Página de confirmación: HTML mínimo, CSP `frame-ancestors 'none'`, botones Confirmar/Cancelar (POST), registra fecha y user-agent.
  - Instrucciones del servidor (≤512 chars, español): "Servidor de prueba de MiaPitza. Responde en español. Nunca decidas sin que el dueño confirme."
- [ ] **Step 4: Run** `npx jest` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -am "spike(dot): tools falsas y confirmación"` (incluir archivos nuevos con `git add`).

### Task 3: Extensión de eventos y emisión firmada

**Files:**
- Create: `spikes/dot-mcp/src/events.ts`, `src/webhook-sign.ts`
- Modify: `spikes/dot-mcp/src/mcp.ts`, `src/app.ts`
- Test: `spikes/dot-mcp/test/events.test.ts`, `test/webhook-sign.test.ts`

**Interfaces:**
- Consumes: `buildMcpServer`, `SpikeStore`.
- Produces:
  - `signWebhook(secret: string /* 'whsec_…' */, msgId: string, timestampSec: number, body: string): string` → valor de `webhook-signature` (`v1,<base64>`).
  - `registerEventHandlers(server: McpServer, store: SpikeStore): void` — `events/list`, `events/subscribe`, `events/unsubscribe`.
  - `emit(store, name: 'prueba', data: object): Promise<DeliveryResult[]>`; `POST /spike/emitir?n=1..5` protegido con header `x-spike-key` = env `SPIKE_ADMIN_KEY`.

- [ ] **Step 0: Leer** `https://developers.openai.com/plugins/build/mcp-events.md` y anotar en el archivo de resultados la forma exacta de: capability, params de `events/subscribe` (callback URL, secreto, `ttlMs`, `refreshBefore`), challenge de verificación, cuerpo del POST. Los tests usan esos nombres.
- [ ] **Step 1: Write the failing tests**

```ts
test('signWebhook verifies with the standardwebhooks reference library', () => {
  const secret = 'whsec_' + Buffer.from('k'.repeat(32)).toString('base64');
  const body = JSON.stringify({ eventId: 'e1', name: 'prueba' });
  const ts = Math.floor(Date.now() / 1000); // verify rechaza > 5 min de diferencia
  const sig = signWebhook(secret, 'msg_1', ts, body);
  expect(() => new Webhook(secret).verify(body, { 'webhook-id':'msg_1','webhook-timestamp':String(ts),'webhook-signature':sig })).not.toThrow();
});
test('events/list returns one event named prueba', /* ... */);
test('events/subscribe rejects http:// callbacks and logs the host of every callback', /* ... */);
test('subscription survives a store reload', /* nuevo SpikeStore sobre el mismo archivo la conserva */);
test('unknown JSON-RPC method returns -32601 and is logged; session keeps working', /* llamar 'events/foo' y luego tools/list OK */);
test('emit posts body {eventId,name,timestamp,data,cursor} with signature headers; 410 marks subscription ended', /* nock o servidor http local */);
test('/spike/emitir without x-spike-key answers 401', /* ... */);
```

- [ ] **Step 2: Run** `npx jest` — Expected: FAIL.
- [ ] **Step 3: Implementar:**
  - Declarar la capability `events` como diga el doc (Step 0) — vía `capabilities.experimental` si el SDK no la conoce.
  - Handlers con `server.server.setRequestHandler(z.object({ method: z.literal('events/subscribe'), params: … }), …)`.
  - Hacer el challenge al suscribirse; guardar suscripción en el store; emitir con `fetch`, timeout 5 s, `redirect: 'manual'`; registrar status, latencia y headers de respuesta.
  - `data` del evento incluye `emitidoEn` (ISO con segundos) para medir latencia contra lo que repita el dot.
  - Métodos no manejados: `server.server.fallbackRequestHandler` registra método y `params` y luego lanza `new McpError(ErrorCode.MethodNotFound, …)` (así se conserva el -32601).
- [ ] **Step 4: Run** `npx jest` — Expected: PASS.
- [ ] **Step 5: Commit** `git add spikes/dot-mcp && git commit -m "spike(dot): eventos firmados"`

### Task 4: Despliegue en Railway (servicio aparte)

**Files:**
- Create: `spikes/dot-mcp/Dockerfile` (node:20-slim, `npm ci`, `npm run build`, `node dist/index.js`)
- Create: `spikes/dot-mcp/README.md` (pasos de despliegue y de las pruebas T1–T4)

- [ ] **Step 1:** `npm run build` en `spikes/dot-mcp` — Expected: sin errores de TS.
- [ ] **Step 2: El dueño** crea en Railway un servicio nuevo desde el repo con root `spikes/dot-mcp`, un volumen montado en `/data`, y variables `SPIKE_PASSWORD`, `SPIKE_ADMIN_KEY`, `SPIKE_DATA_DIR=/data`, `PUBLIC_BASE_URL=<dominio del servicio>`. (Claude no crea cuentas ni escribe secretos.)
- [ ] **Step 3: Verificar** `curl <base>/.well-known/oauth-authorization-server` → JSON con `code_challenge_methods_supported: ["S256"]`; `curl -i <base>/mcp` → 401 con `resource_metadata`.
- [ ] **Step 4:** Probar con MCP Inspector (`npx @modelcontextprotocol/inspector`) el flujo OAuth y `hora_servidor`.
- [ ] **Step 5: Commit** `git add spikes/dot-mcp && git commit -m "spike(dot): despliegue"`

### Task 5: Pruebas T1–T4 con el dueño y decisión de la puerta

**Files:**
- Modify: `docs/superpowers/plans/2026-12-08-dot-fase-0-resultados.md`

- [ ] **Step 1: T1 (V2, V5):** el dueño agrega `<base>/mcp` como "custom MCP server" y lo crea como plugin; luego pide al dot "dime la hora del servidor de MiaPitza". Registrar del log: redirect URI exacto, cuál usó ChatGPT teniendo DCR y CIMD anunciados, hosts de `client_id`, `_meta` y headers del `tools/call`. **V2 pasa** solo si hay una llamada a `hora_servidor` en la ejecución programada de T4 (sin el dueño chateando), correlacionada por hora con la captura de la tarea del dot.
- [ ] **Step 2: T2 (V4):** pedir al dot que se suscriba a `prueba` y que en cada aviso repita `emitidoEn`; emitir 1 evento y medir latencia (`emitidoEn` vs hora de la notificación); luego ráfaga de 5; dejar la suscripción 2–3 días y revisar en el log si se renovó antes de `refreshBefore`.
- [ ] **Step 3: T3 (V6):** pedir "aprueba la solicitud 1". Registrar: ¿pidió confirmación el dot? ¿llegó `elicitation/create` o se usó el enlace? ¿se abrió y confirmó el enlace desde el celular?
- [ ] **Step 4: T4:** programar en el dot "cada noche a las 23:00 dime la hora del servidor en español"; revisar al día siguiente y anotar la cuota usada si ChatGPT la muestra.
- [ ] **Step 5: Puerta (spec §6):** escribir en el archivo de resultados la decisión: V1/V2/V3 fallan → plan B FCM; solo V4 falla → `novedades(desde)`; V6 falla → enlace firmado. Incluir los valores para listas blancas (redirect URI, hosts).
- [ ] **Step 6: Commit** `git commit -am "docs(dot): resultados y decisión de la fase 0"`

---

## Planes siguientes (se escriben tras la puerta, con los resultados reales)

Cada uno se escribe con esta misma skill cuando la puerta los habilite, porque sus interfaces dependen de V5 (librería OAuth) y V4/V6 (eventos y confirmación):

1. **Fase 1 — OAuth + lectura:** extraer `buildAuthContext` de `middlewares/auth.ts:69-159`; montaje en `app.ts` después de `helmet`/`cors`; modelos `OAuthClient`, `OAuthPreAuthorization`, `OAuthAuthorizationRequest`, `OAuthAuthorizationCode`, `OAuthToken`; pantalla Configuración → Asistente IA (Conectar/Revocar); las 8 tools de lectura con tabla tool→permiso; latido de salud del canal. Comprobar compatibilidad del router del SDK (Express 5) dentro del servidor Express 4.
2. **Fase 2 — Propuestas de decisión:** `DotDecisionProposal`, confirmación (elicitation o enlace), topes en `SETTINGS_REGISTRY`, idempotencia, bitácora.
3. **Fase 3 — Eventos o `novedades`:** `McpEventOutbox`, puntos de generación, detector de stock, horario de silencio, anti-SSRF completo.
4. **Fase 4 — Producción**, o en su lugar el **plan B FCM** si la puerta lo decide.
