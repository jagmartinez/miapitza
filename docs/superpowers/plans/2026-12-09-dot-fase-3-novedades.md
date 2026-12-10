# Plan de implementación: conector dot, Fase 3 (novedades y avisos)

> **Para agentes:** SUB-SKILL OBLIGATORIA: usar superpowers:subagent-driven-development (recomendado) o superpowers:executing-plans para ejecutar este plan tarea por tarea. Los pasos usan casillas (`- [ ]`) para el seguimiento.

**Goal:** MiaPitza registra en una bandeja propia lo que el dueño debe saber: solicitudes de RH nuevas, descuadres y anomalías de caja, stock bajo mínimo, clientes inconformes, caída del NPS y ocupación alta. El dot la lee con la tool `novedades`. Leer **no consume**: cada aviso se repite hasta que ese mismo usuario lo confirme con `confirmar_novedades` (ids entregados), hasta que vence o hasta agotar sus entregas. El ruido se controla en el servidor. El dueño programa en el dot una revisión periódica, y así los avisos llegan al celular.

**Architecture:** Hay dos formas de generar novedades:
- **Ganchos desacoplados.** Se disparan después del commit en los puntos de escritura que ya existen (horas extra, permisos, cierre de caja, encuestas). No se esperan y capturan todo.
- **Detectores periódicos.** Cubren lo que no tiene un punto de escritura único (stock, ocupación, caída del NPS, anomalías de caja) y hacen además un **barrido de respaldo** de los ganchos.

Las dos escriben en `DotNovedad`, deduplicada por `(companyId, dedupeKey)`. Los flancos de los detectores se reclaman en BD con compare-and-set, con número de episodio e histéresis. La entrega es **por usuario**: `DotNovedadEntrega` cuenta las entregas y guarda la confirmación de cada `(novedad, usuario)`. Todos los instantes salen del reloj de la BD (`UTC_TIMESTAMP(3)`). La tool filtra cada tipo con el gate de su tool de lectura equivalente, agrupa lo que pasa del tope y resuelve los nombres al leer, a través de `untrustedFields`.

**Tech Stack:** Node ≥20, Express 4.22, Prisma 5 (MySQL 8 / MariaDB 10.10), `@modelcontextprotocol/sdk@1.32.2` (fijo, `/mcp` sin estado), zod 4, Jest 30 + @swc/jest + supertest (servidor), React + Vitest (cliente).

**Spec:** `docs/superpowers/specs/2026-12-08-conector-dot-chatgpt-design.md`: §5.5 (eventos, plan B), §5.6 (salud del canal), §5.8, §6 Fase 3, §7 y §8.
- Se construye sobre la Fase 1 (`docs/superpowers/plans/2026-12-09-dot-fase-1-oauth-lectura.md`) y sobre la **Fase 2 revisada** (`docs/superpowers/plans/2026-12-09-dot-fase-2-decisiones.md`, commit `ebfa609`; sección "Interfaces exportadas para Fase 3"), que **se fusiona antes**.
- Rulings: `.superpowers/sdd/2026-12-09-dot-fase-3-novedades/progress.md` ("Revisión de refutadores" y los N-1..N-7 del re-check, `recheck.md`).
- **Sincronizado con el código real de Fase 2** (rama `feat/dot-conector`, HEAD `5ea41b7`). Si el plan de Fase 2 y el código no coinciden, manda el código. Nombres verificados:
  - `findActiveGrantOfCompany(companyId, now, db?)` en `dot-connector/repo.ts:410`, que ya excluye las familias vencidas;
  - `grantUsable` y `proposalUrl` en `dot-connector/proposals/repo.ts:74-79`;
  - `PROPOSALS_PATH` en `dot-connector/constants.ts:27`;
  - `DotMaintenanceResult` y `runDotMaintenance` en `dot-connector/maintenance.ts:46-70`;
  - `registerReadTools(server, defs, authInfo, emptyFallback = true)`, `registerDecisionTools`, `DecisionToolDef` y `DecisionDeps { cfg, now }` en `tools/registry.ts`;
  - `buildMcpServer(authInfo, tools, decisionTools, deps)` en `mcp-server.ts`;
  - `createDotConnector(cfg, deps: { now, tools, decisionTools })` en `index.ts:52`;
  - `DotAuthExtra.familyScopes` en `tokens.ts:47`;
  - `TipoAviso = 'REVOCADO_POR_SEGURIDAD' | 'CONEXION_VENCIDA' | 'INTENTOS_RECHAZADOS' | 'CONECTADO'` en `web-routes.ts:34`;
  - `withClock(ms)` y `totp(secret, epochMs)` en `tests/integration/dot-connector/helpers.ts:113-121`;
  - `MCP_INSTRUCTIONS` (417 caracteres);
  - sección `asistente-ia` y 5 claves `dot_*` en `settings-registry.ts:42,107-111`;
  - migración `20261210000000_dot_decision_proposals`.
- **Arreglos de Fase 2 en paralelo** (ayudante de auditoría `DOT_REVOKED`, confirmar y conciliar propuestas, visibilidad de la sección de settings con el flag apagado, pantalla de propuestas). Fase 3 no depende de ninguno salvo la visibilidad: las claves nuevas viven en la misma sección `asistente-ia` y se ocultan con el mismo mecanismo que ponga ese arreglo (M5 de la revisión final de Fase 2). Si ese arreglo añade una marca por clave en lugar de por sección, se pone también en las 11 claves de esta fase.
- Reportes: `.superpowers/sdd/2026-12-09-dot-fase-3-novedades/refuter-events.md` y `.superpowers/sdd/2026-12-09-dot-fase-2-decisiones/refuter-tenant.md` (I-2 a I-5 y menores de F3).

## Desviaciones y decisiones (vinculantes)

1. **Sin MCP Events push; se aplica el plan B de §5.5.** `/mcp` no tiene estado (SDK 1.32.2) y la extensión de eventos es un borrador sin probar con ChatGPT real.
   - No hay `McpEventSubscription`, trabajador de entrega, reintentos, firma Standard Webhooks ni secretos `whsec_`.
   - **Como no hay llamadas HTTP salientes, la firma de webhooks y la guarda anti-SSRF del callback no hacen falta en esta fase.** Ganchos y detectores solo escriben en BD, y las tools solo leen o marcan lectura. `net/safe-fetch.ts` e `ip-guard.ts` quedan solo para CIMD. Si algún día se añade push (FCM o Events), las guardas de §5.5 vuelven a ser obligatorias.
   - Como no hay suscripciones, no hay nada que cancelar al revocar (interfaz "Revocaciones" de Fase 2). El estado de entrega es por usuario y no por familia: no lo invalida una revocación y sobrevive a una reconexión del mismo usuario.
2. **Bandeja `DotNovedad`** en lugar de `McpEventOutbox`. Sin `status`, `attempts`, `nextAttemptAt` ni `lastError` (eran de la entrega push). Añade `urgente`, `agrupada`, `branchId`, `visibleDesde` y `venceEn`. Retención de 30 días.
3. **Ganchos después del commit, desacoplados y sin espera** (ruling Q5 revertida; refutador de eventos I4; tenant I-2 e I-3).
   - Cada función de la fachada devuelve `void` de forma síncrona. Todo su cuerpo va en `try/catch`, incluido el `require` diferido.
   - El trabajo real se agenda con `setImmediate` y se guarda en un conjunto de promesas pendientes, cada una con `.catch(logDot)`. Para las pruebas se exporta `esperarNovedadesPendientes()`.
   - **Concurrencia acotada (N-3).** Hay como máximo `GANCHOS_EN_VUELO_MAX` (5) en vuelo y una cola de `GANCHOS_COLA_MAX` (100). Lo que desborda se descarta con `logDot('novedad_descartada', { tipo })` y lo recupera el barrido.
   - **Apagado ordenado (N-3).** `esperarNovedadesPendientes(2000)` corre antes de `prisma.$disconnect()`.
   - Nunca va dentro de la transacción del negocio, ni dentro del `try/catch` de P2002 de encuestas.
   - La operación de negocio no espera nada. Una bandeja lenta o bloqueada no añade latencia y un fallo no cambia el resultado.
   - Lo que se pierda (caída del proceso o error) lo recupera el barrido de respaldo (Task 6). La excepción es el cierre rechazado a un cajero (ruling Q2: pérdida aceptada).
   - Cada gancho hace hasta 7 consultas en segundo plano: grant, zona, settings, conteo por hora e insert, más la sucursal en RH y caja.
4. **Solo se generan novedades para empresas con una conexión utilizable**, según `findActiveGrantOfCompany` y `grantUsable(g, now)` de Fase 2, que excluyen las familias vencidas (ruling Q4; tenant M-3).
5. **Leer no consume; confirmación explícita por ids entregados, por usuario** (ruling C1+C2). Sustituye al cursor por familia del borrador anterior.
   - `novedades` devuelve todo lo que ese usuario no ha cerrado: visible, no vencido y con entregas por debajo del tope.
   - Cada entrega suma en `DotNovedadEntrega (novedadId, userId)`, **pero solo si la anterior tiene más de `ENTREGA_INTERVALO_MIN_MS` (10 min)** (N-1). Así varias lecturas seguidas en el chat no agotan un aviso.
   - `confirmar_novedades({ ids })` cierra **solo** los ids que ya se entregaron a ese usuario y son de su empresa. No existe "todo hasta X".
   - Reentrega acotada: una novedad sin confirmar se repite hasta `venceEn` o hasta `MAX_ENTREGAS_URGENTE` (12) o `MAX_ENTREGAS_NORMAL` (3) entregas contadas. Al llegar al tope se cierra como `AGOTADA`, solo si `cerradaEn IS NULL` (N-7).
   - El límite real es `min(vigencia, tope × max(10 min, frecuencia de la tarea))`, y así lo dice la descripción del setting (N-4).
   - Dos ADMIN de la misma empresa tienen confirmaciones independientes.
   - **Límite aceptado y documentado:** el modelo puede confirmar sin haber notificado al dueño. La guía del dueño (sección final) y la descripción de `confirmar_novedades` lo prohíben, pero el servidor no lo puede verificar.
6. **Reloj único: la BD.** `dbNow()` = `SELECT UTC_TIMESTAMP(3)`. De ahí salen `visibleDesde`, el silencio, `venceEn`, los filtros de lectura, las entregas y los detectores. Como la lectura ya no avanza un cursor, una fila que se confirma tarde o que viene de una réplica con el reloj desfasado aparece en la siguiente lectura y no se pierde (refutador de eventos C2).
7. **Horario de silencio con horas enteras** (`dot_quiet_start_hour`, `dot_quiet_end_hour`). Cada tipo tiene una política: `siempre`, `retener` (`visibleDesde` = fin del silencio) o `descartar`.
8. **Ruido.** Hay cuatro mecanismos:
   - dedupe al escribir por `dedupeKey` con episodio;
   - tope por hora por `(empresa, tipo, sucursal)`: pasado `dot_alerts_max_per_type` en la última hora, la fila se guarda con `agrupada: true` (refutador de eventos I6);
   - al leer, cada tipo devuelve como máximo `dot_alerts_max_per_type` ítems detallados;
   - el resto va en `agrupadas`, con desglose por sucursal y, en stock, el total de productos.

   Las urgentes nunca se marcan `agrupada`.
9. **Anomalías de caja** (ruling Q1 enmendada):
   - `caja_turno_prolongado`: el turno lleva más de `dot_cash_shift_max_hours` (por defecto 14) y no es urgente;
   - `caja_efectivo_alto`: el efectivo esperado del turno abierto supera `dot_cash_high_amount`. Es un setting propio y **apagado por defecto (0)**, no urgente, y se calcula en lote. Ya no usa `cash.forcedDropAbove`.

   No hay otro concepto de "cajón" en el código.
