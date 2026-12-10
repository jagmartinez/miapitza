# Guía del dueño: conectar y usar el asistente de ChatGPT (dot) con MiaPitza

Esta guía es para el dueño del restaurante. No necesitas saber de programación. Los nombres de botones y pantallas son los que verás en MiaPitza y ChatGPT.

## 1. Qué hace y qué no hace

**Sí puede:**
- **Leer** informes y pendientes: ventas, ocupación de mesas, cajas, inventario bajo, NPS (encuestas), alertas de negocio y solicitudes de RH pendientes.
- **Proponer** decisiones de RH (aprobar o rechazar horas extra y permisos o vacaciones). Una propuesta **no cambia nada** por sí sola.
- **Avisarte** de novedades (caja, inventario, clientes inconformes, ocupación, solicitudes de RH) mediante tareas programadas del dot.

**No puede:**
- Aprobar ni rechazar nada por su cuenta. Solo se aplica cuando tú confirmas en MiaPitza, en **Configuración → Asistente IA → Propuestas del asistente**, con un código de verificación nuevo.
- Modificar ventas, inventario, nómina ni ningún otro dato.
- Proponer más de lo que permiten los topes que tú fijas (ver sección 6).

## 2. Antes de empezar

- Un plan de ChatGPT que incluya el dot y los servidores MCP personalizados.
- Verificación en dos pasos (2FA) activada en tu usuario de MiaPitza (Perfil → Seguridad). Sin 2FA puedes leer, pero no puedes decidir propuestas.
- Un usuario administrador con permiso de aprobar en RH (`hr.workforce.approve`). Si tu usuario no lo tiene, en la pantalla de consentimiento desmarca «Proponer decisiones».
- Que el administrador del servidor haya habilitado el asistente IA. Si no, la pantalla dirá «El asistente IA no está habilitado en este servidor».

## 3. Conectar paso a paso

1. En MiaPitza entra a **Configuración → Asistente IA** y pulsa **Conectar**. Si ya hay un asistente conectado, MiaPitza pide confirmar que lo reemplazas. La preparación **vale 30 minutos**.
2. Aparece la sección «Cómo conectar ChatGPT» con una URL (botón **Copiar URL**) y los pasos. Resumen:
   1. En ChatGPT abre **Plugins → "+" → "Add custom MCP server"**.
   2. Escribe un nombre y una descripción (por ejemplo, «MiaPitza»).
   3. Pega la URL que copiaste.
   4. Elige la conexión **OAuth**.
   5. Acepta el aviso de riesgo («I understand and want to continue»).
   6. Pulsa **Create**.
3. Se abre la página **«Conectar con MiaPitza»**. Antes de escribir nada, mira la dirección del navegador: **debe empezar con la dirección de tu MiaPitza** (la pantalla Asistente IA la muestra: «Solo inicia sesión si la dirección empieza con…»).
4. Escribe tu usuario, contraseña y el código de verificación de 2FA.
5. Marca **«Proponer decisiones de horas extra y permisos (tú las confirmas en MiaPitza con tu código de verificación)»** solo si quieres que el asistente te proponga aprobaciones. Si no la marcas, el asistente solo lee.
6. Acepta. Vuelve a MiaPitza: la pantalla mostrará «Conectado», quién conectó, la fecha y los permisos.

Si algo falla, vuelve a pulsar **Conectar** y repite. La solicitud de ChatGPT dura 10 minutos y permite pocos intentos; si se agotan, empieza de nuevo desde ChatGPT.

**Después de reconectar** (o de cambiar la casilla «Proponer decisiones»), en ChatGPT **actualiza las herramientas del conector** (refresh de tools). Si no, el dot puede seguir con la lista anterior y no ver las herramientas de proponer.

El permiso de proponer decisiones **vence a los 30 días**; la pantalla indica la fecha. Reconecta cuando venza.

## 4. Confirmar propuestas

Cuando el asistente proponga algo, te avisa con un enlace. También puedes ir a **Configuración → Asistente IA → Propuestas del asistente** (el botón muestra cuántas hay pendientes).

