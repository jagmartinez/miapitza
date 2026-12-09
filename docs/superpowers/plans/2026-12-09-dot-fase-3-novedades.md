# Plan de implementación: conector dot, Fase 3 (novedades y avisos)

> **Para agentes:** SUB-SKILL OBLIGATORIA: usar superpowers:subagent-driven-development (recomendado) o superpowers:executing-plans para ejecutar este plan tarea por tarea. Los pasos usan casillas (`- [ ]`) para el seguimiento.

**Goal:** MiaPitza registra en una bandeja propia lo que el dueño debe saber: solicitudes de RH nuevas, descuadres y anomalías de caja, stock bajo mínimo, clientes inconformes, caída del NPS y ocupación alta. El dot la lee con la tool `novedades`, sin repetir lo ya leído y con control de ruido en el servidor. El dueño programa en el dot una revisión periódica, y así los avisos llegan al celular.

**Architecture:** Hay dos formas de generar novedades. Los **ganchos** se llaman después del commit en los puntos de escritura que ya existen (horas extra, permisos, cierre de caja, encuestas). Los **detectores** periódicos cubren lo que no tiene un punto de escritura único (stock, ocupación, caída del NPS, anomalías de caja) y hacen además un **barrido de respaldo** de los ganchos. Las dos escriben en la tabla `DotNovedad`, deduplicada por `(companyId, dedupeKey)`. La tool de lectura `novedades` pagina por `(visibleDesde, id)` con un cursor del servidor por familia de tokens. Filtra cada tipo con el gate de su tool de lectura equivalente, agrupa por tipo lo que pasa del tope y resuelve los nombres al leer, a través de `untrustedFields`. Los servicios de negocio solo importan una fachada sin dependencias, que con el flag apagado vuelve de inmediato.

**Tech Stack:** Node ≥20, Express 4.22, Prisma 5 (MySQL 8 / MariaDB 10.10), `@modelcontextprotocol/sdk@1.32.2` (fijo, `/mcp` sin estado), zod 4, Jest 30 + @swc/jest + supertest (servidor), React + Vitest (cliente).

**Spec:** `docs/superpowers/specs/2026-12-08-conector-dot-chatgpt-design.md`: §5.5 (eventos, plan B), §5.6 (salud del canal), §5.8, §6 Fase 3, §7 y §8. Se construye sobre la Fase 1 (`docs/superpowers/plans/2026-12-09-dot-fase-1-oauth-lectura.md`) y sobre el código real de `server/src/dot-connector/`.

## Desviaciones y decisiones (vinculantes)

1. **Sin MCP Events push; se aplica el plan B de §5.5.** `/mcp` no tiene estado (SDK 1.32.2) y la extensión de eventos es un borrador sin probar con ChatGPT real. No hay `McpEventSubscription` ni trabajador de entrega, ni reintentos, ni firma Standard Webhooks, ni secretos `whsec_`, ni guarda anti-SSRF del callback. **Como no hay llamadas salientes, la firma de webhooks y la guarda anti-SSRF no hacen falta en esta fase.** `net/safe-fetch.ts` e `ip-guard.ts` siguen igual, solo para CIMD.
2. **Bandeja `DotNovedad`** en lugar de `McpEventOutbox`. Sin `status`, `attempts`, `nextAttemptAt` ni `lastError` (eran de la entrega push). Añade `urgente`, `visibleDesde`, `venceEn` y `branchId`. La retención es de 30 días, como en el spec.
3. **Ganchos después del commit, no en la misma transacción.** Esto se aparta de "dentro de la misma transacción" (§5.5, Generación). La regla del controlador manda: un fallo de la bandeja nunca hace fallar la escritura de negocio. Cada gancho:
   - se espera con `await`;
   - nunca lanza;
   - usa el `prisma` raíz.

   El hueco entre el commit y el gancho (caída del proceso) lo cierra el barrido de respaldo de los detectores (Task 6). La única excepción es el cierre de caja rechazado a un cajero, que no deja nada en BD.
4. **Solo se generan novedades para empresas con conexión activa** (`findActiveGrantOfCompany`). Sin conexión, ni los ganchos ni los detectores escriben ni consultan nada más.
5. **Cursor del servidor por familia** (`DotNovedadesCursor`). Una tarea programada del dot no garantiza conservar el cursor entre corridas. `desde` es opcional:
   - sin `desde`, se lee desde la posición guardada de la familia;
   - con `desde`, se lee desde ese cursor (sirve para releer).

   La posición guardada solo avanza (`max`). La primera lectura de una familia sin posición empieza 24 h atrás.
6. **Horario de silencio con horas enteras** (`dot_quiet_start_hour`, `dot_quiet_end_hour`). El registro no tiene un tipo hora y `getNumber` solo maneja números. Cada tipo tiene una política fija:
   - `siempre`: sale aunque sea horario de silencio;
   - `retener`: `visibleDesde` = fin del silencio;
   - `descartar`: no se genera en horario de silencio.
7. **Ruido: dedupe, tope por hora y agrupación.** Hay tres mecanismos:
   - al escribir, `dedupeKey` deduplica;
   - el tope por hora de §5.5 se aplica a todos los tipos no urgentes (no solo a `cliente_inconforme`): pasado `dot_alerts_max_per_type` (3) en la última hora, la fila se guarda con `agrupada: true`;
   - al leer, cada página devuelve como máximo ese mismo número de ítems detallados por tipo, y el resto, junto con las agrupadas, va en `agrupadas` (tipo, cantidad, ids).

   Las urgentes nunca se marcan `agrupada`.
8. **Anomalías de caja** (además del descuadre de §5.5):
   - `caja_efectivo_alto`: el efectivo esperado de un turno abierto supera `cash.forcedDropAbove`, un setting que ya existe y que hoy no se aplica en ningún lado;
   - `caja_turno_prolongado`: un turno lleva abierto más de `dot_cash_shift_max_hours`.

   No hay ningún concepto de "cajón" en el código; ver las preguntas abiertas.
9. **Ocupación alta** (`ocupacion_alta`): un detector cuenta las mesas `OCCUPIED` entre las mesas de cada sucursal, con la misma fórmula que `ReportService.getDashboardStats` (`report.service.ts:232-241`), pero con una consulta agrupada propia. Usa histéresis de 10 puntos y vence a las 2 h.
10. **Caída del NPS** (`nps_en_baja`): un detector compara cada hora los últimos 7 días locales con los 7 anteriores, con un mínimo de respuestas. Sale como máximo una vez por día por sucursal y por empresa.
11. **Las novedades de RH usan el gate de `ver_solicitud`** (`hr.workforce.read` + `isCompanyWide`), no el de `listar_pendientes` (`hr.workforce.self`, con respaldo para todos los roles). La novedad señala una solicitud concreta. Esto cumple "permiso de RH" de §5.5.
12. **Informe diario de ventas: no se añade nada.** `resumen_ventas` ya tiene `periodo: 'hoy'|'ayer'|'semana'|'mes'`, día operativo (turno abierto desde ayer) y desglose por sucursal (`tools/resumen-ventas.ts`). El informe nocturno es una tarea programada del dot que llama `resumen_ventas` con `periodo: 'hoy'` a las 23:00 (§5.8). Los informes no son novedades (§5.5).
13. **Latido de Fase 3 (`CANAL_CAIDO`).** Con el plan B no hay suscripción ni entrega. La condición de §5.6 se reduce a: hay una conexión activa con más de 24 h y nadie ha llamado `novedades` en 24 h. Se muestra como aviso de banner y `logDot`. No hay correo (decisión D-F1-1 de Fase 1).
14. **Entrega a lo sumo una vez.** El cursor de la familia se guarda al final de una llamada correcta y dentro del presupuesto. Si la respuesta se pierde después, el dot puede releer con el `cursor` anterior (`desde`).

## Global Constraints