10. **Episodios, compare-and-set e histéresis** (refutador de eventos I1-I3). Todo flanco de un detector (stock, ocupación) se reclama con `updateMany … where: { activo: false }`, y emite solo quien obtiene `count === 1`. La `dedupeKey` lleva el episodio, nunca el reloj de la réplica. Hay histéresis de salida, un mínimo de 4 h entre episodios del mismo producto y **un solo** recordatorio diario de stock crónico, también reclamado con compare-and-set.
11. **Las novedades de RH usan el gate de `ver_solicitud`** (`hr.workforce.read` + `isCompanyWide`) y llevan `enlace` a la lista de la app, `new URL(PROPOSALS_PATH, cfg.webAppUrl)` (Fase 2). Leer el aviso no garantiza poder decidir: hace falta `hr.workforce.approve` (tenant M-9). La descripción no promete acción.
12. **Primera lectura con "estado actual"** (refutador de eventos I7). Si el usuario no tiene `DotNovedadesLector` o su `leidoEn` es de hace más de 24 h, la respuesta añade `estadoActual`: conteos de pendientes de RH, turnos abiertos, turnos de hoy fuera de tolerancia y productos bajo mínimo, cada uno con su gate.
13. **Informe diario de ventas: no se añade nada.** `resumen_ventas` ya tiene `periodo: 'hoy'|'ayer'|'semana'|'mes'`, día operativo y desglose por sucursal. El informe nocturno es una tarea programada del dot que llama `resumen_ventas` con `periodo: 'hoy'` a las 23:00 (§5.8).
14. **Latido `CANAL_CAIDO`.** Sale si hay una conexión utilizable de más de 24 h y su usuario no ha llamado `novedades` en 24 h (`DotNovedadesLector.leidoEn`). Es un aviso de banner más `logDot`, sin correo (D-F1-1). Riesgo aceptado: si el dueño nunca abre MiaPitza, no lo ve (refutador de eventos M6).
15. **`confirmar_novedades` lleva `readOnlyHint: true`.** No cambia datos del restaurante: solo marca la lectura del propio usuario. Si se anotara como acción, las tareas programadas del dot podrían pedir confirmación (§3, "Custom Rules"). Va en el checklist de encendido.
16. **Sin el tipo `propuesta_cerrada`** (tenant M-8). El resultado de una propuesta se consulta con `estado_propuesta` (Fase 2). Queda fuera de alcance.

## Global Constraints

- **Flag apagado** (`DOT_CONNECTOR_ENABLED`):
  - los ganchos vuelven antes de cualquier `require`, consulta o escritura;
  - los detectores no arrancan;
  - las tools no existen.

  El flag se lee en cada llamada con `parseDotConnectorFlag(process.env.DOT_CONNECTOR_ENABLED) === true`.
- **Ningún gancho** cambia el resultado, el status, el mensaje, el objeto de error ni la latencia de la operación de negocio. Corren después del commit, sin `await` en el sitio de llamada, y nunca lanzan (ni síncrona ni asíncronamente). Sus errores van a `logDot('novedad_error', { tipo, error: nombre })`, sin datos del negocio.
- **`DotNovedad.datos` guarda solo ids, números y booleanos.** Los nombres se resuelven al leer con `where: { id, companyId }` y salen por `untrustedFields`. Nunca salen `comment`, `contactPhone`, `reason`, `notes` ni `decisionReason`.
- **Aislamiento.** `companyId` sale solo del token. Toda consulta de la bandeja, de las entregas y de las confirmaciones filtra por `companyId` y `userId` del contexto. `DotNovedad.branchId` no lleva FK; una sucursal ajena o borrada sale como `sucursal: null`.
- **`dedupeKey`.** Es `VarChar(191)` y única por `(companyId, dedupeKey)`. P2002 cuenta como éxito silencioso. Las claves de detector llevan episodio o fecha local, nunca el reloj de la réplica.
- **Tiempos.** Solo `dbNow()` (`UTC_TIMESTAMP(3)`). En pruebas, `fijarRelojNovedades` lo sustituye completo; es el único reloj de prueba de `novedades/` (sin `deps.now` en `emitirNovedad` ni en los detectores). Dos excepciones heredadas de Fase 2, que siguen con su propio `now` inyectado: `/status` (`buildDotWebRouter(handle, { now })`) y el mantenimiento (`clock()` de `startDotMaintenance`).
- **Retención.** Novedades (con sus entregas, en cascada) a los 30 días de `creadoEn`; estados de detector, a los 30 días de `actualizadoEn`. Se borra en lotes de 1000.
- **Migración propia:** `server/prisma/migrations/20261211000000_dot_novedades/`. Va después de `20261210000000_dot_decision_proposals` de Fase 2, y el SQL se genera con `prisma migrate diff` contra una copia del schema de `HEAD`. **Nunca** se corre `migrate dev`, `reset` ni `deploy` contra una BD que no termine en `_test`. No se alteran tablas de Fase 1 ni de Fase 2; solo se añaden back-relations en `Company`, `User` y `OAuthGrant` (si hiciera falta).
- **Settings.** Se añaden claves a la sección `asistente-ia` que **crea Fase 2** (`group: 'seguridad'`, descripción "Topes y avisos del asistente de ChatGPT."). No se vuelve a crear ni se cambia la descripción.
- **Compatibilidad de pruebas** (heredada de Fase 2):
  - las listas de tools se comprueban con `expect.arrayContaining`, nunca con conteos fijos. Excepción verificada: `oauth-e2e.integration.test.ts:329` todavía hace `toEqual(TOOL_NAMES)` y Task 7 lo cambia;
  - `runDotMaintenance` se comprueba con `toMatchObject`;
  - orden real de los avisos tras Fase 3: `REVOCADO_POR_SEGURIDAD`, `CONEXION_VENCIDA`, `CANAL_CAIDO`, `INTENTOS_RECHAZADOS`, `CONECTADO`.
- **Reloj en pruebas.** `withClock` solo fija `Date.now` y no sirve para `dbNow()`. Las pruebas usan `fijarRelojNovedades(fn | null)` (Task 1). Con timers falsos: `jest.useFakeTimers({ doNotFake: ['setImmediate'] })`, para no colgar los ganchos (N-3).
- **Detectores en proceso**, con el patrón de `startDotMaintenance`: tick de 5 min, `unref`, sin solapar ciclos y con una primera corrida diferida 60 s tras cada arranque (documentado). Un detector corre si `now - ultima ≥ cadaMs - 5 s`. Con varias réplicas, el compare-and-set y las claves por episodio evitan duplicados.
- **Tools.** `novedades` y `confirmar_novedades` usan el wrapper de `registerReadTools` sin modificarlo (`readOnlyHint: true`, `openWorldHint: false`, `datosA`, `AuditLog` `DOT_TOOL_READ`, presupuesto de 8 s, scope `dot:read`).
- **Pruebas.** Unitarias en `server/src/tests/unit/dot-connector/**`, con `jest.spyOn(prisma.x, 'm')` dentro de `beforeEach` o del `it`. Integración en `server/src/tests/integration/dot-connector/**` con `npm run test:integration` (BD `_test` desechable). El aislamiento se prueba con **dos empresas con conexión activa**.
- Copy en español; textos exactos donde el plan los da.

## Review Focus

1. **Un aviso urgente que se lee en una conversación y no se confirma** debe volver a salir en la tarea programada siguiente y no perderse. Prueba en Task 7: `leer sin confirmar → la siguiente lectura lo repite; confirmado → no`.
2. **La bandeja tarda 5 s o lanza** durante `OvertimeService.create`, `LeaveRequestService.submit`, `closeShiftWithArqueo` y `SurveyService.submit`. La operación responde sin esperar, con el mismo valor y, en el cierre rechazado, la misma instancia de `CashError`. Pruebas en Task 3 y Task 4.
3. **Dos réplicas corren el mismo detector a la vez,** o una existencia oscila alrededor del mínimo. Se espera una sola novedad por episodio y ninguna por oscilación dentro de la banda. Pruebas en Task 5 y Task 6: `dos correrDetectores concurrentes → una novedad`.
4. **El silencio cruza la medianoche en la zona de la empresa,** e inicio igual a fin lo desactiva. Prueba en Task 2: `tabla de silencio`.
5. **Un ADMIN pierde `hr.workforce.read`.** Deja de recibir las de RH sin que se pierdan: vuelven si recupera el permiso antes de que venzan. Prueba en Task 7.

---

### Task 1: Persistencia (modelos, migración, reloj de BD, repositorio, settings) — *juicio en el modelo; SQL mecánico*

**Files:**
- Modify: `server/prisma/schema.prisma` (4 modelos nuevos y back-relations en `Company` y `User`)
- Create: `server/prisma/migrations/20261211000000_dot_novedades/migration.sql`
- Create: `server/src/dot-connector/novedades/constantes.ts`, `server/src/dot-connector/novedades/repo.ts`
- Modify: `server/src/constants/settings-registry.ts` (claves en la sección `asistente-ia` de Fase 2)
- Test: `server/src/tests/unit/dot-connector/novedades-settings.test.ts`, `server/src/tests/integration/dot-connector/novedades-repo.integration.test.ts`

