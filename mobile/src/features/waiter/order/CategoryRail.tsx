import type { RailEntry } from './orderModel';

/** Spaces of any kind (nbsp, tabs, repeated) collapse to one: a name never renders shifted or with a gap. */
const tidy = (name: string) => name.replace(/[\s\u00a0]+/g, ' ').trim();

/**
 * Vertical rail of categories: same-width buttons, left-aligned, at most two balanced lines each. The selected one is
 * filled (aria-pressed); the others keep a subtle outline so they still read as buttons. Scrolls when it is long.
 */
export function CategoryRail({ entries, selected, onSelect }: { entries: RailEntry[]; selected: RailEntry['id'] | null; onSelect: (id: RailEntry['id']) => void }) {
    return (
        <nav className="rail" aria-label="Categorías">
            {entries.map((entry) => (
                <button key={String(entry.id)} type="button" className="rail-btn" aria-pressed={selected === entry.id} title={tidy(entry.name)} onClick={() => onSelect(entry.id)}>
                    <span className="rail-label">{tidy(entry.name)}</span>
                </button>
            ))}
        </nav>
    );
}