- `DOT_CONNECTOR_ENABLED` apagado ⇒ los ganchos vuelven antes de cualquier `require`, consulta o escritura; los detectores no arrancan; la tool no existe porque el conector no se monta. El flag se lee en cada llamada con `parseDotConnectorFlag(process.env.DOT_CONNECTOR_ENABLED) === true` (`dot-connector/flag.ts`).
- Ningún gancho cambia el resultado, el status, el mensaje ni el orden de efectos de la operación de negocio. Todos corren **después** del commit, con `try/catch` total y `logDot('novedad_error', { tipo, error: nombre })`, sin datos del negocio en el log.
- `DotNovedad.datos` guarda **solo ids y números**: nada de nombres, comentarios, motivos ni teléfonos. Los nombres se resuelven al leer con `where: { id, companyId }` y salen por `untrustedFields`. Nunca salen `comment`, `contactPhone`, `reason`, `notes` ni `decisionReason`.
- `companyId` sale solo del token. El cursor no contiene la empresa, y toda consulta de la bandeja filtra por `companyId` del contexto.
- `dedupeKey` es `VarChar(191)` y única por `(companyId, dedupeKey)`. Si el insert falla con P2002, cuenta como éxito silencioso.
- Retención: las novedades se borran a los 30 días de `creadoEn`; los estados de detector, a los 30 días de `actualizadoEn`.
- Migración nueva y propia: `server/prisma/migrations/20261210000000_dot_novedades/`. SQL escrito a mano y generado con `prisma migrate diff` contra una copia del schema de `HEAD`. **Nunca** correr `migrate dev`, `reset` ni `migrate deploy` contra una BD que no termine en `_test`. **No se alteran tablas de Fase 1 ni de Fase 2** (Fase 2 añade `familyExpiresAt` a `OAuthGrant`); las relaciones nuevas son back-relations en `Company` y `OAuthGrant`.
- Settings nuevos en `SETTINGS_REGISTRY`, sección `asistente-ia`, grupo `seguridad`. Si Fase 2 ya creó la sección, solo se añaden las claves; si no, la crea esta fase con `{ id: 'asistente-ia', group: 'seguridad', title: 'Asistente IA', description: 'Topes y avisos del asistente de ChatGPT.' }`.
- Detectores en proceso, como el mantenimiento de Fase 1: una sola instancia, `timer.unref()`, sin solapar ciclos, y el error de un detector no detiene a los demás. Con varias instancias, la unicidad de `dedupeKey` evita duplicados.
- La tool `novedades` usa `readOnlyHint: true`, `openWorldHint: false`, `datosA` y `AuditLog` `DOT_TOOL_READ`; todo eso sale del wrapper de `registerReadTools`, que no se modifica.
- Pruebas unitarias en `server/src/tests/unit/dot-connector/**` con `jest.spyOn(prisma.x, 'm')` dentro de `beforeEach` o del `it` (`resetMocks`/`restoreMocks: true`). Pruebas de integración en `server/src/tests/integration/dot-connector/**`, sobre una BD `_test` desechable con `npm run test:integration` (`scripts/run-migrated-integration-tests.ts`).
- Copy en español; textos fijos exactos donde el plan los da.

## Review Focus

1. **Una novedad retenida por el silencio no debe perderse** detrás de una urgente posterior. Ejemplo: stock a las 23:30 (visible a las 07:00) y caja forzada a las 23:45; el dot lee a las 23:50 y a las 07:05. Si el cursor ordenara por id, el stock se saltaría. Prueba en Task 7: `retenida antes de una urgente sale en la lectura de las 07:05`.
2. **La bandeja falla y la operación de negocio sigue igual.** `prisma.dotNovedad.create` lanza, o tarda y luego lanza, durante `OvertimeService.create`, `LeaveRequestService.submit`, `closeShiftWithArqueo` y `SurveyService.submit`. Se espera el mismo valor devuelto y, en el cierre rechazado, el mismo `CashError` 403 con el mismo código y mensaje. Pruebas en Task 3 y Task 4.
3. **El silencio cruza la medianoche en la zona de la empresa** (23 → 7 en `America/Managua`, con el servidor en UTC); además, inicio igual a fin desactiva el silencio. Prueba en Task 2: `tabla de silencio`.
4. **Reintento idempotente de horas extra** (misma `Idempotency-Key`) y `submit` repetido: no hay segunda novedad. Prueba en Task 3: `replay idempotente no duplica`.
5. **El dot nunca vuelve a leer y el canal muere en silencio.** Debe aparecer el aviso `CANAL_CAIDO`, que desaparece con la siguiente lectura. Prueba en Task 8.

---

### Task 1: Persistencia de novedades (modelos, migración, repositorio, settings) — *juicio en el modelo; SQL mecánico*

**Files:**
- Modify: `server/prisma/schema.prisma` (3 modelos nuevos; back-relations en `Company` y `OAuthGrant`)
- Create: `server/prisma/migrations/20261210000000_dot_novedades/migration.sql`
- Create: `server/src/dot-connector/novedades/constantes.ts`, `server/src/dot-connector/novedades/repo.ts`
- Modify: `server/src/constants/settings-registry.ts` (sección si falta y 8 claves)
- Test: `server/src/tests/unit/dot-connector/novedades-settings.test.ts`, `server/src/tests/integration/dot-connector/novedades-repo.integration.test.ts`