**Interfaces:**
- Produces:
  - Modelos Prisma (todos los `DateTime` son `@db.DateTime(3)`):
    - `DotNovedad { id Int @id @default(autoincrement()), companyId Int, tipo String @db.VarChar(40), branchId Int?, datos Json, dedupeKey String @db.VarChar(191), urgente Boolean, agrupada Boolean @default(false), creadoEn DateTime, visibleDesde DateTime, venceEn DateTime?; company Company @relation(onDelete: Cascade); entregas DotNovedadEntrega[]; @@unique([companyId, dedupeKey]); @@index([companyId, visibleDesde, id]); @@index([companyId, tipo, branchId, creadoEn]); @@index([creadoEn]) }`. `creadoEn` se escribe con `dbNow()`, no con `@default(now())`.
    - `DotNovedadEntrega { novedadId Int, userId Int, companyId Int, entregas Int @default(0), primeraEn DateTime, ultimaEn DateTime, cerradaEn DateTime?, cierre String? @db.VarChar(12) /* 'CONFIRMADA' | 'AGOTADA' */; novedad DotNovedad @relation(onDelete: Cascade); user User @relation(onDelete: Cascade); @@id([novedadId, userId]); @@index([userId, cerradaEn]) }`
    - `DotDetectorEstado { id Int @id @default(autoincrement()), companyId Int, clave String @db.VarChar(191), activo Boolean @default(false), episodio Int @default(0), fecha String? @db.Char(10), cambioEn DateTime?, valor Json?, actualizadoEn DateTime @updatedAt; company Company @relation(onDelete: Cascade); @@unique([companyId, clave]); @@index([actualizadoEn]) }`
    - `DotNovedadesLector { userId Int @id, companyId Int, leidoEn DateTime, confirmadoEn DateTime?; user User @relation(onDelete: Cascade); company Company @relation(onDelete: Cascade); @@index([companyId, leidoEn]) }`
  - `constantes.ts`:

    | Constante | Valor |
    |---|---|
    | `DETECTOR_TICK_MS` | 300_000 |
    | `DETECTOR_PRIMERA_MS` | 60_000 |
    | `CADENCIA_TOLERANCIA_MS` | 5000 |
    | `BARRIDO_EVERY_MS` | 300_000 |
    | `OCUPACION_EVERY_MS` | 300_000 |
    | `STOCK_EVERY_MS` | 900_000 |
    | `CAJA_EVERY_MS` | 900_000 |
    | `NPS_EVERY_MS` | 3_600_000 |
    | `BARRIDO_VENTANA_MS` | 7_200_000 |
    | `RETENCION_MS` | 2_592_000_000 |
    | `PURGA_LOTE` | 1000 |
    | `CANAL_CAIDO_MS` | 86_400_000 |
    | `ESTADO_ACTUAL_MS` | 86_400_000 |
    | `NOVEDADES_DEFAULT` | 25 |
    | `NOVEDADES_MAX` | 50 |
    | `MAX_ENTREGAS_URGENTE` | 12 |
    | `MAX_ENTREGAS_NORMAL` | 3 |
    | `ENTREGA_INTERVALO_MIN_MS` | 600_000 |
    | `GANCHOS_EN_VUELO_MAX` | 5 |
    | `GANCHOS_COLA_MAX` | 100 |
    | `GANCHOS_APAGADO_MS` | 2000 |
    | `OCUPACION_HISTERESIS` | 10 |
    | `STOCK_HISTERESIS_PCT` | 10 |
    | `STOCK_EPISODIO_MIN_MS` | 14_400_000 |
    | `STOCK_MAX_ITEMS` | 20 |
    | `NPS_VENTANA_DIAS` | 7 |
    | `AGRUPADAS_MAX_IDS` | 50 |

  - `repo.ts`. Todas las funciones aceptan `db = prisma` al final.

    | Función | Contrato |
    |---|---|
    | `dbNow(db?): Promise<Date>` | `$queryRaw\`SELECT UTC_TIMESTAMP(3) AS n\``; si hay reloj de prueba, lo devuelve sin consultar |
    | `fijarRelojNovedades(fn: (() => Date) \| null): void` | solo para pruebas; `withClock` de `helpers.ts` no afecta a `dbNow` |
    | `insertNovedad(row: NovedadNueva, db?): Promise<'creada' \| 'duplicada'>` | `create`; P2002 → `'duplicada'`; los demás errores se relanzan |
    | `contarRecientes(companyId, tipo, branchId: number \| null, desde): Promise<number>` | `count` por `(companyId, tipo, branchId, creadoEn ≥ desde)` |
    | `pendientesDeUsuario(companyId, userId, now, limite, tipos: TipoNovedad[]): Promise<{ filas: DotNovedad[]; hayMas: boolean }>` | `where: { companyId, tipo: { in: tipos }, visibleDesde: { lte: now }, OR: [{ venceEn: null }, { venceEn: { gt: now } }], entregas: { none: { userId, cerradaEn: { not: null } } } }`, `orderBy: [{ urgente: 'desc' }, { visibleDesde: 'asc' }, { id: 'asc' }]`, `take: limite + 1` |
    | `registrarEntregas(companyId, userId, filas: { id: number; urgente: boolean }[], now)` | Recibe **solo los ids devueltos** en la respuesta (N-6). En una transacción: (0) `findMany` de las filas existentes `(userId, novedadId in ids)`. (1) Para las que faltan, `createMany(skipDuplicates)` con `entregas: 1, primeraEn: now, ultimaEn: now`. (2) Para las existentes, `updateMany({ where: { userId, novedadId: { in: existentes }, cerradaEn: null, ultimaEn: { lt: now - ENTREGA_INTERVALO_MIN_MS } }, data: { entregas: { increment: 1 }, ultimaEn: now } })` (N-1). Si una lectura concurrente creó la fila entre (0) y (1), `skipDuplicates` la deja con 1 entrega, que es lo correcto. (3) Cierra como `AGOTADA` con `updateMany({ where: { …, cerradaEn: null, entregas: { gte: tope } } })`, una llamada por tope (urgentes y normales) (N-7). |
    | `confirmarEntregas(companyId, userId, ids: number[], now): Promise<{ confirmadas: number; ignoradas: number }>` | `updateMany({ where: { userId, companyId, novedadId: { in: ids }, cerradaEn: null }, data: { cerradaEn: now, cierre: 'CONFIRMADA' } })`. Los ids no entregados, ajenos o ya cerrados cuentan como ignorados. |
    | `tocarLector(userId, companyId, now, campo: 'leidoEn' \| 'confirmadoEn')` / `leerLector(userId)` / `ultimaLecturaDeUsuario(userId)` | upsert de `DotNovedadesLector` |
    | `asegurarEstado(companyId, claves: string[])` | `createMany(skipDuplicates)` con `activo: false` |
    | `reclamarFlanco(companyId, clave, now, opts?: { cambioAntesDe?: Date; fecha?: string }): Promise<{ episodio: number; cambioEnAnterior: Date \| null; fechaAnterior: string \| null } \| null>` | Lee la fila (`cambioEn`, `fecha`). Luego `updateMany({ where: { companyId, clave, activo: false, episodio: <leído>, ...(cambioAntesDe ? { OR: [{ cambioEn: null }, { cambioEn: { lt } }] } : {}) }, data: { activo: true, episodio: { increment: 1 }, cambioEn: now, ...(fecha ? { fecha } : {}) } })`. Si `count === 1`, devuelve el episodio nuevo con los valores previos, que necesita `devolverFlanco`; si no, `null` |
    | `activarSinEpisodio(companyId, clave, now, cambioDesde: Date)` | `updateMany({ where: { companyId, clave, activo: false, cambioEn: { gte: cambioDesde } } → activo: true })`, sin tocar el episodio ni `cambioEn` (reactivación dentro de las 4 h). No activa un estado devuelto por `devolverFlanco` con `cambioEn` viejo o `null` |
    | `soltarFlanco(companyId, clave, now): Promise<boolean>` | `updateMany where activo:true → activo:false, cambioEn: now` |
    | `devolverFlanco(companyId, clave, episodio: number, cambioEnAnterior: Date \| null, fechaAnterior: string \| null): Promise<boolean>` | Compensación tras un error de emisión (N-2): `updateMany({ where: { companyId, clave, activo: true, episodio }, data: { activo: false, episodio: episodio - 1, cambioEn: cambioEnAnterior, fecha: fechaAnterior } })`. Así la siguiente corrida vuelve a reclamar el mismo episodio con la misma clave, sin chocar con la ventana de 4 h. |
    | `reclamarRecordatorio(companyId, clave, hoy): Promise<boolean>` | `updateMany({ where: { companyId, clave, activo: true, OR: [{ fecha: null }, { fecha: { not: hoy } }] }, data: { fecha: hoy } })`; `count === 1` |
    | `listarEstados(companyId, prefijo): Promise<DotDetectorEstado[]>` | `clave: { startsWith: prefijo }` |
    | `leerEstado`/`avanzarEpisodioHasta(companyId, clave, valor: number)` | `updateMany where episodio < valor → episodio = valor` (avance monótono; lo usa el barrido de encuestas como `ultimoId`) |
    | `empresasConConexion(now): Promise<number[]>` | `companyId` distintos de `OAuthGrant` con el mismo `where` que `findActiveGrantOfCompany` (`repo.ts:410`): `revokedAt: null` y (`familyExpiresAt: null` o `> now`) |
    | `purgarNovedades(now): Promise<number>` | por lotes de `PURGA_LOTE`: ids de `DotNovedad.creadoEn < now - RETENCION_MS` → `deleteMany({ id: { in } })` (las entregas caen en cascada) y lo mismo con `DotDetectorEstado.actualizadoEn` |

    `NovedadNueva = { companyId; tipo: TipoNovedad; branchId: number | null; datos: Record<string, number | boolean | null | number[] | Array<Record<string, number>>>; dedupeKey; urgente; agrupada; creadoEn; visibleDesde; venceEn: Date | null }`.
  - Settings, añadidos a la sección `asistente-ia` (`group: 'seguridad'`, `type: 'integer'`). **Visibilidad con el flag apagado:** en `5ea41b7` la sección se ve siempre (M5 de la revisión final de Fase 2), y la ola de arreglos en paralelo la oculta. Antes de empezar, el implementador mira `git log 5ea41b7.. -- server/src/constants/settings-registry.ts client/src/pages/settings/SettingsPage.tsx`. Si el arreglo oculta la **sección**, las 11 claves quedan ocultas sin hacer nada. Si marca **cada clave**, se pone la misma marca en las 11 y se añade una prueba. Si aún no ha llegado, no se inventa un mecanismo propio y se anota en el informe de la tarea:

    | Clave | Default | min–max | branchable | Etiqueta / descripción |
    |---|---|---|---|---|
    | `dot_quiet_start_hour` | 23 | 0–23 | no | "Inicio del silencio" / "Hora local desde la que los avisos no urgentes esperan. Igual al fin = sin silencio." |
    | `dot_quiet_end_hour` | 7 | 0–23 | no | "Fin del silencio" / "Hora local a la que salen los avisos retenidos." |
    | `dot_alerts_max_per_type` | 3 | 1–20 | no | "Avisos por tipo" / "Máximo de avisos detallados por tipo y sucursal por hora y por revisión; los demás se resumen." |
    | `dot_alert_expiry_hours` | 24 | 1–168 | no | "Vigencia de un aviso" / "Horas que un aviso sin confirmar se sigue repitiendo. Deja de repetirse antes si agota sus entregas: 12 los urgentes y 3 los demás, una por revisión y con al menos 10 min entre revisiones." (N-4) |
    | `dot_occupancy_alert_expiry_minutes` | 120 | 30–1440 | no | "Vigencia del aviso de ocupación" / "Al menos el doble de la frecuencia de revisión del asistente." |
    | `dot_nps_low_score` | 6 | 0–9 | no | "Calificación de cliente inconforme" / "Una encuesta con NPS igual o menor genera aviso." |
    | `dot_nps_drop_points` | 15 | 0–200 | no | "Caída de NPS que avisa" / "Puntos de caída de 7 días contra los 7 anteriores. 0 = apagado." |
    | `dot_nps_min_responses` | 10 | 1–1000 | no | "Respuestas mínimas para comparar NPS" / "En cada periodo." |
    | `dot_occupancy_high_pct` | 90 | 0–100 | sí | "Ocupación alta" / "Porcentaje de mesas ocupadas que genera aviso. 0 = apagado." (`suffix: '%'`) |
    | `dot_cash_shift_max_hours` | 14 | 0–72 | sí | "Turno de caja prolongado" / "Horas abierto que generan aviso. 0 = apagado." (`suffix: 'h'`) |
    | `dot_cash_high_amount` | 0 | 0–100000000 | sí | "Efectivo alto en caja" / "Efectivo esperado en un turno abierto que genera aviso. 0 = apagado." |

- [ ] **Step 1: Escribir las pruebas que fallan**

`novedades-settings.test.ts`:
- `las 11 claves existen en la sección asistente-ia con sus defaults` (`getNumber` con filas vacías).
- `la sección asistente-ia sigue apareciendo una sola vez`.