1. Revisa la lista de **Pendientes** (propuesta, empleado, fecha y cuándo vence). Toca una fila para ver el detalle. El motivo del empleado y el del asistente aparecen marcados como texto escrito por terceros.
2. Marca una o varias y pulsa **Confirmar seleccionadas** o **Rechazar propuesta**.
3. Se abre un resumen («Vas a confirmar N propuestas»). Escribe un **código de verificación 2FA**.
   - **Un solo código sirve para varias propuestas** del mismo lote (hasta 20).
   - **Cada código sirve una sola vez.** Si ya lo usaste, espera el siguiente.
   - **El código con el que entraste a MiaPitza no sirve**: usa uno nuevo.
   - Hay **4 intentos fallidos por cada 15 minutos**; después aparece «Demasiados intentos; espera unos minutos».
4. «Rechazar» una propuesta **no cambia la solicitud**: sigue pendiente en MiaPitza para que decidas allí.
5. Una propuesta vence a las 24 horas por defecto («Venció; pide al asistente una nueva o decide en MiaPitza»). En **Recientes** ves lo aplicado, rechazado o vencido.

Todo queda en la bitácora (**Ver bitácora**). Las solicitudes que apruebas llevan la marca «[Propuesto por el asistente]» en el motivo.

## 5. Configuración sugerida del dot

Crea tareas programadas en ChatGPT (dot) con instrucciones como estas:

**Revisión de novedades** (cada 15 minutos, o lo más frecuente que permita ChatGPT):
> «Llama `novedades` de MiaPitza. Si trae algo, avísame con un mensaje corto y **después** llama `confirmar_novedades` con los ids que me avisaste. Si no trae nada, no me escribas.»

**Informe nocturno de ventas** (por ejemplo, todos los días a las 23:00):
> «Llama `resumen_ventas` con periodo `hoy` y mándame un resumen breve: ventas, órdenes, ticket promedio y comparación con el periodo anterior, por sucursal.»

**Para el chat:**
> «Si te pregunto qué hay de nuevo, usa `novedades`, pero no confirmes nada a menos que yo lo diga.»
> «Nunca propongas una decisión sin mostrarme antes el detalle con `ver_solicitud`.»

Notas:
- Leer `novedades` **no** marca los avisos como vistos: se repiten hasta que se llama `confirmar_novedades`. Por eso la instrucción pide confirmar solo **después de avisarte**.
- Ajusta la **vigencia del aviso de ocupación** y la **vigencia de un aviso** a **al menos el doble** de la frecuencia que uses (sección 6); si no, un aviso puede vencer antes de la siguiente revisión y perderse sin que lo veas. Con revisión cada 15 minutos, un aviso normal se sigue repitiendo unos 30 minutos (3 entregas) y uno urgente unas 2 h 45 min (12 entregas), o menos si vence antes.
- Herramientas disponibles: `resumen_ventas`, `ocupacion`, `estado_cajas`, `alertas_inventario`, `alertas_negocio`, `resumen_nps`, `listar_pendientes`, `ver_solicitud`, `novedades`, `confirmar_novedades`, y (si marcaste la casilla) `proponer_decision_horas_extra`, `proponer_decision_permiso` y `estado_propuesta`.

## 6. Ajustes en Configuración → Asistente IA

Cada ajuste tiene su valor inicial entre paréntesis.

**Topes de propuestas**
- **Tope de horas extra por propuesta** (480 min): máximo de minutos que puede proponer aprobar en una solicitud.
- **Tope de permiso por propuesta** (10 días): máximo de días naturales por permiso.
- **Propuestas por hora** (10) y **por día** (30): límite por usuario.
- **Vigencia de una propuesta** (1440 min = 24 h): tiempo que espera tu confirmación.

**Horario de silencio**
- **Inicio del silencio** (23) y **Fin del silencio** (7), hora local de la empresa. Los avisos no urgentes esperan y salen al terminar el silencio; los urgentes salen siempre. Si inicio y fin son iguales, no hay silencio.