**Interfaces:**
- Produces:
  - Modelos Prisma:
    - `DotNovedad { id Int @id @default(autoincrement()), companyId Int, tipo String @db.VarChar(40), branchId Int?, datos Json, dedupeKey String @db.VarChar(191), urgente Boolean, agrupada Boolean @default(false), creadoEn DateTime @default(now()) @db.DateTime(3), visibleDesde DateTime @db.DateTime(3), venceEn DateTime? @db.DateTime(3); company Company @relation(onDelete: Cascade); @@unique([companyId, dedupeKey]); @@index([companyId, visibleDesde, id]); @@index([creadoEn]) }`. `branchId` no lleva FK: si se borra una sucursal, la novedad sigue y sale con `sucursal: null`.
    - `DotDetectorEstado { id Int @id @default(autoincrement()), companyId Int, clave String @db.VarChar(191), activo Boolean @default(false), valor Json?, actualizadoEn DateTime @updatedAt @db.DateTime(3); company Company @relation(onDelete: Cascade); @@unique([companyId, clave]); @@index([actualizadoEn]) }`
    - `DotNovedadesCursor { familyId String @id @db.Char(36), companyId Int, visibleDesde DateTime @db.DateTime(3), ultimoId Int, leidoEn DateTime @db.DateTime(3); grant OAuthGrant @relation(fields: [familyId], references: [familyId], onDelete: Cascade); @@index([companyId, leidoEn]) }`
  - `constantes.ts`:

    | Constante | Valor |
    |---|---|
    | `DETECTOR_TICK_MS` | 300_000 |
    | `BARRIDO_EVERY_MS` | 300_000 |
    | `OCUPACION_EVERY_MS` | 300_000 |
    | `STOCK_EVERY_MS` | 900_000 |
    | `CAJA_EVERY_MS` | 900_000 |
    | `NPS_EVERY_MS` | 3_600_000 |
    | `BARRIDO_VENTANA_MS` | 7_200_000 |
    | `RETENCION_MS` | 2_592_000_000 (30 días) |
    | `SETTLE_MS` | 5000 |
    | `PRIMERA_LECTURA_MS` | 86_400_000 |
    | `CANAL_CAIDO_MS` | 86_400_000 |
    | `NOVEDADES_DEFAULT` | 25 |
    | `NOVEDADES_MAX` | 50 |
    | `OCUPACION_HISTERESIS` | 10 |
    | `OCUPACION_VENCE_MS` | 7_200_000 |
    | `STOCK_MAX_ITEMS` | 20 |
    | `NPS_VENTANA_DIAS` | 7 |
    | `AGRUPADAS_MAX_IDS` | 50 |

  - `repo.ts`. Todas las funciones aceptan `db = prisma` al final y reciben `now` inyectado.

    | Función | Contrato |
    |---|---|
    | `insertNovedad(row: NovedadNueva, db?): Promise<'creada' \| 'duplicada'>` | `create`; P2002 → `'duplicada'`; cualquier otro error se relanza (lo atrapa `emit`) |
    | `leerPagina(companyId, desde: { visibleDesde: Date; id: number }, now, limite): Promise<DotNovedad[]>` | `where: { companyId, visibleDesde: { lte: now - SETTLE_MS }, OR: [{ visibleDesde: { gt: desde.visibleDesde } }, { visibleDesde: desde.visibleDesde, id: { gt: desde.id } }] }`, `orderBy: [{ visibleDesde: 'asc' }, { id: 'asc' }]`, `take: limite` |
    | `leerCursor(familyId)` / `guardarCursor(familyId, companyId, pos, now)` | `guardarCursor` hace upsert con `leidoEn = now`; la posición solo avanza (si `pos` es menor que la guardada, conserva la guardada) |
    | `leerEstado(companyId, clave)` / `guardarEstado(companyId, clave, activo, valor)` | upsert por `(companyId, clave)` |
    | `listarEstados(companyId, prefijo): Promise<Map<string, DotDetectorEstado>>` | `where: { companyId, clave: { startsWith: prefijo } }`; una consulta, sin N+1 |
    | `contarRecientes(companyId, tipo, desde: Date): Promise<number>` | `count` de `DotNovedad` por `{ companyId, tipo, creadoEn ≥ desde }` (tope por hora, Task 2) |
    | `empresasConConexion(now): Promise<number[]>` | `companyId` distintos de `OAuthGrant` con `revokedAt: null` |
    | `ultimaLecturaDeEmpresa(companyId): Promise<Date \| null>` | `max(leidoEn)` de los cursores de familias activas de la empresa |
    | `purgarNovedades(now): Promise<number>` | borra `DotNovedad.creadoEn < now - RETENCION_MS` y `DotDetectorEstado.actualizadoEn < now - RETENCION_MS` |

    `NovedadNueva = { companyId; tipo: TipoNovedad; branchId: number | null; datos: Record<string, number | boolean | null | number[] | Array<Record<string, number>>>; dedupeKey; urgente; agrupada: boolean; visibleDesde; venceEn: Date | null }`. `TipoNovedad` se define en Task 2; aquí basta un `string` con el tipo importado después.
  - Settings (`D({...})`; todas `type: 'integer'`):

    | Clave | Default | min–max | branchable | Etiqueta / descripción |
    |---|---|---|---|---|
    | `dot_quiet_start_hour` | 23 | 0–23 | no | "Inicio del silencio" / "Hora local desde la que los avisos no urgentes esperan. Igual al fin = sin silencio." |
    | `dot_quiet_end_hour` | 7 | 0–23 | no | "Fin del silencio" / "Hora local a la que salen los avisos retenidos." |
    | `dot_alerts_max_per_type` | 3 | 1–20 | no | "Avisos por tipo" / "Máximo de avisos detallados por tipo, por hora y por revisión; los demás se resumen en uno solo." |
    | `dot_nps_low_score` | 6 | 0–9 | no | "Calificación de cliente inconforme" / "Una encuesta con NPS igual o menor genera aviso." |
    | `dot_nps_drop_points` | 15 | 0–200 | no | "Caída de NPS que avisa" / "Puntos de caída de 7 días contra los 7 anteriores. 0 = apagado." |
    | `dot_nps_min_responses` | 10 | 1–1000 | no | "Respuestas mínimas para comparar NPS" / "En cada periodo." |
    | `dot_occupancy_high_pct` | 90 | 0–100 | sí | "Ocupación alta" / "Porcentaje de mesas ocupadas que genera aviso. 0 = apagado." (`suffix: '%'`) |
    | `dot_cash_shift_max_hours` | 14 | 0–72 | sí | "Turno de caja prolongado" / "Horas abierto que generan aviso. 0 = apagado." (`suffix: 'h'`) |

- [ ] **Step 1: Escribir las pruebas que fallan**

`novedades-settings.test.ts`:
- `las 8 claves existen con sus defaults`: `SettingsScopeService.getNumber(1, null, k)`, con las filas de settings simuladas vacías, devuelve el default de la tabla.
- `la sección asistente-ia existe una sola vez`.

`novedades-repo.integration.test.ts` (empresas A y B sembradas, cada una con un `OAuthGrant` activo):
- `insertNovedad duplicada → 'duplicada' y una sola fila`.
- `la misma dedupeKey en A y en B → dos filas`.
- `leerPagina ordena por (visibleDesde, id) y excluye visibleDesde > now - 5 s`.
- `leerPagina de A nunca devuelve filas de B, aunque el cursor sea anterior a todas`.
- `guardarCursor no retrocede`.
- `borrar el grant borra el cursor (cascade)`.
- `purgarNovedades borra solo lo de más de 30 días`.
- `empresasConConexion excluye las revocadas`.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs src/tests/unit/dot-connector/novedades-settings` → FAIL.
- [ ] **Step 3: Implementar.**
  1. Escribir los modelos.
  2. Generar el SQL sin tocar ninguna BD: copiar `git show HEAD:server/prisma/schema.prisma` al scratchpad y correr `npx prisma migrate diff --from-schema-datamodel <copia> --to-schema-datamodel prisma/schema.prisma --script > prisma/migrations/20261210000000_dot_novedades/migration.sql`. Revisar que solo cree las 3 tablas, sus índices y sus FKs.
  3. `npx prisma generate`.
- [ ] **Step 4:** `cd server && npx jest --config jest.unit.config.cjs src/tests/unit/dot-connector/novedades-settings && npm run typecheck` → PASS. `cd server && npm run test:integration -- src/tests/integration/dot-connector/novedades-repo` → `verify-restored-database` sin drift y suite PASS.
- [ ] **Step 5: Commit** — `feat(dot): bandeja de novedades, estado de detectores, cursor por familia y settings de avisos`

---

### Task 2: Catálogo de tipos, horario de silencio y `emitirNovedad` con fachada inerte — *juicio*

**Files:**
- Create: `server/src/dot-connector/novedades/catalogo.ts`, `silencio.ts`, `emit.ts`, `server/src/dot-connector/novedades/ganchos.ts` (fachada)
- Test: `server/src/tests/unit/dot-connector/novedades-silencio.test.ts`, `novedades-emit.test.ts`

**Interfaces:**
- Consumes: `repo.ts` y las constantes (Task 1); `findActiveGrantOfCompany` (`dot-connector/repo.ts`); `parseDotConnectorFlag`; `SettingsScopeService.getNumber`; `SettingService.getTimezone`; `getZonedParts` (`utils/timezone.ts`); `logDot`.
- Produces:
```ts
// catalogo.ts
export type TipoNovedad = 'solicitud_rh_nueva' | 'caja_descuadrada' | 'caja_efectivo_alto' | 'caja_turno_prolongado'
  | 'stock_critico' | 'cliente_inconforme' | 'nps_en_baja' | 'ocupacion_alta';