`novedades-repo.integration.test.ts` (empresas A y B, **las dos** con grant activo; usuarios U1 y U2 ADMIN de A):
- `insertNovedad duplicada → 'duplicada'; la misma clave en A y B → dos filas`.
- `pendientesDeUsuario: urgentes primero, luego (visibleDesde, id); excluye vencidas, futuras, tipos fuera de la lista y cerradas por ese usuario`.
- `confirmación de U1 no afecta a U2`.
- `confirmarEntregas ignora ids no entregados, de B o ya cerrados`.
- `registrarEntregas: 3 entregas de una normal separadas por 11 min la cierran AGOTADA; una urgente sigue hasta la 12ª`.
- `registrarEntregas: dos lecturas separadas por 2 min cuentan una sola entrega` (N-1).
- `registrarEntregas no pisa una CONFIRMADA concurrente`: se confirma y luego se registra la entrega que llega al tope; la fila queda `CONFIRMADA` (N-7).
- `devolverFlanco restaura episodio, cambioEn y fecha previos; un reclamarFlanco posterior con la ventana de 4 h vuelve a dar el mismo episodio` (N-2).
- `devolverFlanco con otro episodio → false y sin cambios`.
- `activarSinEpisodio no activa un estado con cambioEn anterior a cambioDesde` (carrera de réplicas con `devolverFlanco`).
- `fijarRelojNovedades: dbNow devuelve el reloj fijado y null restaura la BD`.
- `pendientesDeUsuario de A nunca devuelve filas de B`.
- `reclamarFlanco concurrente (Promise.all de 2) → exactamente un episodio`.
- `reclamarFlanco con cambioAntesDe dentro de las 4 h → null`.
- `reclamarRecordatorio dos veces el mismo día → true y luego false`.
- `avanzarEpisodioHasta no retrocede`.
- `dbNow devuelve UTC` (comparado con `Date.now()` ± 5 s).
- `empresasConConexion excluye las revocadas y las de familyExpiresAt vencido`.
- `purgarNovedades borra por lotes lo de más de 30 días con sus entregas`.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs src/tests/unit/dot-connector/novedades-settings` → FAIL.
- [ ] **Step 3: Implementar.**
  1. Escribir los modelos.
  2. `git show HEAD:server/prisma/schema.prisma` al scratchpad; `npx prisma migrate diff --from-schema-datamodel <copia> --to-schema-datamodel prisma/schema.prisma --script > prisma/migrations/20261211000000_dot_novedades/migration.sql`. Revisar que solo cree las 4 tablas, sus índices y sus FKs.
  3. `npx prisma generate`.
- [ ] **Step 4:** `cd server && npx jest --config jest.unit.config.cjs src/tests/unit/dot-connector/novedades-settings && npm run typecheck` → PASS; `cd server && npm run test:integration -- src/tests/integration/dot-connector/novedades-repo` → `verify-restored-database` sin drift y suite PASS.
- [ ] **Step 5: Commit** — `feat(dot): bandeja de novedades con entregas por usuario, estado de detectores y settings de avisos`

---

### Task 2: Catálogo, silencio, `emitirNovedad` y fachada desacoplada — *juicio*

**Files:**
- Create: `server/src/dot-connector/novedades/catalogo.ts`, `silencio.ts`, `emit.ts`, `ganchos.ts`
- Modify: `server/src/index.ts` (espera acotada antes de `$disconnect`, ver "Apagado"). Task 5 toca el mismo archivo para los detectores.
- Test: `server/src/tests/unit/dot-connector/novedades-silencio.test.ts`, `novedades-emit.test.ts`

**Interfaces:**
- Consumes: Task 1, `findActiveGrantOfCompany` (excluye vencidas, Fase 2), `parseDotConnectorFlag`, `SettingsScopeService.getNumber`, `SettingService.getTimezone`, `getZonedParts`, `logDot`.
- Produces:
```ts
// catalogo.ts
export type TipoNovedad = 'solicitud_rh_nueva' | 'caja_descuadrada' | 'caja_efectivo_alto' | 'caja_turno_prolongado'
  | 'stock_critico' | 'cliente_inconforme' | 'nps_en_baja' | 'ocupacion_alta';
export type PoliticaSilencio = 'siempre' | 'retener' | 'descartar';
export interface DefTipo { tipo: TipoNovedad; titulo: string; urgente: boolean; silencio: PoliticaSilencio; vence: 'general' | 'ocupacion'; tool: string }
export const CATALOGO: Record<TipoNovedad, DefTipo>;
// silencio.ts
export function enSilencio(now: Date, tz: string, inicio: number, fin: number): boolean;
export function finDelSilencio(now: Date, tz: string, inicio: number, fin: number): Date;
// emit.ts (solo se carga con el flag encendido)
export async function emitirNovedad(e: { companyId: number; tipo: TipoNovedad; branchId: number | null; datos: NovedadNueva['datos']; dedupeKey: string }): Promise<'creada' | 'duplicada' | 'omitida' | 'error'>;
export async function emitirSolicitudRh(companyId: number, tipo: 'HORAS_EXTRA' | 'PERMISO', id: number): Promise<void>;
export async function emitirCajaDescuadrada(companyId: number, turnoId: number, d: { diferencia: number; tolerancia: number; forzado: boolean }): Promise<void>;
export async function emitirClienteInconforme(companyId: number, encuestaId: number, branchId: number, nps: number): Promise<void>;
// ganchos.ts (fachada; solo importa ../flag, ../log y ./constantes, que no tiene imports)
export const dotNovedades: {
  solicitudRh(companyId: number, tipo: 'HORAS_EXTRA' | 'PERMISO', id: number): void;
  cajaDescuadrada(companyId: number, turnoId: number, d: { diferencia: number; tolerancia: number; forzado: boolean }): void;
  clienteInconforme(companyId: number, encuestaId: number, branchId: number, nps: number): void;
};
export function llamarSinFallo(fn: () => void): void;   // try/catch de una línea para los sitios de llamada
export function esperarNovedadesPendientes(topeMs?: number): Promise<void>; // sin tope: hasta vaciar en vuelo y cola
export const claveRh: (tipo: 'HORAS_EXTRA' | 'PERMISO', id: number) => string;               // rh:<tipo>:<id>
export const claveCaja: (turnoId: number, motivo: 'FORZADO' | 'RECHAZADO' | 'PROLONGADO') => string; // caja:<id>:<motivo>
export const claveEncuesta: (id: number) => string;                                            // nps:resp:<id>
```

**`CATALOGO`** (títulos exactos):

| tipo | titulo | urgente | silencio | vence | tool (gate) |
|---|---|---|---|---|---|
| `solicitud_rh_nueva` | "Solicitud de RH nueva" | sí | siempre | general | `ver_solicitud` |
| `caja_descuadrada` | "Caja descuadrada" | sí | siempre | general | `estado_cajas` |
| `caja_efectivo_alto` | "Mucho efectivo en caja" | no | retener | general | `estado_cajas` |
| `caja_turno_prolongado` | "Turno de caja abierto demasiado tiempo" | no | retener | general | `estado_cajas` |
| `stock_critico` | "Productos bajo el mínimo" | no | retener | general | `alertas_inventario` |
| `cliente_inconforme` | "Cliente inconforme" | no | retener | general | `resumen_nps` |
| `nps_en_baja` | "El NPS bajó" | no | retener | general | `resumen_nps` |
| `ocupacion_alta` | "Ocupación alta" | no | descartar | ocupacion | `ocupacion` |

**Reglas de `emitirNovedad`.** Nunca lanza.
1. `now = await dbNow()`. En pruebas manda `fijarRelojNovedades`; no hay `deps.now`.
2. Sin `findActiveGrantOfCompany(companyId)` utilizable → `'omitida'`.
3. Lee `tz`, `inicio`, `fin`, `max = dot_alerts_max_per_type` y la vigencia (`dot_alert_expiry_hours` o `dot_occupancy_alert_expiry_minutes`).
4. Visibilidad:
   - `siempre` → `now`;
   - `retener` → `enSilencio` ? `finDelSilencio` : `now`;
   - `descartar` en silencio → `'omitida'`.
5. `venceEn = visibleDesde + vigencia`. La vigencia cuenta desde que la novedad es visible, no desde que se creó.
6. Si no es urgente y `contarRecientes(companyId, tipo, branchId, now - 1 h) ≥ max`, se guarda con `agrupada: true`.
7. `insertNovedad({ …, creadoEn: now })`.
8. Cualquier error → `logDot('novedad_error', { tipo, error: nombre })` y `'error'`.

**Funciones `emitir*`** (en `emit.ts`; consultas siempre con `where: { id, companyId }`; si la entidad no existe, no emiten nada):
- `emitirSolicitudRh`. La sucursal sale con la regla de `listar_pendientes`: horas extra → `dailySummary.branchId ?? user.branchId`; permiso → `leaveRequest.branchId`. `datos: { id, permiso: tipo === 'PERMISO' }`.
- `emitirCajaDescuadrada`. La sucursal sale de `cashShift.cashRegister.branchId`. `datos: { turnoId, diferencia, tolerancia, forzado }` y clave `claveCaja(id, forzado ? 'FORZADO' : 'RECHAZADO')`.
- `emitirClienteInconforme`. Solo si `nps ≤ dot_nps_low_score`. `datos: { encuestaId, nps }`.

**`ganchos.ts`.** Cada función:
1. `try {`;
2. si el flag no está encendido → `return`;
3. arma `trabajo = () => (require('./emit') as typeof import('./emit')).emitirX(...)` y llama `encolar(tipo, trabajo)`;
4. `} catch (e) { logDot('novedad_error', …) }`.

**`encolar` (N-3).** Es privada.
- Si `enVuelo.size < GANCHOS_EN_VUELO_MAX`, arranca el trabajo: `const p = new Promise<void>(r => setImmediate(r)).then(trabajo)`, `enVuelo.add(p)` y `p.catch(e => logDot('novedad_error', …)).finally(() => { enVuelo.delete(p); arrancarSiguiente(); })`.
- Si no, y `cola.length < GANCHOS_COLA_MAX`, lo encola.
- Si no, `logDot('novedad_descartada', { tipo })` y nada más. El barrido de Task 6 recupera RH, cierres forzados y encuestas. Los rechazos de caja al cajero no tienen barrido: pérdida aceptada en un desborde.

Nunca devuelve la promesa. `esperarNovedadesPendientes(topeMs?)` espera hasta que `enVuelo` y `cola` quedan vacíos (`Promise.allSettled` en bucle). Con `topeMs` corre en `Promise.race` contra un `setTimeout(topeMs).unref()` y vuelve sin lanzar.

**Apagado (N-3).** En `server/src/index.ts` (`shutdown`, :134-144, y la salida por error de :76-78), antes de `prisma.$disconnect()`: `await (require('./dot-connector/novedades/ganchos') as typeof import('./dot-connector/novedades/ganchos')).esperarNovedadesPendientes(GANCHOS_APAGADO_MS)`. `ganchos.ts` solo importa `../flag`, `../log` y `./constantes`, así que cargarlo con el flag apagado es inerte (Task 9 lo comprueba).

- [ ] **Step 1: Escribir las pruebas que fallan**

`novedades-silencio.test.ts`, `tabla de silencio` (`America/Managua` = UTC−6):

| Hora local | inicio–fin | `enSilencio` | `finDelSilencio` |
|---|---|---|---|
| 23:30 | 23–7 | true | 07:00 del día siguiente (13:00Z) |
| 06:59 | 23–7 | true | 07:00 de ese mismo día |
| 07:00 | 23–7 | false | — |
| 22:59 | 23–7 | false | — |
| 03:00 | 1–5 | true | — |
| 06:00 | 1–5 | false | — |
| cualquier hora | 7–7 | false | — |

- `tz inválida → UTC sin lanzar`.

`novedades-emit.test.ts`:
- `flag apagado: los tres ganchos devuelven undefined, no llaman prisma y no requieren ./emit`. Con `jest.isolateModules` y `jest.doMock('…/novedades/emit', () => { throw new Error('no') })`.
- `el gancho devuelve antes de que empiece el trabajo`: espía en `emitirSolicitudRh` sin llamar todavía al volver; llamado tras `esperarNovedadesPendientes()`.
- `concurrencia (N-3)`: con `emitirX` bloqueado en una promesa abierta, 110 ganchos dejan 5 en vuelo y 100 en cola; los 5 restantes salen con `logDot('novedad_descartada')`. Al liberar, se procesan los 105.
- `esperarNovedadesPendientes(50)` con un trabajo colgado → resuelve en ≤ 100 ms sin lanzar.
- Las pruebas con timers falsos usan `jest.useFakeTimers({ doNotFake: ['setImmediate'] })`.
- `require('./emit') que lanza síncronamente → el gancho no lanza y queda logDot`.
- `emitirX que rechaza → no hay rechazo sin manejar` (espía en `process.on('unhandledRejection')`).
- `sin conexión utilizable (familyExpiresAt pasado) → 'omitida'`.
- `retener en silencio → visibleDesde = fin del silencio y venceEn = visibleDesde + 24 h`.
- `siempre en silencio → visibleDesde = now`.
- `descartar en silencio → 'omitida'`.
- `ocupacion_alta → venceEn = visibleDesde + 120 min`.
- `cuarta cliente_inconforme de la misma sucursal en la hora → agrupada; la primera de otra sucursal → no; caja_descuadrada nunca`.
- `P2002 → 'duplicada'`; `create lanza → 'error' con logDot sin datos del negocio`.
- `clienteInconforme con nps 7 y umbral 6 → sin insert`.
- `emitirSolicitudRh con id de otra empresa → no inserta nada`.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/novedades-silencio dot-connector/novedades-emit` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** el mismo comando → PASS; `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** — `feat(dot): catálogo de novedades, silencio y ganchos desacoplados inertes con el flag apagado`

---

### Task 3: Ganchos de RH y encuestas — *juicio (no cambiar el negocio)*

**Files:**
- Modify: `server/src/services/hr-workforce.service.ts`:
  - `OvertimeService.create` (:1433-1495): `const value = await idempotent({...}); llamarSinFallo(() => dotNovedades.solicitudRh(companyId, 'HORAS_EXTRA', value.id)); return value;` (`overtimeApi` :245 expone `id`).
  - `LeaveRequestService.submit` (:1866-1888): `const result = await prisma.$transaction(...); llamarSinFallo(() => dotNovedades.solicitudRh(companyId, 'PERMISO', id)); return result;`.
- Modify: `server/src/services/survey.service.ts:362-389` (`submit`), reestructurado. `let creada: { id: number } | null = null;` y dentro del `try` solo `creada = await prisma.surveyResponse.create(...)`. El `catch` de P2002 queda igual y devuelve `created: false`. **Después** del bloque `try/catch`: `llamarSinFallo(() => dotNovedades.clienteInconforme(actor.companyId, creada.id, order.branchId, input.nps)); return { id: creada.id, orderId: order.id, created: true };`. Ningún gancho queda dentro del `try` (tenant I-3).
- Test: `server/src/tests/unit/dot-connector/ganchos-rh-encuestas.test.ts`, `server/src/tests/integration/dot-connector/ganchos-rh-encuestas.integration.test.ts`

**Interfaces:**
- Consumes: `dotNovedades`, `llamarSinFallo`, `esperarNovedadesPendientes` (Task 2).

- [ ] **Step 1: Escribir las pruebas que fallan**

Unitarias (`dotNovedades.*` espiados):
- `OvertimeService.create llama solicitudRh(companyId, 'HORAS_EXTRA', id) después de idempotent`.
- `si solicitudRh lanza síncronamente (mockImplementation(() => { throw })), create devuelve el mismo valor`.
- `LeaveRequestService.submit llama solicitudRh(companyId, 'PERMISO', id)`.
- `SurveyService.submit: el gancho lanza un PrismaClientKnownRequestError P2002 → sigue devolviendo created:true` (el gancho ya no está dentro del `catch` de P2002).
- `SurveyService.submit con created=false no llama clienteInconforme`.

Integración (BD real, A y B **con conexión**, flag encendido en el `it`, `await esperarNovedadesPendientes()` antes de comprobar):
- `horas extra en A → una solicitud_rh_nueva de A { id, permiso: false } sin texto; ninguna en B`.
- `replay idempotente no duplica`.
- `permiso enviado → solicitud_rh_nueva con permiso: true y branchId del permiso`.
- `encuesta nps 3 → cliente_inconforme; nps 8 → nada`.
- `encuesta con createdAt atrasado → creadoEn y visibleDesde del reloj de BD`.
- `flag apagado → sin filas y mismo resultado`.
- `bandeja lenta`: `jest.spyOn(prisma.dotNovedad, 'create')` con una promesa que se resuelve a los 5 s. `OvertimeService.create`, `submit` y `SurveyService.submit` resuelven en menos de 1 s, medido con `performance.now()`.
- `bandeja rota` (`create` rechaza) → mismos valores y datos guardados.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/ganchos-rh-encuestas` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** el comando unitario → PASS; `cd server && npm run test:integration -- src/tests/integration/dot-connector/ganchos-rh-encuestas` → PASS; `cd server && npx jest --config jest.unit.config.cjs hr-workforce survey` → PASS sin tocar las pruebas existentes.
- [ ] **Step 5: Commit** — `feat(dot): novedades de RH y clientes inconformes, desacopladas del commit`