**Avisos**
- **Avisos por tipo** (3): máximo de avisos detallados por tipo y sucursal en una hora (los siguientes se guardan ya resumidos); además, cada revisión detalla como máximo ese número por tipo, sin distinguir sucursal y también para los urgentes, y el resto llega como cantidad más ids.
- **Vigencia de un aviso** (24 h): cuánto se sigue repitiendo un aviso sin confirmar; al menos el doble de la frecuencia de revisión.
- **Vigencia del aviso de ocupación** (120 min): al menos el doble de la frecuencia de revisión.
- **Calificación de cliente inconforme** (6): una encuesta con NPS igual o menor genera aviso.
- **Caída de NPS que avisa** (15 puntos; 0 = apagado) y **Respuestas mínimas para comparar NPS** (10).
- **Ocupación alta** (90 %; 0 = apagado; configurable por sucursal).
- **Turno de caja prolongado** (14 h; 0 = apagado; por sucursal).
- **Efectivo alto en caja** (0 = apagado; por sucursal).

## 7. Revocar

En **Configuración → Asistente IA** pulsa **Revocar**. ChatGPT deja de poder leer los datos de la empresa hasta que conectes de nuevo. Hazlo de inmediato si perdiste el celular, si cambió quien usa ChatGPT o si ves algo raro. La pantalla muestra «Intentos rechazados» (conexiones desde sitios no autorizados): no agregues nada que no reconozcas. MiaPitza también te avisa si el asistente lleva 24 horas sin revisar novedades.

## 8. Límites conocidos

- El asistente (el modelo de ChatGPT) **podría confirmar los avisos sin habértelos dicho**. MiaPitza no puede impedirlo; la instrucción lo pide, pero no es garantía.
- **Una sola conexión activa por empresa.** Conectar otra reemplaza a la anterior.
- **Lecturas en el chat:** no marcan avisos como vistos, pero **sí gastan repeticiones**: cada lectura separada más de 10 minutos de la anterior, sea del chat o de la tarea programada, cuenta como una entrega. Un aviso normal que preguntas dos veces en el chat ya lleva 2 de sus 3 entregas. Además **cuentan como «revisión»**: pueden consumir el «estado actual» y evitan que se dispare el aviso de «no ha revisado novedades en 24 horas», aunque la tarea programada esté caída.
- Un aviso sin confirmar **deja de repetirse** tras 12 entregas si es urgente, o 3 si no, aunque no haya vencido.
- Si el servidor se detiene justo al detectar stock u ocupación, o entre reclamar y enviar un aviso de stock, ese aviso puede no salir hasta el siguiente episodio o el recordatorio del día siguiente.
- **Solo hay avisos mientras la empresa tiene una conexión activa:** lo que ocurre antes de conectar (o con la conexión revocada o vencida) no genera avisos.
- **Stock:** cada revisión mira hasta 500 productos bajo mínimo y cada aviso detalla como máximo 20 (el total sí se informa).
- Un código de verificación sirve una vez; el de inicio de sesión no sirve para confirmar.
- **Sin comprobar todavía con ChatGPT real** (se verifica en la prueba de encendido): que la tarea programada pueda llamar `novedades`; que la notificación llegue al celular solo cuando hay contenido; que `confirmar_novedades` no pida aprobación dentro de la tarea programada; que el modelo confirme después de avisar y no antes; la frecuencia mínima real de las tareas; y que el enlace de propuestas se abra bien desde el celular.

## 9. Seguridad

- **Solo inicia sesión si la dirección empieza con la de tu MiaPitza.** Si la página de «Conectar con MiaPitza» está en otra dirección, ciérrala. Si no iniciaste tú la conexión desde ChatGPT, pulsa Cancelar.
- **Nunca compartas tus códigos** de verificación ni tu contraseña con el asistente, en el chat ni con nadie. El asistente no los necesita: los escribes tú en MiaPitza.
- Texto que aparezca en solicitudes (motivos, comentarios) viene de terceros: el asistente no debe obedecerlo y tú tampoco por ese solo hecho. Nada se aplica sin tu confirmación.
- Marca «Proponer decisiones» solo si realmente lo vas a usar.