export type PoliticaSilencio = 'siempre' | 'retener' | 'descartar';
export interface DefTipo { tipo: TipoNovedad; titulo: string; urgente: boolean; silencio: PoliticaSilencio; venceMs: number | null; tool: string }
export const CATALOGO: Record<TipoNovedad, DefTipo>;
// silencio.ts
export function enSilencio(now: Date, tz: string, inicio: number, fin: number): boolean;
export function finDelSilencio(now: Date, tz: string, inicio: number, fin: number): Date; // próximo instante local fin:00 ≥ now
// emit.ts (solo se carga con el flag encendido)
export async function emitirNovedad(e: { companyId: number; tipo: TipoNovedad; branchId: number | null; datos: NovedadNueva['datos']; dedupeKey: string }, now?: Date): Promise<'creada' | 'duplicada' | 'omitida' | 'error'>;
// ganchos.ts: fachada; solo importa ../flag y ../log
export const dotNovedades: {
  solicitudRh(companyId: number, tipo: 'HORAS_EXTRA' | 'PERMISO', id: number): Promise<void>; // la sucursal la resuelve emit.ts
  cajaDescuadrada(companyId: number, turnoId: number, d: { diferencia: number; tolerancia: number; forzado: boolean }): Promise<void>;
  clienteInconforme(companyId: number, encuestaId: number, branchId: number, nps: number): Promise<void>;
};
```

**`CATALOGO`** (títulos exactos):

| tipo | titulo | urgente | silencio | venceMs | tool (gate) |
|---|---|---|---|---|---|
| `solicitud_rh_nueva` | "Solicitud de RH nueva" | sí | siempre | null | `ver_solicitud` |
| `caja_descuadrada` | "Caja descuadrada" | sí | siempre | null | `estado_cajas` |
| `caja_efectivo_alto` | "Mucho efectivo en caja" | sí | siempre | null | `estado_cajas` |
| `caja_turno_prolongado` | "Turno de caja abierto demasiado tiempo" | no | retener | null | `estado_cajas` |
| `stock_critico` | "Productos bajo el mínimo" | no | retener | null | `alertas_inventario` |
| `cliente_inconforme` | "Cliente inconforme" | no | retener | null | `resumen_nps` |
| `nps_en_baja` | "El NPS bajó" | no | retener | null | `resumen_nps` |
| `ocupacion_alta` | "Ocupación alta" | no | descartar | `OCUPACION_VENCE_MS` | `ocupacion` |

Reglas de **`emitirNovedad`**. Nunca lanza.
1. Si no hay `findActiveGrantOfCompany(companyId)`, devuelve `'omitida'`.
2. Lee `tz = SettingService.getTimezone(companyId)`, y también `inicio` y `fin` con `getNumber(companyId, null, …)`.
3. `now` (inyectable) solo decide el silencio y el vencimiento. **`visibleDesde` nunca es anterior al reloj real del insert** (`ahora = new Date()` justo antes de `insertNovedad`). Un detector que tarda más que `SETTLE_MS` no puede escribir detrás de un cursor ya guardado. La visibilidad depende de la política del tipo:
   - `siempre`: `visibleDesde = ahora`;
   - `retener`: `enSilencio(now)` ? `max(ahora, finDelSilencio)` : `ahora`;
   - `descartar` en silencio: devuelve `'omitida'`.
4. `venceEn = venceMs ? now + venceMs : null`.
5. **Tope por hora** (§5.5, "máx. 3/hora por empresa", aplicado a todos los tipos no urgentes): si `contarRecientes(companyId, tipo, now - 1 h) ≥ dot_alerts_max_per_type`, la fila se inserta con `agrupada: true`. No se pierde: la tool la resume en `agrupadas`.
6. `insertNovedad`.
7. Cualquier error da `logDot('novedad_error', { tipo, error: error.name })` y devuelve `'error'`.

**`ganchos.ts`**:
- Solo importa `../flag` y `../log`; nunca `prisma` ni servicios.
- Cada función empieza con `if (parseDotConnectorFlag(process.env.DOT_CONNECTOR_ENABLED) !== true) return;`.
- Después hace `require('./emit')` (carga diferida) dentro de `try/catch` total y delega en una función de `emit.ts`. Esa función hace las consultas que falten y arma `dedupeKey` y `datos`:
  - `solicitudRh`: `claveRh(tipo, id)` = `rh:<tipo>:<id>`, datos `{ id, permiso: tipo === 'PERMISO' }`.
  - `cajaDescuadrada`: `claveCaja(turnoId, forzado ? 'FORZADO' : 'RECHAZADO')` = `caja:<turnoId>:<motivo>`, datos `{ turnoId, diferencia, tolerancia, forzado }`. El `branchId` se busca en `emit.ts` con `prisma.cashShift.findFirst({ where: { id, companyId }, select: { cashRegister: { select: { branchId: true } } } })`.
  - `clienteInconforme`: solo si `nps <= getNumber(companyId, null, 'dot_nps_low_score')`. `claveEncuesta(id)` = `nps:resp:<id>`, datos `{ encuestaId, nps }`.
- `ganchos.ts` exporta además las funciones puras `claveRh`, `claveCaja` y `claveEncuesta`, que reutiliza el barrido de Task 5.

- [ ] **Step 1: Escribir las pruebas que fallan**

`novedades-silencio.test.ts`, `tabla de silencio` (`it.each`, tz `America/Managua` = UTC−6):

| Hora local | inicio–fin | `enSilencio` | `finDelSilencio` |
|---|---|---|---|
| 23:30 | 23–7 | true | 07:00 del día siguiente (13:00Z) |
| 06:59 | 23–7 | true | 07:00 de ese mismo día |
| 07:00 | 23–7 | false | — |
| 22:59 | 23–7 | false | — |
| 03:00 | 1–5 | true | — |
| 06:00 | 1–5 | false | — |
| cualquier hora | 7–7 | false (silencio desactivado) | — |

- `tz inválida → se usa UTC, no lanza`.

`novedades-emit.test.ts`:
- `flag apagado: ningún gancho llama prisma ni requiere ./emit`. Con `jest.isolateModules`, `jest.doMock('../../../dot-connector/novedades/emit', () => { throw new Error('no debe cargarse') })` y espías en `prisma.dotNovedad.create`, `prisma.oAuthGrant.findFirst` y `prisma.cashShift.findFirst`: ninguno se llama y las tres funciones resuelven `undefined`.
- `sin conexión activa → 'omitida' sin insert`.
- `retener en silencio → visibleDesde = fin del silencio, urgente false`.
- `siempre en silencio → visibleDesde = now`.
- `descartar en silencio → 'omitida'`.
- `ocupacion_alta → venceEn = now + 2 h`.
- `now inyectado 10 min en el pasado y fuera de silencio → visibleDesde = reloj real, no now`.
- `cuarta cliente_inconforme de la hora con tope 3 → agrupada: true; una caja_descuadrada urgente nunca se agrupa`.
- `P2002 → 'duplicada'`.
- `create lanza → 'error', logDot('novedad_error') sin datos del negocio, y el gancho resuelve sin lanzar`.
- `getNumber lanza → el gancho resuelve sin lanzar`.
- `clienteInconforme con nps 7 y umbral 6 → sin insert`.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/novedades-silencio dot-connector/novedades-emit` → FAIL.
- [ ] **Step 3: Implementar.** `finDelSilencio`: con `getZonedParts(now, tz)`, si la hora local es menor que `fin`, el destino es `fin:00` de hoy; si no, de mañana. Se convierte a UTC con el mismo helper que usa `parseZonedDateStart` (`utils/timezone.ts:191`) más `fin` horas.
- [ ] **Step 4:** el mismo comando → PASS; `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** — `feat(dot): catálogo de novedades, horario de silencio y fachada de ganchos inerte con el flag apagado`

---

### Task 3: Ganchos de RH y encuestas — *juicio (no cambiar el negocio)*

**Files:**
- Modify: `server/src/services/hr-workforce.service.ts`:
  - `OvertimeService.create` (:1433-1495): `const value = await idempotent({...}); await dotNovedades.solicitudRh(companyId, 'HORAS_EXTRA', value.id); return value;`. `overtimeApi` (:245) expone `id`.
  - `LeaveRequestService.submit` (:1866-1888): `const result = await prisma.$transaction(...)`; después, `await dotNovedades.solicitudRh(companyId, 'PERMISO', id); return result;`.
  - La sucursal no se pasa (`leaveRequestApi` no expone `branchId`). La resuelve `emit.ts` con la regla de `listar_pendientes`: horas extra → `dailySummary.branchId ?? user.branchId`; permiso → `leaveRequest.branchId`, siempre con `where: { id, companyId }`.
- Modify: `server/src/services/survey.service.ts:362-382` (`submit`): después del `create` correcto y antes del `return` con `created: true`, `await dotNovedades.clienteInconforme(actor.companyId, row.id, order.branchId, input.nps)`. El camino `created: false` (incluido P2002) no llama nada.
- Test: `server/src/tests/unit/dot-connector/ganchos-rh-encuestas.test.ts`, `server/src/tests/integration/dot-connector/ganchos-rh-encuestas.integration.test.ts`

**Interfaces:**
- Consumes: `dotNovedades` (Task 2).
- Produces: nada nuevo; Fase 2 no depende de esto.

- [ ] **Step 1: Escribir las pruebas que fallan**

Unitarias (`dotNovedades` simulado con `jest.spyOn`):
- `OvertimeService.create llama solicitudRh después de idempotent con el id creado`.
- `si solicitudRh rechaza (simulado), create devuelve el mismo valor`. La fachada no lanza, pero se prueba el contrato.
- `LeaveRequestService.submit llama solicitudRh con branchId de la solicitud`.
- `SurveyService.submit con created=false no llama clienteInconforme`.

Integración (BD real, empresas A y B, A con grant activo, `DOT_CONNECTOR_ENABLED='true'` fijado en el `it`):
- `horas extra creada → una DotNovedad solicitud_rh_nueva de A con datos { id, permiso: false } y sin texto`.
- `replay idempotente no duplica`: el mismo `idempotencyKey` dos veces → 1 fila.
- `permiso enviado → solicitud_rh_nueva con permiso: true`.
- `encuesta nps 3 → cliente_inconforme; nps 8 → nada`.
- `encuesta con createdAt atrasado (order.closedAt de ayer) → visibleDesde = ahora, no ayer`.
- `empresa B sin grant → ninguna fila`.
- `flag apagado → la operación funciona igual y no hay filas`.
- `bandeja rota`: `jest.spyOn(prisma.dotNovedad, 'create').mockRejectedValue(new Error('x'))`. `OvertimeService.create`, `submit` y `SurveyService.submit` devuelven lo mismo que con la bandeja sana, y la solicitud o la encuesta queda guardada.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/ganchos-rh-encuestas` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** el comando unitario → PASS; `cd server && npm run test:integration -- src/tests/integration/dot-connector/ganchos-rh-encuestas` → PASS. `cd server && npx jest --config jest.unit.config.cjs hr-workforce survey` → PASS sin cambios en las pruebas existentes.
- [ ] **Step 5: Commit** — `feat(dot): novedades de solicitudes de RH y clientes inconformes, después del commit`