---

### Task 4: Ganchos del cierre de caja (forzado y rechazado) — *juicio (el error debe salir intacto)*

**Files:**
- Modify: `server/src/services/cash-arqueo.service.ts:322-462` (`closeShiftWithArqueo`)
- Test: `server/src/tests/unit/dot-connector/ganchos-caja.test.ts`, `server/src/tests/integration/dot-connector/ganchos-caja.integration.test.ts`

**Interfaces:**
- Consumes: `dotNovedades.cajaDescuadrada`, `llamarSinFallo` (Task 2).

Reglas:
- **Forzado.** `const updatedShift = await prisma.$transaction(...)`. Si `updatedShift.forceClosed === true`: `llamarSinFallo(() => dotNovedades.cajaDescuadrada(companyId, shiftId, { diferencia: Number(updatedShift.difference), tolerancia: preview.tolerance, forzado: true }))`. Después, `return updatedShift`.
- **Rechazado a un cajero.** Cuenta solo si `!isAdminOverride`, en los dos `throw` de `CASH_DIFF_EXCEEDS_TOLERANCE` (:375 y :417). Un ADMIN sin `forceClose` no genera novedad.
  - `let rechazo: { diferencia: number; tolerancia: number } | null = null` se declara **antes** del `try` que envuelve el cuerpo. Se fija solo justo antes de esos dos `throw`.
  - `catch (e) { if (rechazo) { const r = rechazo; llamarSinFallo(() => dotNovedades.cajaDescuadrada(companyId, shiftId, { ...r, forzado: false })); } throw e; }`. Se relanza **la misma instancia**.
- Como mucho una `RECHAZADO` y una `FORZADO` por turno (`claveCaja`).

- [ ] **Step 1: Escribir las pruebas que fallan**

Unitarias:
- `cajero fuera de tolerancia → el mismo CashError (toBe), code, 403, BLIND_EXCEEDS_MESSAGE, y cajaDescuadrada forzado:false`.
- `el fallo dentro de la transacción (sitio :417) también notifica`.
- `ADMIN sin forceClose → 403 igual y sin llamada`.
- `ADMIN con forceClose → llamada con forzado:true después de la transacción`.
- `cuadrado o CASH_NOTE_REQUIRED → sin llamada`.
- `cajaDescuadrada lanza → el cierre forzado devuelve updatedShift y el rechazo sigue siendo el mismo CashError`.

Integración (A y B con conexión):
- `cierre forzado → caja_descuadrada { forzado: true, diferencia } en A y nada en B`.
- `dos rechazos del cajero y luego el forzado → 2 filas`.
- `bandeja lenta (5 s) → el cierre responde en menos de 1 s`.
- `flag apagado → sin filas`.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/ganchos-caja` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** el comando unitario → PASS; `cd server && npx jest --config jest.unit.config.cjs cash` → PASS sin tocar las pruebas existentes; `cd server && npm run test:integration -- src/tests/integration/dot-connector/ganchos-caja` → PASS.
- [ ] **Step 5: Commit** — `feat(dot): novedad de caja descuadrada en cierre forzado o rechazado al cajero`

---

### Task 5: Motor de detectores y stock crítico (episodios, compare-and-set, histéresis) — *juicio*

**Files:**
- Create: `server/src/dot-connector/novedades/detectores/index.ts`, `stock.ts`
- Modify: `server/src/index.ts`. Junto a `startDotMaintenance` (:121-122), dentro de `if (dotConnector)`, con `require` perezoso como el de mantenimiento: `stopDotDetectors = startDotDetectors(dotConnector)`. En `shutdown` (:134-144), `stopDotDetectors?.()` va junto a `stopDotMaintenance?.()` y **antes** de la espera de ganchos que añadió Task 2, que a su vez va antes de `prisma.$disconnect()`.
- Test: `server/src/tests/unit/dot-connector/detectores-motor.test.ts`, `server/src/tests/integration/dot-connector/detectores-stock.integration.test.ts`

**Interfaces:**
- Consumes: Task 1-2, `StockAlertService.getLowStockProductsPaged` (la misma regla que `alertas_inventario`), `SettingService.getTimezone`, `zonedDateKey`, `enSilencio`.
- Produces:
```ts
export interface Detector { nombre: string; cadaMs: number; correr(companyId: number, now: Date): Promise<number> }
export const DETECTORES: Detector[];
export async function correrDetectores(deps?: { detectores?: Detector[]; ultimaCorrida?: Map<string, number> }): Promise<Record<string, number>>; // now = dbNow()
export function startDotDetectors(h: DotConnectorHandle): () => void; // las pruebas usan timers falsos (sin falsear setImmediate) y fijarRelojNovedades
```

Reglas:
- **Motor.**
  - `now = await dbNow()`.
  - Un detector corre si `now - ultima ≥ cadaMs - CADENCIA_TOLERANCIA_MS`.
  - Recorre `empresasConConexion(now)`. Cada `(detector, empresa)` va en su propio `try/catch` con `logDot('detector_error', { detector, companyId, error: nombre })`.
  - `startDotDetectors`: primera corrida a los `DETECTOR_PRIMERA_MS`, luego cada `DETECTOR_TICK_MS`, `unref` y sin solapar.
- **Stock** (`STOCK_EVERY_MS`), estado por producto `stock:<productId>`:
  1. `bajos = getLowStockProductsPaged(companyId, { skip: 0, take: 500 })`. Si `total > 500`, `logDot` y se trabaja con los 500.
  2. `hoy = zonedDateKey(now, tz)`; `asegurarEstado(companyId, bajos.map(clave))`.
  3. Por cada bajo, `reclamarFlanco(companyId, clave, now, { cambioAntesDe: now - STOCK_EPISODIO_MIN_MS, fecha: hoy })`:
     - con resultado → es nuevo; se guarda `{ episodio, cambioEnAnterior, fechaAnterior }` para el paso 7; `fecha: hoy` evita que el mismo producto se recuerde ese día;
     - si da `null` y el estado sigue inactivo **con `cambioEn ≥ now - STOCK_EPISODIO_MIN_MS`** (es decir, el `null` vino de la ventana de 4 h) → `activarSinEpisodio` sin avisar, con esa misma condición dentro del `updateMany`. Si el estado está inactivo por un `devolverFlanco` de otra réplica (`cambioEn` restaurado y viejo), no se activa: la siguiente corrida lo reclama y avisa.
  4. **Recordatorio diario único** (refutador de eventos I2a). Solo fuera del silencio, por cada bajo que no fue nuevo en esta corrida, `reclamarRecordatorio(companyId, clave, hoy)`. Los productos que lo ganan se juntan en una novedad aparte, que no se mezcla con los nuevos.
  5. **Histéresis de salida** (I2b). Para los estados activos (`listarEstados(companyId, 'stock:')`) que ya no están bajo mínimo, se consulta la existencia total (un agregado de `stock` por esos productos) y se llama `soltarFlanco` solo si `existencia > minimo + max(1, minimo * STOCK_HISTERESIS_PCT / 100)`.
  6. Emisión, una novedad `stock_critico` por grupo (nuevos y recordatorio). `datos: { productos: [{ productoId, existencia, minimo }] (≤ STOCK_MAX_ITEMS), total, recordatorio: boolean }`, `branchId: null`. Claves:
     - nuevos: `stock:ep:<sha256Hex(productoId.episodio ordenados).slice(0,16)>`, única porque cada episodio se reclama una sola vez;
     - recordatorio: `stock:rec:<hoy>`.
  7. Si la emisión de los nuevos da `'error'`: cada uno se devuelve con `devolverFlanco(companyId, clave, episodio, cambioEnAnterior, fechaAnterior)` (N-2). Se restauran el episodio, `cambioEn` y `fecha` previos, así que la ventana de 4 h no bloquea el reintento y la clave `stock:ep:` sale igual. Si falla la del recordatorio, sus productos vuelven a `fecha = null` (`updateMany` condicionado a `fecha = hoy` y a esas claves; `reclamarRecordatorio` no guarda la fecha previa y `null` basta para que se reclame otra vez hoy). Así se reintenta en la siguiente corrida.
  8. **Caída entre reclamar y emitir** (N-2, resto). Riesgo aceptado: no hay reconciliador. El producto queda activo sin aviso hasta salir de la banda y volver a caer, y el recordatorio del día siguiente sí lo incluye (su `fecha` es de ayer). En ocupación, hasta que la tasa baje de `umbral - 10`. Se anota en la guía del dueño como límite conocido.

- [ ] **Step 1: Escribir las pruebas que fallan**

`detectores-motor.test.ts`:
- `respeta cadaMs con 5 s de tolerancia: tick a 299,998 s → corre ocupación`.
- `stock no corre dos veces en 15 min`.
- `un detector que lanza no impide a los demás ni a otras empresas`.
- `sin empresas con conexión no corre nada`.
- `startDotDetectors: primera corrida a los 60 s, no solapa y stop() detiene`.

`detectores-stock.integration.test.ts` (A y B **con conexión**):
- `dos productos bajo mínimo → una novedad con 2; segunda corrida → nada`.
- `cae, sube por encima de la banda, vuelve a caer a las 5 h → avisa otra vez (episodio 2, clave distinta)` (I1).
- `oscila dentro de la banda (mínimo 10: 9 → 10.5 → 9) → un solo aviso` (I2b).
- `cae, se repone y vuelve a caer en menos de 4 h → sin segundo aviso`.
- `crónico: al día siguiente a las 00:10 (silencio) → nada; a las 07:05 → un recordatorio; a las 07:20 → nada` (I2a).
- `dos correrDetectores concurrentes (Promise.all) → una sola novedad` (I3).
- `emisión con error → se reintenta en la siguiente corrida de stock (15 min, dentro de las 4 h) con la misma dedupeKey` (N-2).
- `recordatorio con error → se reintenta el mismo día`.
- `ningún producto ni id de B aparece en las novedades de A`.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/detectores-motor` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** el comando unitario → PASS; `cd server && npm run test:integration -- src/tests/integration/dot-connector/detectores-stock` → PASS; `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** — `feat(dot): motor de detectores y stock crítico con episodios, compare-and-set e histéresis`

---

### Task 6: Barrido de respaldo, ocupación, caída del NPS y anomalías de caja — *juicio en umbrales; consultas mecánicas*

**Files:**
- Create: `server/src/dot-connector/novedades/detectores/barrido.ts`, `ocupacion.ts`, `nps.ts`, `caja.ts`; Modify: `detectores/index.ts` (`DETECTORES`)
- Test: `server/src/tests/unit/dot-connector/detectores-umbrales.test.ts`, `server/src/tests/integration/dot-connector/detectores-umbrales.integration.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 2 y 5; `claveRh`/`claveCaja`/`claveEncuesta`; `npsSummary` (`utils/nps.ts:11`); `CashArqueoService.resolveTolerance`; `SettingsScopeService.getNumber(companyId, branchId, key)`; `parseZonedDateStart`/`End`; `addDaysKey`.
- Produces: `export function tasaOcupacion(ocupadas: number, total: number): number`, con la fórmula de `report.service.ts:241`.

