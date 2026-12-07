# Plano de mesas en tablet — diseño corto

Fecha: 2026-12-07 · Pantalla: Operación / Mesas (web, `client/src/pages/Tables.tsx` y `client/src/components/TableMap.tsx`)

## Para qué
El mesero trabaja con una tablet. Hoy, al entrar a Mesas, se abre la última vista usada. El plano queda al 50 % y se corta abajo, porque la barra de filtros ocupa tres filas. Además no puede orientar el plano según dónde está parado. Se busca que en la tablet el plano sea lo primero que se ve y llene la pantalla, como el plano de Bamboo en una pantalla grande.

## Qué se construye
1. **Solo en tablet, siempre el plano.** Al entrar a Mesas se abre la vista Plano, ignorando la última vista guardada. El mesero puede cambiar a mosaico o lista durante esa visita, pero la próxima vez vuelve a abrir el plano. En computadora y teléfono no cambia nada.
2. **Plano a pantalla completa.**
   - En tablet, el ajuste automático muestra el plano completo usando todo el ancho y el alto disponibles. Hoy solo garantiza el ancho.
   - La barra superior se compacta en una sola fila: título, vistas, sucursal, girar, ajustar y "Más".
   - Los filtros de estado, zona y las acciones secundarias pasan a "Más".
4. **Encabezado ordenado al abrir el panel de la mesa** (en cualquier dispositivo).
   - Hoy, en computadora, al abrir el panel lateral de una mesa el encabezado se parte en dos filas desordenadas: zoom y acciones bajan a una segunda fila, separadas del título y los filtros.
   - La barra decide cuándo compactarse según el **ancho que le queda**, no según el dispositivo: tablet, panel abierto o ventana angosta.
   - Si todo cabe, se ve como hoy en una sola fila.
   - Si no cabe, se pasa a la fila compacta del punto 2. Siempre se ve una sola fila, nunca dos filas desordenadas.
3. **Girar el plano.**
   - Un botón gira la vista 90° cada vez: 0°, 90°, 180°, 270°.
   - Solo cambia cómo se ve. No mueve mesas ni guarda nada en el servidor.
   - Cada tablet recuerda su giro por sucursal, en el almacenamiento del navegador. Así cada mesero conserva su perspectiva y no afecta a los demás.
   - Los nombres de las mesas siempre se leen derechos, nunca de cabeza.
   - Al girar, el plano se reajusta a la pantalla.
   - Para editar el plano se vuelve a 0°, y al terminar de editar se recupera el giro.

## Caso real (foto de la tablet del usuario, 2026-12-07)
Chrome en Android, en horizontal, con Italian Food Hall y el panel de la mesa B4 abierto. Se observa:
- el plano ocupa menos de la mitad del alto y las mesas se ven muy chicas;
- el encabezado está en dos filas;
- las barras de pestañas y de dirección de Chrome restan espacio.

La web ya es instalable (`client/public/manifest.json`, `display: standalone`). Instalada desde Chrome con "Agregar a la pantalla principal", se abre sin las barras del navegador. Es una recomendación de uso, no un cambio de código.

La verificación debe incluir este caso: tablet en horizontal con el panel abierto.

## Qué se considera tablet
Pantalla táctil (puntero "coarse") con más de 600 px de ancho y al menos 500 px de alto. Quedan fuera:
- los teléfonos en vertical, con 600 px de ancho o menos;
- los teléfonos en horizontal, con menos de 500 px de alto;
- las computadoras con mouse.

Este criterio se ajustó tras la revisión refutadora.

## Enfoques considerados
- **Girar el lienzo con CSS y contrarrotar las etiquetas** (elegido). Es barato y no toca datos. Tocar una mesa sigue funcionando porque el navegador transforma también los toques. Se desactiva al editar para no complicar el arrastre.
- **Recalcular coordenadas girando el plano en los datos.** Cambiaría el plano para todos y obligaría a guardar versiones. Se descarta porque el giro es por mesero.
- **Girar con gestos de dos dedos.** Es poco preciso y choca con el desplazamiento y el zoom. Se descarta.

## No es parte de esto
- Cuentas por silla: es un diseño aparte.
- La app Android del mesero: este cambio es la web en tablet.
- Cambios al editor del plano.

## Decisiones mías, para revisar
- El giro se recuerda por tablet **y por sucursal**.
- "Más" agrupa los filtros de estado y zona, Históricos, avisos de cocina, Nueva mesa y Editar plano. "Orden para llevar" queda visible.
- El zoom manual (+/−) sigue disponible. Al tocar "Ajustar" se vuelve al ajuste completo.

## Verificación
- Tablet emulada a 1024×768 y 768×1024 con toque: el plano abre lleno, sin cortes, y gira en los 4 ángulos con los textos derechos.
- Computadora a 1440 y 1920: sin el panel abierto, se ve igual que hoy. Con el panel de una mesa abierto, el encabezado queda en una sola fila ordenada.
- Teléfono a 375: sin cambios.
- Revisión refutadora con agentes antes de dar por terminado.
