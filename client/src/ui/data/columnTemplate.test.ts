import { describe, expect, it } from 'vitest';
import { columnTemplate, columnsMinWidth, measuredTemplate } from './columnTemplate';

describe('columnTemplate (estimada, sin filas medidas)', () => {
  const cols = [
    { header: 'Código', type: 'text' as const },
    { header: 'Estado', type: 'status' as const },
    { header: 'Rend.', type: 'percent' as const },
    { header: 'Acciones', type: 'actions' as const, width: '136px' },
  ];

  it('usa los pisos por tipo cuando hay espacio', () => {
    expect(columnTemplate(cols, 2000)).toBe(columnTemplate(cols));
    expect(columnTemplate(cols)).toMatch(/^minmax\(160px,1\.6fr\)/);
  });

  it('sin espacio, los mínimos bajan al encabezado y la suma cabe en menos ancho', () => {
    const full = columnsMinWidth(cols);
    const compact = columnsMinWidth(cols, full - 1);
    expect(compact).toBeLessThan(full);
    expect(columnTemplate(cols, full - 1)).not.toMatch(/^minmax\(160px/);
  });
});

describe('measuredTemplate en modo ajustado', () => {
  it('una celda numérica cuyo contenido envuelve (valor + etiqueta) baja a su ancho mínimo sin partir el número', () => {
    const cols = [
      { type: 'text' as const, header: 'Sucursal', headerPx: 100, contentPx: 180, minContentPx: 100 },
      { type: 'percent' as const, header: 'Costo', headerPx: 70, contentPx: 202, minContentPx: 110 },
    ];
    const loose = measuredTemplate(cols);
    const tight = measuredTemplate(cols, loose.minWidth - 1);
    expect(tight.minWidth).toBeLessThan(loose.minWidth);
    expect(tight.template).toContain('minmax(110px');
  });

  it('un número que no envuelve conserva su ancho de contenido', () => {
    const cols = [
      { type: 'text' as const, header: 'Producto', headerPx: 100, contentPx: 400, minContentPx: 120 },
      { type: 'money' as const, header: 'Total', headerPx: 70, contentPx: 120, minContentPx: 120 },
    ];
    const tight = measuredTemplate(cols, 200);
    expect(tight.template).toContain('minmax(120px');
  });
});