Reglas:
- **Barrido** (`BARRIDO_EVERY_MS`). Primero busca las `dedupeKey` que ya existen (`findMany` por `companyId` y `dedupeKey: { in }`) y emite **solo las que faltan** (refutador de eventos M3):
  - `overtimeRequest` PENDING con `createdAt ≥ now - BARRIDO_VENTANA_MS` → `claveRh('HORAS_EXTRA', id)`;
  - `leaveRequest` PENDING con `submittedAt ≥ …` → `claveRh('PERMISO', id)`;
  - `cashShift` con `forceClosed: true` y `endDate ≥ …` → `claveCaja(id, 'FORZADO')`, con la tolerancia de `resolveTolerance`;
  - encuestas, con estado `barrido:encuestas`, cuyo `episodio` hace de `ultimoId`:
    - la primera vez se inicializa con `max(id)` y no emite nada;
    - después recorre en orden de id las que tienen `id > ultimoId` y `nps ≤ umbral`;
    - avanza con `avanzarEpisodioHasta` **solo hasta la última emisión correcta** (M3).
- **Ocupación** (`OCUPACION_EVERY_MS`). Estado `ocup:<branchId>`.
  - `table.groupBy({ by: ['branchId','status'], where: { companyId, branch: { active: true } }, _count: { _all: true } })`.
  - `umbral = getNumber(companyId, branchId, 'dot_occupancy_high_pct')`; 0 = apagado.
  - Si `tasa ≥ umbral`: `reclamarFlanco`. Solo con episodio y fuera de silencio, emite `ocupacion_alta { porcentaje, umbral, ocupadas, mesas }` con clave `ocup:<branchId>:<episodio>`. En silencio, el flanco se reclama pero no se emite.
  - Si esa emisión da `'error'`: `devolverFlanco(companyId, clave, episodio, cambioEnAnterior, fechaAnterior)` (N-2), y la siguiente corrida vuelve a avisar con la misma clave.
  - Si `tasa ≤ max(0, umbral - OCUPACION_HISTERESIS)`: `soltarFlanco` (M4).
- **NPS** (`NPS_EVERY_MS`). No corre si `dot_nps_drop_points` es 0.
  - Actual = `[hoy-6, hoy]`, anterior = `[hoy-13, hoy-7]` locales; una consulta por periodo, agrupada por empresa (clave `0`) y por sucursal.
  - Emite `nps_en_baja { npsActual, npsAnterior, respuestasActual, respuestasAnterior, dias: 7 }` si ambos periodos tienen `≥ dot_nps_min_responses` y la caída es `≥ dot_nps_drop_points`. Clave `nps:baja:<branchId|0>:<hoy>`.
- **Caja** (`CAJA_EVERY_MS`). Turnos abiertos: `cashShift.findMany({ where: { companyId, endDate: null }, select: { id, startDate, startAmount, cashRegister: { select: { branchId } } }, take: 100 })`.
  - **Prolongado.** `max = dot_cash_shift_max_hours` de la sucursal. Si `max > 0` y `now - startDate > max h`: `caja_turno_prolongado { turnoId, horasAbierto }` con `claveCaja(id, 'PROLONGADO')`.
  - **Efectivo alto.** `tope = dot_cash_high_amount` de la sucursal; 0 = apagado y no se consulta nada (I5).
    - Efectivo esperado **en lote**, con la misma fórmula que `closeShiftWithArqueo` (:400-409, incluye el fondo inicial): `startAmount + Σ IN − Σ OUT` con un solo `cashMovement.groupBy({ by: ['shiftId','type'], where: { shiftId: { in } }, _sum: { amount: true } })`.
    - Si supera el tope: `caja_efectivo_alto { turnoId, efectivoEsperado, tope }` con clave `caja:<id>:EFECTIVO:<floor(efectivo / tope)>`.

- [ ] **Step 1: Escribir las pruebas que fallan**

`detectores-umbrales.test.ts`:
- `tasaOcupacion(9,10)=90; (0,0)=0` (paridad con `getDashboardStats` sobre el mismo fixture).
- `histéresis 90: 92 avisa, 85 nada, 80 rearma, 91 avisa`.
- `umbral 5: rearma en 0, no se queda trabado`.
- `en silencio: reclama el flanco y no emite; al salir del silencio no avisa hasta un nuevo episodio`.
- `nps: 80 → 60 con 10/10 respuestas y caída 15 → avisa; con 9 → no; drop 0 → sin consulta`.
- `caja: 15 h con máximo 14 → avisa una vez; 0 → apagado`.
- `efectivo: tope 0 → sin consulta; 31000 con tope 30000 → avisa; 45000 → nada; 61000 → avisa; usa una sola groupBy`.
- `barrido: solo emite las claves que faltan`.
- `barrido de encuestas: un error en la 2ª de 3 → ultimoId queda en la 1ª`.