---

### Task 4: Ganchos del cierre de caja (forzado y rechazado) — *juicio (el error debe salir intacto)*

**Files:**
- Modify: `server/src/services/cash-arqueo.service.ts:322-462` (`closeShiftWithArqueo`)
- Test: `server/src/tests/unit/dot-connector/ganchos-caja.test.ts`, `server/src/tests/integration/dot-connector/ganchos-caja.integration.test.ts`

**Interfaces:**
- Consumes: `dotNovedades.cajaDescuadrada` (Task 2), `classifyCashDifference`.

Reglas:
- **Forzado.** Guardar el resultado de `prisma.$transaction(...)` en `updatedShift`. Si `updatedShift.forceClosed === true`: `await dotNovedades.cajaDescuadrada(companyId, shiftId, { diferencia: Number(updatedShift.difference), tolerancia: preview.tolerance, forzado: true })`. Después, `return updatedShift`.
- **Rechazado a un cajero.** Solo cuenta si `!isAdminOverride` y el error es el `CashError` 403 `CASH_DIFF_EXCEEDS_TOLERANCE`, en sus dos sitios (antes de la transacción, :375, y dentro, :417). Un ADMIN sin `forceClose` no genera novedad: es el paso previo a forzar.
  - Implementación: declarar `let rechazo: { diferencia: number; tolerancia: number } | null = null` **antes** del `try`. Fijarlo solo justo antes de los dos `throw` del cajero (`if (!isAdminOverride) { rechazo = { diferencia: preview.difference | currentSummary.difference, tolerancia: preview.tolerance }; throw … }`). Luego: `catch (e) { if (rechazo) await dotNovedades.cajaDescuadrada(companyId, shiftId, { ...rechazo, forzado: false }); throw e; }`. El `catch` no usa variables declaradas dentro del `try`.
  - El gancho corre fuera de la transacción porque el `throw` interno ya la revirtió. Lo que se relanza es **el mismo objeto** de error.
- "Uno por turno" del spec: como mucho una novedad `RECHAZADO` y una `FORZADO` por turno (`dedupeKey`). Los intentos rechazados repetidos no se duplican.

- [ ] **Step 1: Escribir las pruebas que fallan**

Unitarias (`dotNovedades.cajaDescuadrada` espiado; `previewClose` y Prisma simulados):
- `cajero fuera de tolerancia → rechaza con el mismo CashError (code, status 403, message BLIND_EXCEEDS_MESSAGE) y llama cajaDescuadrada forzado:false`.
- `el error relanzado es la misma instancia` (`toBe`).
- `ADMIN sin forceClose fuera de tolerancia → 403 igual y sin llamada`.
- `ADMIN con forceClose → llama con forzado:true después de la transacción`.
- `cierre cuadrado → sin llamada`.
- `CASH_NOTE_REQUIRED → sin llamada`.

