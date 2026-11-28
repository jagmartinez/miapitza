import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getChairPlacements } from './tableChairLayout';
import { resolveTablePresentationState } from '../utils/tablePresentation';

function tableWithCapacity(capacity: number, mapWidth = 120, mapHeight = 80) {
    return { capacity, mapWidth, mapHeight };
}

describe('table map chair placement', () => {
    it.each([1, 2, 4, 6, 10, 12, 20])('renders exactly one chair for each of %i diners', (capacity) => {
        expect(getChairPlacements(tableWithCapacity(capacity))).toHaveLength(capacity);
    });

    it('distributes a vertical table capacity along its longest sides without losing chairs', () => {
        const chairs = getChairPlacements(tableWithCapacity(8, 80, 180));

        expect(chairs).toHaveLength(8);
        expect(chairs.filter((chair) => chair.side === 'left')).toHaveLength(3);
        expect(chairs.filter((chair) => chair.side === 'right')).toHaveLength(3);
        expect(chairs.filter((chair) => chair.side === 'top')).toHaveLength(1);
        expect(chairs.filter((chair) => chair.side === 'bottom')).toHaveLength(1);
    });

    it('renders no misleading chairs for an invalid stored capacity', () => {
        expect(getChairPlacements(tableWithCapacity(0))).toEqual([]);
        expect(getChairPlacements(tableWithCapacity(2.5))).toEqual([]);
    });
});

describe('table map operational presentation', () => {
    it('collapses internal workflow states into the three user-facing states', () => {
        expect(resolveTablePresentationState({
            status: 'AVAILABLE',
            operationalState: 'AVAILABLE',
        })).toBe('AVAILABLE');
        expect(resolveTablePresentationState({
            status: 'OCCUPIED',
            operationalState: 'PREPARING',
        })).toBe('OCCUPIED');
        expect(resolveTablePresentationState({
            status: 'OCCUPIED',
            operationalState: 'INVOICED',
        })).toBe('PENDING_PAYMENT');
        expect(resolveTablePresentationState({
            status: 'OCCUPIED',
            operationalState: 'PARTIAL_PAYMENT',
        })).toBe('PENDING_PAYMENT');
    });

    it('does not expose reserved/disabled internals as extra legend states', () => {
        expect(resolveTablePresentationState({
            status: 'RESERVED',
            operationalState: 'RESERVED',
        })).toBe('OCCUPIED');
        expect(resolveTablePresentationState({
            status: 'OUT_OF_SERVICE',
            operationalState: 'DISABLED',
        })).toBe('OCCUPIED');
    });
});

describe('floor plan layout contract', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    const mapSource = read('./TableMap.tsx');
    const mapStyles = read('./TableMap.css');
    const layoutSource = read('./Layout.tsx');
    const layoutStyles = read('./Layout.css');
    const tablesSource = read('../pages/Tables.tsx');

    it('hides the navigation rail only while the plan view is active and restores it on cleanup', () => {
        expect(tablesSource).toContain("useHideShellNav(view === 'plan')");
        expect(layoutSource).toContain('return () => setNavHidden(false)');
        expect(layoutSource).toContain("data-nav-hidden={navHidden ? 'true' : undefined}");
        expect(layoutStyles).toContain(".app-layout[data-nav-hidden='true'] .ui-shell__rail { display: none; }");
        // La barra superior conserva el acceso al menú (panel lateral).
        expect(layoutStyles).toContain(".app-layout[data-nav-hidden='true'] .ui-shell__menubtn { display: inline-flex; }");
    });

    it('refits the canvas when its visible area changes (detail panel, window resize)', () => {
        expect(mapSource).toContain('new ResizeObserver');
        expect(mapSource).toContain('observer.observe(viewport)');
        expect(mapSource).toContain('Ajustar plano a la pantalla');
    });

    it('groups filters on the left and zoom/actions on the right', () => {
        expect(mapSource.indexOf('table-map-filters')).toBeLessThan(mapSource.indexOf('table-map-actions'));
        expect(mapSource).toContain('aria-label="Zoom del plano"');
        expect(mapStyles).toContain('.table-map-actions { display: flex; flex-wrap: wrap;');
    });
});