`detectores-umbrales.integration.test.ts` (A y B **con conexión**, zona `America/Managua`):
- `ocupación por sucursal con override y sin mezclar mesas de B`.
- `dos correrDetectores concurrentes con ocupación al 95 % → una sola ocupacion_alta`.
- `error de emisión en ocupación → la siguiente corrida avisa con ocup:<branchId>:1` (N-2).
- `nps por sucursal y global`.
- `turno abierto desde ayer 08:00 → caja_turno_prolongado de A y nada de B`.
- `barrido: horas extra PENDING sin novedad → la crea; ya con novedad → no duplica; decidida o de más de 2 h → nada; nada de B en A`.
- `barrido de encuestas y cierres forzados con A y B conectadas → cada uno en su empresa`.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/detectores-umbrales` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** el comando unitario → PASS; `cd server && npm run test:integration -- src/tests/integration/dot-connector/detectores-umbrales` → PASS.
- [ ] **Step 5: Commit** — `feat(dot): barrido de respaldo y detectores de ocupación, caída del NPS y anomalías de caja`

---

### Task 7: Tools `novedades` y `confirmar_novedades` — *juicio (aislamiento y entrega)*

**Files:**
- Create: `server/src/dot-connector/tools/novedades.ts` (las dos tools, con fábrica), `server/src/dot-connector/novedades/describir.ts`, `server/src/dot-connector/novedades/estado-actual.ts`
- Modify:
  - `server/src/dot-connector/tools/registry.ts`: exportar `deniedBy` como `gateDenegado`, sin cambiar su lógica.
  - `server/src/dot-connector/index.ts` (`createDotConnector`, :52): hoy pasa `tools: deps.tools ?? READ_TOOLS` a `buildMcpRouter`. Pasa a `tools: deps.tools ?? [...READ_TOOLS, ...crearToolsNovedades(cfg)]`. `decisionTools: deps.decisionTools ?? DECISION_TOOLS` no cambia. Las dos tools nuevas son `ReadToolDef`: las registra `registerReadTools` solo con el scope de lectura, con `readOnlyHint: true` (ruling OQ1) y auditoría `DOT_TOOL_READ`. No se tocan `registerDecisionTools`, `familyScopes` ni `emptyFallback`: con `READ_SCOPE` la lista nunca queda vacía, y sin él siguen fuera, igual que las 8 de lectura.
  - `server/src/dot-connector/instructions.ts`: añadir al final la frase exacta ` Para avisos usa novedades y, tras avisar al dueño, confirmar_novedades.` (72 caracteres con el espacio inicial, medido). El texto real de Fase 2 tiene 417, así que el total queda en 489 ≤ 512. Si la ola de arreglos lo alarga y no cabe, se acorta esta frase, nunca la de Fase 2.
  - Conteos de tools (verificado en `5ea41b7`): `registry.test.ts:349`, `mcp-router.test.ts:176,271` y `decisiones-e2e:223,229` ya usan `arrayContaining`. Solo `oauth-e2e.integration.test.ts:329` (`toEqual(TOOL_NAMES)` sobre `tools/list`) pasa a `expect.arrayContaining(TOOL_NAMES)` y suma un `toContain('novedades')`. `tools-salida.test.ts:39` compara `READ_TOOLS` con las 8 de lectura y sigue igual, porque las tools nuevas no entran en `READ_TOOLS`.
  - `tools-salida.test.ts` y `tools-permisos.test.ts`: casos para las dos tools nuevas.
- Test: `server/src/tests/unit/dot-connector/novedades-tool.test.ts`, `server/src/tests/integration/dot-connector/novedades-aislamiento.integration.test.ts`

**Interfaces:**
- Consumes:
  - `ReadToolDef`, `ToolCtx`, `DotToolError`, `untrustedFields`, `branchNames`/`sucursalOf`, `localDateTime`;
  - Task 1 (`pendientesDeUsuario`, `registrarEntregas`, `confirmarEntregas`, `tocarLector`, `leerLector`, `dbNow`) y `CATALOGO`;
  - `PROPOSALS_PATH` (Fase 2) y `DotConfig.webAppUrl`;
  - los gates de `verSolicitud`, `estadoCajas`, `alertasInventario`, `resumenNps` y `ocupacion`, importados de sus archivos (`GATE_POR_TOOL`). No se importa `tools/index.ts`, para no crear una dependencia circular.
- Produces:
```ts
export function crearToolsNovedades(cfg: DotConfig): ReadToolDef<any>[]; // [novedades, confirmar_novedades]
export async function describir(t: ToolCtx, filas: DotNovedad[], cfg: DotConfig): Promise<ItemNovedad[]>;
export async function estadoActual(t: ToolCtx, tiposVisibles: Set<TipoNovedad>, cfg: DotConfig): Promise<Record<string, unknown>>;
```

**`novedades`**
- **Gate:** `{ tipo: 'autenticado', requiereEmpresa: true }`.
- **Descripción (exacta):** "Devuelve los avisos del restaurante que aún no confirmaste: solicitudes de RH, caja, inventario, clientes inconformes, NPS y ocupación. Leer no los marca como vistos; repite cada aviso hasta que llames confirmar_novedades con sus ids. Si hayMas es true, las siguientes salen después de confirmar estas. Úsala en revisiones programadas y avisa al dueño solo si hay algo." (N-5)
- **Entrada:** `{ limite?: 1..NOVEDADES_MAX = NOVEDADES_DEFAULT }`.
- **Algoritmo:**
  1. `now = dbNow()`.
  2. Tipos visibles = los de `CATALOGO` cuyo `gateDenegado(GATE_POR_TOOL[tool], ctx)` es `null`.
  3. `pendientesDeUsuario(companyId, userId, now, limite, visibles)`. Lo oculto por permiso no se entrega ni se cierra: vuelve si se recupera el permiso antes de `venceEn` (tenant I-5).
  4. Agrupar por tipo, y por sucursal dentro del tipo:
     - las `agrupada: true` van siempre a `agrupadas`;
     - del resto, las primeras `dot_alerts_max_per_type` de cada tipo van a `novedades` y las demás a `agrupadas`;
     - formato: `agrupadas: [{ tipo, titulo, cantidad, ids (≤ AGRUPADAS_MAX_IDS), porSucursal: [{ sucursal, cantidad }], productosTotal? }]`.
  5. `describir` resuelve con consultas por lote filtradas por `companyId`:
     - RH: `textoNoConfiable { empleado }` + `puesto` + `siguePendiente` + `enlace = new URL(PROPOSALS_PATH, cfg.webAppUrl).href` + `nota: 'Decídela en MiaPitza › Asistente IA › Propuestas o en RH.'`;
     - caja: `{ cajero }` + `caja`;
     - stock: `productos[]` con `untrustedFields`;
     - inconforme: sin texto.

     Una entidad que ya no existe sale con `null`. Un `branchId` ajeno o borrado sale como `sucursal: null`. No hay filtro por sucursal del usuario: solo un ADMIN company-wide es elegible.
  6. Si `leerLector(userId)` no existe o `leidoEn < now - ESTADO_ACTUAL_MS`: añadir `estadoActual` con `{ pendientesRh: { horasExtra, permisos, enlace } (si ve RH), turnosAbiertos, turnosFueraDeToleranciaHoy (si ve caja), productosBajoMinimo (si ve inventario) }`.
  7. **Al final**, si `Date.now() - inicio ≤ TOOL_BUDGET_MS - 500`: `registrarEntregas` y `tocarLector(userId, 'leidoEn')`. A `registrarEntregas` le llegan **solo los ids que salen en la respuesta**: los de `novedades` más los `ids` de cada grupo de `agrupadas`, ya recortados a `AGRUPADAS_MAX_IDS`. Los ids que no caben no se registran (N-6). Si se pasó del presupuesto, no se registra nada y el dot vuelve a recibir lo mismo.
     - Lecturas seguidas (N-1). `registrarEntregas` solo suma si la entrega anterior de ese par tiene más de 10 min, así que una conversación en el chat no gasta los topes de la tarea programada.
     - `leidoEn` se toca en toda lectura, sea de chat o programada. Por eso una lectura de chat también consume `estadoActual` y rearma `CANAL_CAIDO`. Es un límite aceptado: el dueño vio el estado en el chat, y el latido mide "nadie leyó en 24 h", no "la tarea programada murió". Lo dice la guía del dueño.
- **Salida:** `{ novedades: ItemNovedad[], agrupadas, hayMas, estadoActual? }`.
  - `ItemNovedad = { id, tipo, titulo, urgente, visibleEn: localDateTime(visibleDesde), ocurrioEn: localDateTime(creadoEn) (M1), entregas, sucursal, datos, textoNoConfiable?, enlace?, siguePendiente? }`.
  - `resumen`: "Sin novedades." o "N novedades: <conteo por título>." Si `hayMas`, se añade ", hay más; confirma estas y vuelve a llamar". Si hay `estadoActual`, se añade " Incluye el estado actual del restaurante.", también cuando no hay novedades (N-1, último punto).
- Las urgentes van primero en la página (M2).

**`confirmar_novedades`**
- **Gate:** `{ tipo: 'autenticado', requiereEmpresa: true }`.
- **Descripción (exacta):** "Marca como vistos los avisos que ya le diste al dueño, por id (los que devolvió novedades). Llámala solo después de avisarle; si no le avisaste, no la llames."
- **Entrada:** `{ ids: number[] (1..100, enteros positivos ≤ MAX_ID) }`.
- `confirmarEntregas(companyId, userId, ids, dbNow())` + `tocarLector(userId, 'confirmadoEn')`. Salida `{ confirmadas, ignoradas }`. `resumen`: "Confirmadas N." Si `ignoradas > 0`, se añade " Se ignoraron M ids que no te entregué o ya estaban cerrados."

- [ ] **Step 1: Escribir las pruebas que fallan**

`novedades-tool.test.ts` (arnés `tools-harness.ts`; repo y Prisma simulados):
- `leer no cierra: dos lecturas devuelven lo mismo y registrarEntregas recibe en ambas exactamente los ids devueltos` (el repo está simulado; el conteo y el intervalo de 10 min se prueban en Task 1 y en la integración de abajo, N-1).
- `agrupadas con 60 ids → registrarEntregas recibe los 50 devueltos, no los 60` (N-6).
- `sin novedades pero con estadoActual → el resumen lo menciona`.
- `confirmar los ids devueltos → la siguiente lectura no los trae`.
- `confirmar ids no entregados o de otra empresa → ignorados`.
- `describir lento (más de 7,5 s con timers falsos) → no registra entregas`.
- `urgentes primero aunque sean más recientes`.
- `5 cliente_inconforme de 2 sucursales con tope 3 → 3 detalladas + agrupadas con porSucursal`.
- `fila agrupada:true → siempre en agrupadas`.
- `RH lleva enlace https://web.test/configuracion/asistente-ia/propuestas`.
- `primera lectura → estadoActual; segunda → sin estadoActual`.
- `nombres con INJ solo en textoNoConfiable y sin URLs`; `no expone claves prohibidas`.
- `visibleEn y ocurrioEn distintos para una retenida`.

`novedades-aislamiento.integration.test.ts` (A y B **con conexión**; ADMIN U1 y U2 en A; novedades sembradas de todos los tipos; nombres `EMPRESA_A_VISIBLE` y `EMPRESA_B_SECRETO`; un `branchId` de B guardado a propósito en una novedad de A; llamadas por el cliente MCP de `mcp-client.ts`, a través del registro real):
- `control positivo: novedades de U1 trae lo de A`.
- `aislamiento: nunca EMPRESA_B_SECRETO ni ids de B; la novedad con branchId de B sale con sucursal null`.
- `confirmar_novedades con ids de B → ignoradas, y las filas de B siguen sin cerrar para el ADMIN de B`.
- `leer sin confirmar → la siguiente lectura lo repite; confirmado → no` (Review Focus 1).
- `U1 confirma; U2 sigue viéndolas`.
- `normal sin confirmar → con lecturas separadas por 11 min (fijarRelojNovedades), a la 4ª ya no sale (AGOTADA); urgente sigue`.
- `5 lecturas en 3 min → una normal sigue saliendo y su fila tiene entregas = 1` (N-1).
- `reconexión del mismo usuario (familia nueva) → conserva sus confirmaciones`.
- `ADMIN al que se le quita hr.workforce.read por RolePermission → no recibe solicitud_rh_nueva; se le devuelve → vuelve a recibirla mientras no venza` (Review Focus 5).
- `fila insertada con creadoEn y visibleDesde 8 s antes de la última lectura → sale en la siguiente` (C2).
- `cada llamada deja AuditLog DOT_TOOL_READ con la tool`.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/novedades-tool` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** `cd server && npx jest --config jest.unit.config.cjs dot-connector` → PASS; `cd server && npm run test:integration -- src/tests/integration/dot-connector/novedades-aislamiento` → PASS; `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** — `feat(dot): tools novedades y confirmar_novedades con entrega por usuario, permisos por tipo y agrupación`

---

### Task 8: Latido `CANAL_CAIDO`, purga y pantalla — *mayormente mecánica*

**Files:**
- Modify: `server/src/dot-connector/maintenance.ts`:
  - `runDotMaintenance` añade `novedadesPurgadas` a la forma de Fase 2 (`{ purgados, clientesBorrados, vencidas, canceladas, reconciliadas, propuestasPurgadas, novedadesPurgadas }`).
  - `logDotAlerts(since, until)` registra `logDot('dot_alerta', { tipo: 'CANAL_CAIDO', companyId })` una vez por transición, con `reclamarFlanco` y `soltarFlanco` sobre la clave `canal_caido`. Solo le importa si el resultado es distinto de `null`. Usa `until` como `now`, sin `dbNow`, igual que el resto del mantenimiento de Fase 2 (`clock()`). Primero llama `empresasConConexion(until)` y vuelve si está vacío; suma lo registrado a su valor de retorno.
  - Pruebas existentes (verificado): `maintenance.integration.test.ts:184-197` filtra las alertas por `familyId`/`RUN`, así que `CANAL_CAIDO` (que solo lleva `companyId`) no la rompe. `maintenance.test.ts` (unitaria) simula Prisma con `jest.spyOn` y no cubre las tablas nuevas: `mockPrisma()` suma spies para las consultas de `purgarNovedades` (`dotNovedad.findMany`/`deleteMany`) y deja `oAuthGrant.findMany` en `[]`, que ya corta `CANAL_CAIDO` antes de tocar `DotNovedadesLector`. Si no, la unitaria iría a la BD real.
- Modify: `server/src/dot-connector/web-routes.ts`. `TipoAviso` (:34) suma `'CANAL_CAIDO'`. `/status` añade `conexion.ultimaRevisionNovedades` (`ultimaLecturaDeUsuario(activa.userId)`) y el aviso. Se hace con un `avisos.push` entre el bloque de `CONEXION_VENCIDA` (:174-181) y el de `INTENTOS_RECHAZADOS` (:182).
- Modify: `client/src/services/dotConnector.ts` (`DotTipoAviso` + `'CANAL_CAIDO'`, `ultimaRevisionNovedades: string | null`), `client/src/pages/settings/AsistenteIA.tsx` (fila "Última revisión de novedades" y enlace "Configurar avisos" a `/settings`)
- Test: casos nuevos en `server/src/tests/unit/dot-connector/web-routes.test.ts`, `server/src/tests/integration/dot-connector/maintenance.integration.test.ts` y `client/src/pages/settings/AsistenteIA.test.tsx`

**Interfaces:**
- Produces: `export const MENSAJE_CANAL_CAIDO = 'El asistente IA no ha revisado novedades en 24 horas. Revisa en ChatGPT la tarea programada del dot.'`

Regla del aviso (ADMIN/SUPERADMIN). Sale si se cumplen las tres condiciones:
- hay una conexión utilizable;
- `now - activa.createdAt > CANAL_CAIDO_MS`;
- la última lectura del usuario de esa conexión es `null` o tiene más de `CANAL_CAIDO_MS`.

`now` es el del router (`buildDotWebRouter(handle, { now })`, como el resto de `/status`), no `dbNow`. **Conflicto con las pruebas existentes** (verificado): `mockDb()` de `web-routes.test.ts` usa por defecto `grant()` con `createdAt: ago(3 * DAY)` y no simula `DotNovedadesLector`. Con la regla nueva, cada caso con conexión activa daría `CANAL_CAIDO` (y la consulta iría a la BD real). Por eso `DbState` gana `lectura?: Date | null`, con valor por defecto `ago(HOUR)` (lectura reciente) y un spy sobre `prisma.dotNovedadesLector.findUnique`. Así las aserciones exactas existentes (`toEqual([])`, `['CONEXION_VENCIDA','CONECTADO']`, `['CONECTADO']`) no cambian, y los casos nuevos pasan `lectura: null` o `ago(25 * HOUR)`. `en` = esa lectura o `activa.createdAt`. Orden real (verificado en `web-routes.ts`): `REVOCADO_POR_SEGURIDAD`, `CONEXION_VENCIDA`, `CANAL_CAIDO`, `INTENTOS_RECHAZADOS`, `CONECTADO`. El banner muestra `avisos[0]`.