Integración (BD real, A con grant):
- `cierre forzado → caja_descuadrada { forzado: true, diferencia }`.
- `dos rechazos del cajero y luego el forzado del ADMIN → 2 filas (RECHAZADO, FORZADO)`.
- `bandeja rota → el cierre forzado queda guardado y la respuesta es igual; el rechazo sigue siendo el mismo 403`.
- `flag apagado → sin filas`.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/ganchos-caja` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** el comando unitario → PASS; `cd server && npx jest --config jest.unit.config.cjs cash` → PASS sin tocar las pruebas existentes; `cd server && npm run test:integration -- src/tests/integration/dot-connector/ganchos-caja` → PASS.
- [ ] **Step 5: Commit** — `feat(dot): novedad de caja descuadrada en cierre forzado o rechazado al cajero`

---

### Task 5: Motor de detectores, barrido de respaldo y stock crítico — *juicio*

**Files:**
- Create: `server/src/dot-connector/novedades/detectores/index.ts` (motor), `barrido.ts`, `stock.ts`
- Modify: `server/src/index.ts:119-123` (junto a `startDotMaintenance`: `stopDotDetectors = startDotDetectors(dotConnector)`; detenerlo en `:142`)
- Test: `server/src/tests/unit/dot-connector/detectores-motor.test.ts`, `server/src/tests/integration/dot-connector/detectores-barrido-stock.integration.test.ts`

**Interfaces:**
- Consumes: `emitirNovedad`, `repo.ts` (Task 1-2), `StockAlertService.getLowStockProductsPaged` (`stock-alert.service.ts:76`, la misma regla que `alertas_inventario`), `SettingService.getTimezone`, `zonedDateKey`, `sha256Hex`.
- Produces:
```ts
export interface Detector { nombre: string; cadaMs: number; correr(companyId: number, now: Date): Promise<number> } // devuelve las novedades creadas
export const DETECTORES: Detector[]; // barrido, stock (Task 5) + ocupacion, nps, caja (Task 6)
export async function correrDetectores(now: Date, deps?: { detectores?: Detector[]; ultimaCorrida?: Map<string, number> }): Promise<Record<string, number>>;
export function startDotDetectors(h: DotConnectorHandle, deps?: { now?: () => Date }): () => void;
```

Reglas:
- **Motor.**
  - `correrDetectores` toma `empresasConConexion(now)`. Por cada detector cuya `cadaMs` ya se cumplió (la `ultimaCorrida` vive en memoria) y por cada empresa, corre `correr` dentro de `try/catch`; un error da `logDot('detector_error', { detector, companyId, error: nombre })`.
  - `startDotDetectors` sigue el patrón de `startDotMaintenance`: tick cada `DETECTOR_TICK_MS`, `unref`, sin solapar y con una primera corrida diferida 60 s para no cargar el arranque. Devuelve la función que lo detiene.
- **Barrido** (`cadaMs` = `BARRIDO_EVERY_MS`), red de seguridad de los ganchos:
  - `overtimeRequest` con `{ companyId, status: 'PENDING', createdAt ≥ now - BARRIDO_VENTANA_MS }` y `leaveRequest` con `{ companyId, status: 'PENDING', submittedAt ≥ … }`: `emitirNovedad` con la misma `dedupeKey` que el gancho (`rh:HORAS_EXTRA:<id>` / `rh:PERMISO:<id>`). El `branchId` se resuelve igual que `listar_pendientes`: `dailySummary.branchId ?? user.branchId` y `leaveRequest.branchId`.
  - `cashShift` con `{ companyId, forceClosed: true, endDate ≥ now - BARRIDO_VENTANA_MS }` → `caja:<id>:FORZADO`. La tolerancia sale de `CashArqueoService.resolveTolerance`.
  - Encuestas: estado `barrido:encuestas` con `valor: { ultimoId }`. La primera vez se inicializa con el `max(id)` actual sin emitir nada. Después, `surveyResponse` con `{ companyId, id > ultimoId, nps ≤ dot_nps_low_score }` → `nps:resp:<id>`, y se guarda el nuevo `ultimoId` (por id, no por `createdAt`, que puede venir atrasado).
  - Las claves deben ser idénticas a las de los ganchos de Task 2: deben vivir como funciones exportadas de `ganchos.ts` (`claveRh`, `claveCaja`, `claveEncuesta`) para no duplicarlas a mano.
- **Stock** (`cadaMs` = `STOCK_EVERY_MS`):
  1. `getLowStockProductsPaged(companyId, { skip: 0, take: 500 })`. Si `total > 500`, se registra en log y se trabaja con los 500.
  2. `hoy = zonedDateKey(now, tz)`.
  3. Por producto bajo mínimo, el estado `stock:<productId>` (`valor: { fecha }`) decide si es nuevo: no había estado, `activo` era false o `valor.fecha !== hoy`.
  4. Los productos que salieron del mínimo pasan a `activo: false`. Se recorren los estados `stock:%` activos de la empresa que no están en la lista.
  5. Si hay nuevos: **una** novedad `stock_critico` con `datos: { productos: [{ productoId, existencia, minimo }] (≤ STOCK_MAX_ITEMS), total: nuevos.length }`, `branchId: null` y `dedupeKey = stock:<hoy>:<sha256Hex(ids ordenados).slice(0,16)>`.
  6. Se marcan los nuevos como `activo: true, valor: { fecha: hoy }` **solo si** la emisión no dio `'error'`.

- [ ] **Step 1: Escribir las pruebas que fallan**

`detectores-motor.test.ts` (detectores falsos, reloj inyectado):
- `respeta cadaMs: stock no corre dos veces en 15 min`.
- `un detector que lanza no impide a los demás ni a otras empresas`.
- `sin empresas con conexión no corre ningún detector`.
- `startDotDetectors no solapa ciclos y stop() detiene`.

`detectores-barrido-stock.integration.test.ts` (A con grant, B sin grant):
- `barrido crea la novedad de una horas extra PENDING sin novedad y no duplica la del gancho`.
- `barrido ignora solicitudes ya decididas y de más de 2 h`.
- `barrido de encuestas: la primera corrida no emite; una detractora nueva sí`.
- `stock: dos productos bajo mínimo → una novedad con 2; segunda corrida igual → nada; un tercero → una novedad con 1`.
- `stock: un producto que sube y vuelve a bajar el mismo día → vuelve a avisar` (estado inactivo de por medio).
- `stock: el mismo producto bajo mínimo al día siguiente → vuelve a avisar`.
- `emisión con error → el estado no se marca y la siguiente corrida reintenta`.
- `B sin grant → nada`.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/detectores-motor` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** el comando unitario → PASS; `cd server && npm run test:integration -- src/tests/integration/dot-connector/detectores-barrido-stock` → PASS; `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** — `feat(dot): motor de detectores, barrido de respaldo de los ganchos y stock crítico`

---

### Task 6: Detectores de ocupación, caída del NPS y anomalías de caja — *juicio en umbrales; consultas mecánicas*

**Files:**
- Create: `server/src/dot-connector/novedades/detectores/ocupacion.ts`, `nps.ts`, `caja.ts`; Modify: `detectores/index.ts` (`DETECTORES`)
- Test: `server/src/tests/unit/dot-connector/detectores-umbrales.test.ts`, `server/src/tests/integration/dot-connector/detectores-umbrales.integration.test.ts`

**Interfaces:**
- Consumes: Task 5 (`Detector`), `npsSummary` (`utils/nps.ts:11`), `CashArqueoService.getShiftDetails(shiftId, companyId)` (`amounts.expectedEndAmount`), `SettingsScopeService.getNumber(companyId, branchId, key)`, `parseZonedDateStart` y `addDaysKey`.
- Produces: `export function tasaOcupacion(ocupadas: number, total: number): number`, con la misma fórmula que `report.service.ts:241`.

Reglas:
- **Ocupación** (`OCUPACION_EVERY_MS`):
  - En horario de silencio solo se actualiza el estado.
  - `prisma.table.groupBy({ by: ['branchId', 'status'], where: { companyId }, _count: { _all: true } })`, solo sucursales activas de la empresa.
  - Por sucursal: `umbral = getNumber(companyId, branchId, 'dot_occupancy_high_pct')`; 0 = apagado. Estado `ocup:<branchId>`.
  - Si `tasa ≥ umbral` y el estado no está activo: emite `ocupacion_alta { porcentaje, umbral, ocupadas, mesas }` con `dedupeKey = ocup:<branchId>:<now ISO al minuto>` y marca `activo`.
  - Si `tasa < umbral - OCUPACION_HISTERESIS`: `activo: false`.
- **NPS** (`NPS_EVERY_MS`). Si `dot_nps_drop_points` es 0, no corre.
  - `hoy` local. Actual = `[hoy-6, hoy]`, anterior = `[hoy-13, hoy-7]` (límites con `parseZonedDateStart/End` en la zona de la empresa).
  - Una consulta por periodo: `surveyResponse.findMany({ where: { companyId, createdAt: rango }, select: { nps, branchId } })`.
  - Se agrupa por empresa (`branchId null`, clave `0`) y por sucursal.
  - Emite `nps_en_baja { npsActual, npsAnterior, respuestasActual, respuestasAnterior, dias: 7 }` si ambos periodos tienen `≥ dot_nps_min_responses` y `npsAnterior - npsActual ≥ dot_nps_drop_points`. `dedupeKey = nps:baja:<branchId|0>:<hoy>`.
- **Caja** (`CAJA_EVERY_MS`). Turnos abiertos: `cashShift.findMany({ where: { companyId, endDate: null }, select: { id, startDate, cashRegister: { select: { branchId } } }, take: 100 })`.
  - **Turno prolongado.** `max = getNumber(companyId, branchId, 'dot_cash_shift_max_hours')`. Si es mayor que 0 y `now - startDate > max h`: `caja_turno_prolongado { turnoId, horasAbierto }` con `dedupeKey = caja:<id>:PROLONGADO`.
  - **Efectivo alto.** `tope = getNumber(companyId, branchId, 'cash.forcedDropAbove')`. Si es mayor que 0 y `getShiftDetails(id, companyId).amounts.expectedEndAmount > tope`: `caja_efectivo_alto { turnoId, efectivoEsperado, tope }` con `dedupeKey = caja:<id>:EFECTIVO:<floor(efectivo / tope)>`. Avisa al cruzar 1×, 2×… el tope, no en cada corrida.

- [ ] **Step 1: Escribir las pruebas que fallan**

`detectores-umbrales.test.ts`:
- `tasaOcupacion(9,10)=90; (0,0)=0` (paridad con `getDashboardStats` sobre el mismo fixture de mesas).
- `histéresis: 92 → avisa; 85 → nada; 79 → rearma; 91 → avisa`.
- `umbral 0 → nunca`.
- `en silencio: actualiza el estado, no emite`.
- `nps: 80 → 60 con 10/10 respuestas y caída 15 → avisa; con 9 respuestas → no`.
- `nps: drop 0 → no consulta`.
- `caja: 15 h con máximo 14 → avisa una vez; 0 → apagado`.
- `efectivo 31000 con tope 30000 → avisa; 45000 → nada nuevo; 61000 → avisa`.

`detectores-umbrales.integration.test.ts` (A y B, sucursales con zona `America/Managua`):
- `ocupación por sucursal usa el umbral de la sucursal (override) y no mezcla mesas de B`.
- `nps por sucursal y global con encuestas sembradas en los dos periodos`.
- `turno abierto de ayer 08:00 → caja_turno_prolongado de A, nada de B`.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/detectores-umbrales` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** el comando unitario → PASS; `cd server && npm run test:integration -- src/tests/integration/dot-connector/detectores-umbrales` → PASS.
- [ ] **Step 5: Commit** — `feat(dot): detectores de ocupación alta, caída del NPS y anomalías de caja`