- [ ] **Step 1: Escribir las pruebas que fallan**
- `web-routes.test.ts`:
  - `conexión de 25 h sin lecturas → CANAL_CAIDO`;
  - `lectura hace 2 h → sin aviso`;
  - `conexión de 3 h → sin aviso`;
  - `orden con CONEXION_VENCIDA, INTENTOS_RECHAZADOS y CONECTADO`;
  - `ultimaRevisionNovedades presente`.
- `maintenance.integration.test.ts` (`toMatchObject`):
  - `purga novedades de 31 días con sus entregas y conserva las de 29`;
  - `CANAL_CAIDO una vez por transición y se rearma tras una lectura`.
- `AsistenteIA.test.tsx`:
  - `Última revisión de novedades o 'Sin revisiones todavía'`;
  - `enlace Configurar avisos a /settings`.
- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/web-routes` y `cd client && npx vitest run src/pages/settings/AsistenteIA.test.tsx` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** los dos comandos → PASS; `cd server && npm run test:integration -- src/tests/integration/dot-connector/maintenance` → PASS; `cd client && npm run typecheck` → PASS. Verificar en el navegador la pantalla Asistente IA y la sección "Asistente IA" de Configuración (escritorio y móvil).
- [ ] **Step 5: Commit** — `feat(dot): latido CANAL_CAIDO, purga de novedades y última revisión en Asistente IA`

---

### Task 9: Extremo a extremo, inercia y checklist de encendido — *verificación*

**Files:**
- Create: `server/src/tests/integration/dot-connector/novedades-e2e.integration.test.ts`
- Modify: `server/src/tests/unit/dot-connector/app-mount.test.ts` (caso nuevo)

- [ ] **Step 1: Escribir las pruebas.**

`novedades-e2e.integration.test.ts` (app real, flag encendido, helpers de `oauth-e2e`):
1. Conectar A.
2. Crear horas extra, forzar un cierre de caja y `correrDetectores()` con stock bajo mínimo; `esperarNovedadesPendientes()`.
3. `novedades` → 3 ítems (RH con `enlace`, caja y stock) y `estadoActual`.
4. Otra vez → los mismos 3, sin `estadoActual`.
5. `confirmar_novedades` con esos ids → la siguiente da "Sin novedades.".
6. Revocar y reconectar al mismo usuario → sigue "Sin novedades." (las confirmaciones son por usuario).

`app-mount.test.ts`:
- `apagado: cargar app y llamar los tres ganchos no carga emit ni los detectores` (`require.cache` sin `dot-connector/novedades/emit` ni `…/detectores`).
- `apagado: esperarNovedadesPendientes(2000) resuelve al instante y no carga emit` (es la ruta de apagado de `index.ts`, N-3).
- [ ] **Step 2:** `cd server && npm run test:integration -- src/tests/integration/dot-connector/novedades-e2e` → FAIL hasta cablear; corregir solo cableado.
- [ ] **Step 3:** ese comando + `cd server && npx jest --config jest.unit.config.cjs` + `npm run test:integration -- src/tests/integration/dot-connector` → PASS.
- [ ] **Step 4: MCP Inspector (manual).** Mismo procedimiento que Fase 1 Task 10 Step 4, solo con una BD `_test`. Probar `novedades` dos veces (repite), `confirmar_novedades` y una tercera lectura (vacía). Anotarlo en el PR.
- [ ] **Step 5: Checklist previo a encender el flag** (refutador de eventos I7; va en la descripción del PR y lo ejecuta la Fase 4 con ChatGPT real):
  1. Una tarea programada del dot puede llamar `novedades` del conector personal.
  2. La frecuencia mínima real de las tareas programadas. Anotarla y fijar `dot_occupancy_alert_expiry_minutes` ≥ 2 × frecuencia. El límite efectivo de cada aviso es `min(vigencia, tope × max(10 min, frecuencia))` (N-1, N-4). Con frecuencia de 15 min: 45 min para las normales y 3 h para las urgentes. Si eso queda corto, se reabre el ruling OQ2 (topes como constantes).
  3. La notificación llega al celular solo cuando la tarea tiene contenido.
  4. `confirmar_novedades` (`readOnlyHint: true`) no pide aprobación dentro de la tarea programada. Si la pide, se reabre la decisión 15.
  5. El modelo llama `confirmar_novedades` después de avisar y no antes (limitación aceptada de la decisión 5).
- [ ] **Step 6: Commit** — `test(dot): novedades de extremo a extremo, inercia con el conector apagado y checklist de encendido`

---

## Configuración del dot para el dueño (Fase 4, §5.8)

- "Cada 15 minutos (o la frecuencia mínima que permita ChatGPT) llama `novedades` de MiaPitza. Si trae algo, avísame con un mensaje corto y **después** llama `confirmar_novedades` con los ids que me avisaste. Si no trae nada, no me escribas."
- "Si te pregunto en el chat qué hay de nuevo, usa `novedades`, pero no confirmes nada a menos que yo lo diga."
- Límites conocidos, para explicárselos al dueño:
  - una lectura en el chat cuenta como revisión para el aviso "el asistente no ha revisado novedades" (N-1);
  - si el servidor se cae justo al detectar stock u ocupación, ese aviso puede no salir hasta el siguiente episodio o el recordatorio del día siguiente (N-2);
  - un aviso sin confirmar deja de repetirse tras 12 revisiones si es urgente, o 3 si no, aunque no haya vencido (N-4).
- "Cada noche a las 23:00 dame el resumen de ventas de hoy (`resumen_ventas`, periodo hoy) por sucursal."
- "Nunca propongas una decisión sin mostrarme antes el detalle con `ver_solicitud`" (Fase 2).

## Resolución de hallazgos

| Hallazgo | Resolución |
|---|---|
| Eventos C1 (la lectura consume) | Decisión 5; Task 1 (`DotNovedadEntrega`, `pendientesDeUsuario`, `confirmarEntregas`); Task 7 (dos tools, pruebas de repetición, por usuario, agotada); guía del dueño |
| Eventos C2 (reloj frente al commit) | Decisión 6; Task 1 `dbNow`; Task 7, prueba "8 s antes de la última lectura" |
| Eventos I1 (clave de stock sin episodio) | Decisión 10; Task 5 (claves `stock:ep:` y `stock:rec:`, prueba de episodio 2) |
| Eventos I2 (madrugada y oscilación) | Task 5 pasos 4 y 5 (recordatorio único fuera de silencio, banda +10 %, mínimo de 4 h) |
| Eventos I3 (réplicas) | Task 1 `reclamarFlanco`; Tasks 5 y 6, claves por episodio y pruebas concurrentes |
| Eventos I4 y tenant I-2 (ganchos esperados) | Decisión 3 (ruling Q5 revertida); Task 2 fachada con `setImmediate`; Tasks 3 y 4, pruebas de "bandeja lenta"; índice `(companyId, tipo, branchId, creadoEn)` |
| Eventos I5 (efectivo alto encendido y urgente) | Decisión 9 (ruling Q1 enmendada); Task 1 `dot_cash_high_amount` = 0; catálogo no urgente; Task 6, cálculo en lote con fondo inicial |
| Eventos I6 (la agrupación esconde la sucursal) | Decisión 8; tope por `(empresa, tipo, sucursal)` en Task 2; `porSucursal` y `productosTotal` en Task 7 |
| Eventos I7 (supuesto de sondeo y estado inicial) | Decisión 12 (`estadoActual`); vigencias como settings (Task 1); checklist en Task 9 Step 5 |
| Eventos M1 | Task 7 `ocurrioEn` |
| Eventos M2 | Task 1 orden con urgentes primero; Task 7 |
| Eventos M3 | Task 6 barrido (solo claves faltantes; `ultimoId` hasta la última correcta) |
| Eventos M4 | Task 6, rearme en `≤ max(0, umbral−10)` |
| Eventos M5 | Global Constraints (tolerancia de 5 s, primera corrida a los 60 s documentada); prueba en Task 5 |
| Eventos M6 | Decisión 14 (riesgo aceptado); purga por lotes en Task 1 |
| Tenant I-3 (contrato de error del gancho y P2002 de encuestas) | Task 3 (gancho fuera del `try`, `llamarSinFallo`, firma sin `branchId`); Task 4 (misma instancia de error) |
| Tenant I-4 (convivencia con Fase 2) | Global Constraints (migración `20261211000000`, sección de Fase 2, `arrayContaining`, `toMatchObject`, orden de avisos); Task 7 (listas de tools, instrucciones); Task 8 (forma de `runDotMaintenance`) |
| Tenant I-5 (pruebas inalcanzables, dos empresas) | Task 7 sin pruebas de CAJERO ni filtro de sucursal (código quitado); ADMIN sin permiso por `RolePermission`; `branchId` ajeno → `null`; Tasks 1, 3, 4, 5 y 6 con A y B conectadas |
| Tenant M-3 (`familyExpiresAt`) | Decisión 4; Task 1 `empresasConConexion`; Task 2 prueba "familyExpiresAt pasado" |
| Tenant M-8 | Decisión 16 (fuera de alcance) |
| Tenant M-9 | Decisión 11; nota y enlace de RH en Task 7 |
| Ruling "avisos de RH a la lista en la app" | Decisión 11; Task 7 `enlace` con `PROPOSALS_PATH` |
| Re-check N-1 (lecturas seguidas gastan topes) | Decisión 5; Task 1 `registrarEntregas` (intervalo de 10 min) y pruebas; Task 7 paso 7, resumen con `estadoActual` y pruebas "11 min / 2 min" y "5 lecturas en 3 min"; `leidoEn` en toda lectura como límite aceptado (guía del dueño) |
| Re-check N-2 (compensación de flancos) | Task 1 `reclamarFlanco` devuelve los valores previos y nueva `devolverFlanco`; Task 5 pasos 3, 7 y 8 y pruebas; Task 6 ocupación y prueba; la caída entre reclamar y emitir queda como riesgo aceptado, sin reconciliador |
| Re-check N-3 (concurrencia y apagado de ganchos) | Decisión 3; Task 1 constantes; Task 2 `encolar`, `esperarNovedadesPendientes(topeMs)`, apagado en `index.ts` y pruebas; Global Constraints (timers falsos); Task 9 inercia |
| Re-check N-4 (vigencia frente a tope) | Decisión 5; Task 1 descripción de `dot_alert_expiry_hours`; Task 9 checklist punto 2; guía del dueño |
| Re-check N-5 (`hayMas` no pagina) | Task 7, descripción de `novedades` |
| Re-check N-6 (solo ids devueltos) | Task 1 `registrarEntregas`; Task 7 paso 7 y prueba de 60 ids |
| Re-check N-7 (`AGOTADA` no pisa `CONFIRMADA`) | Decisión 5; Task 1 `registrarEntregas` paso 3 y prueba |
| Sincronía con el código de Fase 2 (`5ea41b7`) | Encabezado (nombres verificados); Global Constraints; Task 7 (cableado real de `createDotConnector`, conteos de tools, 417+71 caracteres); Task 8 (orden real de avisos, `logDotAlerts`) |

## Open questions for the controller

1. **`confirmar_novedades` con `readOnlyHint: true`** (decisión 15). Solo marca la lectura del propio usuario, pero no es estrictamente de solo lectura. **Recomendación:** mantenerlo, porque si se anota como acción una tarea programada podría pedir aprobación y romper el flujo. Se verifica en el punto 4 del checklist; si ChatGPT no pide nada con `readOnlyHint: false`, se cambia a `false`.
2. **Topes de reentrega como constantes** (12 urgentes, 3 normales), no como settings. **Recomendación:** dejarlos fijos hasta la semana de observación de Fase 4 y convertirlos en settings solo si el dueño los quiere ajustar.