---

### Task 7: Tool `novedades` (cursor, visibilidad, agrupación, texto no confiable) — *juicio (aislamiento)*

**Files:**
- Create: `server/src/dot-connector/tools/novedades.ts`, `server/src/dot-connector/novedades/describir.ts`, `server/src/dot-connector/novedades/cursor.ts`
- Modify:
  - `server/src/dot-connector/tools/registry.ts`: exportar `deniedBy` como `gateDenegado`, sin cambiar su lógica.
  - `server/src/dot-connector/tools/index.ts`: `READ_TOOLS` incluye `novedades`.
  - `server/src/dot-connector/instructions.ts`: añadir al final la frase exacta ` Para avisos usa novedades: no repite lo ya leído.`
  - Listas de nombres de tools en `server/src/tests/integration/dot-connector/oauth-e2e.integration.test.ts:37` y `server/src/tests/unit/dot-connector/tools-salida.test.ts:41`, y los casos de `tools-permisos.test.ts` y `tools-salida.test.ts` para la tool nueva.
- Test: `server/src/tests/unit/dot-connector/novedades-tool.test.ts`, `server/src/tests/integration/dot-connector/novedades-aislamiento.integration.test.ts`

**Interfaces:**
- Consumes: `ReadToolDef`, `ToolCtx`, `DotToolError`, `untrustedFields`, `branchNames`/`sucursalOf`, `localDateTime` (`tools/common.ts`); `repo.ts` (Task 1); `CATALOGO` (Task 2); `isCompanyWide`. Los gates salen de un mapa `GATE_POR_TOOL` armado con `verSolicitud.gate`, `estadoCajas.gate`, `alertasInventario.gate`, `resumenNps.gate` y `ocupacion.gate`, importados de sus archivos. No se importa `tools/index.ts`, que crearía una dependencia circular.
- Produces:
```ts
export function codificarCursor(p: { visibleDesde: Date; id: number }): string;   // `v1.<ms>.<id>`
export function decodificarCursor(s: string): { visibleDesde: Date; id: number }; // formato inválido → DotToolError('Cursor no válido')
export async function describir(t: ToolCtx, filas: DotNovedad[]): Promise<ItemNovedad[]>;
export const novedades: ReadToolDef<typeof shape>;
```

**Contrato de `novedades`:**
- **Gate:** `{ tipo: 'autenticado', requiereEmpresa: true }`.
- **Descripción (exacta):** "Devuelve los avisos nuevos del restaurante desde la última revisión: solicitudes de RH, caja, inventario, clientes inconformes, NPS y ocupación. No repite lo ya leído. Úsala en revisiones programadas y avisa al dueño solo si hay algo."
- **Entrada:** `{ desde?: string (≤40), limite?: 1..NOVEDADES_MAX = NOVEDADES_DEFAULT }`.
- **Algoritmo:**
  1. Calcular el inicio:
     - con `desde`: `decodificarCursor(desde)`;
     - sin `desde`: `leerCursor(familyId)`, y si no hay, `{ visibleDesde: now - PRIMERA_LECTURA_MS, id: 0 }`.
  2. `filas = leerPagina(ctx.companyId, inicio, now, limite)`.
  3. Por fila, se oculta si pasa cualquiera de estas condiciones:
     - `venceEn ≤ now`;
     - `gateDenegado(GATE_POR_TOOL[CATALOGO[tipo].tool], ctx)` no es `null`;
     - `!isCompanyWide(ctx) && fila.branchId !== null && fila.branchId !== ctx.branchId`.

     El gate se evalúa una vez por tipo y por llamada.
  4. `fin` = posición de la última fila **leída** (visible u oculta), o `inicio` si no hubo filas.
  5. Agrupar las visibles por tipo, en orden de `(visibleDesde, id)`. Las filas con `agrupada: true` (tope por hora, Task 2) van siempre a `agrupadas`. De las demás, las primeras `dot_alerts_max_per_type` de cada tipo van a `novedades` y el resto a `agrupadas`. Formato: `agrupadas: [{ tipo, titulo, cantidad, ids (≤ AGRUPADAS_MAX_IDS) }]`.
  6. `describir` resuelve, con consultas por lote filtradas por `companyId`:
     - RH: `{ empleado }` + `siguePendiente: status === 'PENDING'` + `puesto`;
     - caja: `{ cajero }` + `caja` (nombre de la caja, catálogo);
     - stock: `{ productos: string[] }` como `untrustedFields` por producto;
     - inconforme: sin texto (ni comentario ni mesero).

     Una entidad que ya no existe sale con nombres `null` (y `siguePendiente: false`).
  7. **Al final**, después de `describir`: `guardarCursor(familyId, companyId, fin, now)`. Se guarda también sin filas, porque es el latido. **No** se guarda si `Date.now() - inicioDeLaLlamada > TOOL_BUDGET_MS - 500`, porque el wrapper ya respondió "tardó demasiado" y el dot no recibió nada. Entrega a lo sumo una vez: si la respuesta se pierde después de guardar, el dot puede releer con el `cursor` anterior.
- **Salida:** `{ novedades: ItemNovedad[], agrupadas, cursor: codificarCursor(fin), hayMas: filas.length === limite }`.
  - `ItemNovedad = { id, tipo, titulo, urgente, en: localDateTime(visibleDesde, tz), sucursal: {id,nombre}|null, datos, textoNoConfiable? }`.
  - `datos` se copia de la fila; son solo números.
  - `resumen`: "Sin novedades." o "N novedades: <conteo por título>." Más ", hay más; vuelve a llamar con el cursor" si `hayMas`.

- [ ] **Step 1: Escribir las pruebas que fallan**

`novedades-tool.test.ts` (arnés `tools-harness.ts`; repo y Prisma simulados):
- `cursor ida y vuelta; 'abc', 'v1.x.1' y 'v2.1.1' → 'Cursor no válido'`.
- `sin desde y sin cursor guardado → lee desde now - 24 h`.
- `sin desde usa el cursor guardado; con desde usa el dado`.
- `avanza el cursor también sin filas (latido)`.
- `describir lento (más de 7,5 s con timers falsos) → no guarda el cursor`.
- `describir lanza → no guarda el cursor`.
- `una fila con agrupada:true va a agrupadas aunque haya cupo en la página`.
- `avanza sobre las filas ocultas`.
- `CAJERO sin hr.workforce.read no ve solicitud_rh_nueva pero sí stock_critico`.
- `ctx no company-wide no ve las novedades de otra sucursal`.
- `vencida no sale`.
- `5 cliente_inconforme con tope 3 → 3 detalladas + agrupadas { cantidad: 2, ids }`.
- `nombres con INJ salen solo en textoNoConfiable y sin URLs`.
- `no expone claves prohibidas` (con `CLAVES_PROHIBIDAS` del arnés).
- `MCP_INSTRUCTIONS.length ≤ 512`.

`novedades-aislamiento.integration.test.ts` (A y B con novedades sembradas de todos los tipos; los nombres de A llevan `EMPRESA_A_VISIBLE` y los de B, `EMPRESA_B_SECRETO`; token de A por el cliente MCP de `mcp-client.ts`):
- `control positivo: novedades trae las de A con EMPRESA_A_VISIBLE`.
- `aislamiento: nunca EMPRESA_B_SECRETO ni ids de B, ni con desde = cursor de una fila de B`.
- `segunda llamada sin desde → Sin novedades`.
- `retenida antes de una urgente sale en la lectura de las 07:05`: stock con `visibleDesde` a las 07:00 e id menor, caja a las 23:45 con id mayor; lecturas a las 23:50 y a las 07:05 (reloj inyectado).
- `dos familias (reconexión) tienen cursores independientes`.
- `cada llamada deja un AuditLog DOT_TOOL_READ con tool 'novedades'`.

- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/novedades-tool` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** `cd server && npx jest --config jest.unit.config.cjs dot-connector` (suite completa del conector, incluidas `tools-salida` y `tools-permisos` con la tool nueva) → PASS; `cd server && npm run test:integration -- src/tests/integration/dot-connector/novedades-aislamiento` → PASS; `npm run typecheck` → PASS.
- [ ] **Step 5: Commit** — `feat(dot): tool novedades con cursor por familia, permisos por tipo y agrupación`

---

### Task 8: Latido `CANAL_CAIDO`, purga y pantalla — *mayormente mecánica*

**Files:**
- Modify: `server/src/dot-connector/maintenance.ts`:
  - `runDotMaintenance` también llama `purgarNovedades(now)` y devuelve `novedadesPurgadas`.
  - `logDotAlerts` registra `logDot('dot_alerta', { tipo: 'CANAL_CAIDO', companyId })` una vez por cada transición a caído, con el estado `canal_caido` de `DotDetectorEstado`.
- Modify: `server/src/dot-connector/web-routes.ts`:
  - `TipoAviso` añade `'CANAL_CAIDO'`.
  - `/status` añade `conexion.ultimaRevisionNovedades` (`ultimaLecturaDeEmpresa`) y el aviso.
- Modify: `client/src/services/dotConnector.ts` (`DotTipoAviso` y `ultimaRevisionNovedades: string | null`), `client/src/pages/settings/AsistenteIA.tsx` (fila "Última revisión de novedades" y enlace "Configurar avisos" a `/settings`)
- Test: `server/src/tests/unit/dot-connector/web-routes.test.ts` (casos nuevos), `server/src/tests/integration/dot-connector/maintenance.integration.test.ts` (casos nuevos), `client/src/pages/settings/AsistenteIA.test.tsx` (casos nuevos)

**Interfaces:**
- Consumes: `ultimaLecturaDeEmpresa`, `purgarNovedades`, `leerEstado`/`guardarEstado` (Task 1).
- Produces: `export const MENSAJE_CANAL_CAIDO = 'El asistente IA no ha revisado novedades en 24 horas. Revisa en ChatGPT la tarea programada del dot.'`

Regla del aviso `CANAL_CAIDO`. Lo ven ADMIN y SUPERADMIN. Sale si se cumplen las tres condiciones:
- hay conexión activa;
- `now - activa.createdAt > CANAL_CAIDO_MS`;
- `ultimaLecturaDeEmpresa` es `null` o está a más de `CANAL_CAIDO_MS` de `now`.

`en` = la última lectura o `activa.createdAt`. Va después de `REVOCADO_POR_SEGURIDAD` y antes de `CONECTADO`.

- [ ] **Step 1: Escribir las pruebas que fallan**
- `web-routes.test.ts`:
  - `conexión de 25 h sin lecturas → CANAL_CAIDO`;
  - `lectura hace 2 h → sin aviso`;
  - `conexión de 3 h sin lecturas → sin aviso`;
  - `ultimaRevisionNovedades en conexion`.
- `maintenance.integration.test.ts`:
  - `purga novedades de 31 días y conserva las de 29`;
  - `CANAL_CAIDO se registra una vez por transición y se rearma tras una lectura`.
- `AsistenteIA.test.tsx`:
  - `muestra Última revisión de novedades o 'Sin revisiones todavía'`;
  - `enlace Configurar avisos a /settings`.
- [ ] **Step 2:** `cd server && npx jest --config jest.unit.config.cjs dot-connector/web-routes` y `cd client && npx vitest run src/pages/settings/AsistenteIA.test.tsx` → FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4:** los dos comandos → PASS; `cd server && npm run test:integration -- src/tests/integration/dot-connector/maintenance` → PASS; `cd client && npm run typecheck` → PASS. Verificar en el navegador la pantalla Asistente IA y la sección "Asistente IA" de Configuración (escritorio y móvil).
- [ ] **Step 5: Commit** — `feat(dot): latido CANAL_CAIDO, purga de novedades y última revisión en Asistente IA`

---

### Task 9: Extremo a extremo e inercia con el flag apagado — *verificación*

**Files:**
- Create: `server/src/tests/integration/dot-connector/novedades-e2e.integration.test.ts`
- Modify: `server/src/tests/unit/dot-connector/app-mount.test.ts` (caso nuevo)

- [ ] **Step 1: Escribir las pruebas.**

`novedades-e2e.integration.test.ts` (app real, `DOT_CONNECTOR_ENABLED='true'`; flujo de conexión con los helpers de `oauth-e2e`):
1. Conectar A.
2. Crear horas extra por el servicio y forzar un cierre de caja.
3. `correrDetectores(now)` con stock bajo mínimo sembrado.
4. `tools/call novedades` → 3 ítems (RH, caja, stock), `siguePendiente: true`.
5. Segunda llamada → "Sin novedades".
6. Revocar → `/mcp` da 401. Reconectar → la nueva familia lee desde 24 h atrás y vuelve a ver las 3 (la reconexión es explícita del dueño).

`app-mount.test.ts`:
- `apagado: cargar app y llamar los tres ganchos no carga emit ni los detectores`. Con `jest.isolateModules`: `require('../../../app')`, se llama `dotNovedades.*`, y `Object.keys(require.cache)` no contiene `dot-connector/novedades/emit` ni `dot-connector/novedades/detectores`.
- [ ] **Step 2:** `cd server && npm run test:integration -- src/tests/integration/dot-connector/novedades-e2e` → FAIL hasta cablear lo que falte; corregir solo cableado, no reglas.
- [ ] **Step 3:** el mismo comando + `cd server && npx jest --config jest.unit.config.cjs` (suite completa) + `npm run test:integration -- src/tests/integration/dot-connector` → PASS.
- [ ] **Step 4: MCP Inspector (manual)**, con el mismo procedimiento de Fase 1 Task 10 Step 4. Solo contra una BD cuyo nombre termine en `_test`.
  1. Pulsar Conectar.
  2. Crear una horas extra desde la web.
  3. Llamar `novedades` dos veces. La primera trae la solicitud; la segunda dice "Sin novedades".

  Anotarlo en la descripción del PR.
- [ ] **Step 5: Commit** — `test(dot): novedades de extremo a extremo e inercia con el conector apagado`

---

## Configuración del dot para el dueño (Fase 4, §5.8)

- "Cada 15 minutos llama `novedades` de MiaPitza; avísame solo si trae algo, y nunca repitas un aviso."
- "Cada noche a las 23:00 dame el resumen de ventas de hoy (`resumen_ventas`, periodo hoy) por sucursal."
- "Nunca propongas una decisión sin mostrarme antes el detalle con `ver_solicitud`" (Fase 2).

## Open questions for the controller

1. **Qué son las "anomalías del cajón de caja".** En el código no existe un evento de apertura de cajón. Recomendación: en esta fase, `caja_efectivo_alto` (usa el `cash.forcedDropAbove` que ya existe) y `caja_turno_prolongado`. Si el dueño quería otra cosa (retiros grandes, aperturas sin venta), se añade como detector aparte después.
2. **Pérdida del aviso de cierre rechazado a un cajero si el proceso cae entre el 403 y el gancho.** No deja rastro en BD y el barrido no puede recuperarlo. Recomendación: aceptarlo; todo lo demás tiene barrido de respaldo.
3. **Sección de settings `asistente-ia` y orden de migraciones compartidos con Fase 2.** Recomendación: la fase que se fusione primero crea la sección y la otra solo añade claves. Esta migración es `20261210000000_dot_novedades`; si choca de nombre con la de Fase 2, se renombra la que se fusione segunda, siempre con un timestamp posterior a `20261209000000_dot_connector_oauth`.
4. **Generar solo con conexión activa** (desviación 4): las novedades anteriores a conectar no existen. Recomendación: mantenerlo; `listar_pendientes` y las demás tools cubren el estado actual al conectar.
5. **Ganchos en el camino de la petición.** Añaden 2-4 consultas por operación (grant, settings, insert) solo con el flag encendido. Recomendación: aceptarlo y no usar fire-and-forget, para que las pruebas sean deterministas y no queden promesas sueltas.
