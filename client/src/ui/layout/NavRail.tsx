import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, Circle } from 'lucide-react';
import { activeNavId, type NavGroup } from '../../navigation/navConfig';
import './layout.css';

const OPEN_KEY = 'ui.nav.openGroups';

function readOpen(): Set<string> {
  try {
    const raw = localStorage.getItem(OPEN_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

/**
 * Riel de navegación por secciones.
 * Expandido: cada sección es un encabezado con icono que pliega/despliega sus pantallas (con sangría).
 *   Por defecto solo está abierta la sección de la pantalla actual; las que abra el usuario se recuerdan.
 * Colapsado (64 px): solo el icono de cada sección; el riel se expande al pasar el cursor o con foco.
 */
export function NavRail({ nav, activePath, expanded = false, onNavigate }: {
  nav: NavGroup[];
  activePath: string;
  expanded?: boolean;
  onNavigate?(): void;
}) {
  const activeId = activeNavId(nav, activePath);
  const activeGroupId = nav.find((g) => g.items.some((i) => i.id === activeId))?.id;
  const [open, setOpen] = useState<Set<string>>(readOpen);

  useEffect(() => {
    try { localStorage.setItem(OPEN_KEY, JSON.stringify([...open])); } catch { /* almacenamiento no disponible */ }
  }, [open]);

  const toggle = (id: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  return (
    <nav className={`ui-navrail ${expanded ? 'is-expanded' : ''}`} aria-label="Navegación principal">
      {nav.map((group) => {
        const isActiveGroup = group.id === activeGroupId;
        const isOpen = isActiveGroup || open.has(group.id);
        const bodyId = `navgroup-${group.id}`;
        const GroupIcon = group.icon ?? Circle;
        return (
          <div
            key={group.id}
            className={`ui-navrail__group ${isOpen ? 'is-open' : 'is-closed'} ${isActiveGroup ? 'has-active' : ''}`}
            role="group"
            aria-label={group.label}
          >
            <button
              type="button"
              className="ui-navrail__section"
              aria-expanded={isOpen}
              aria-controls={bodyId}
              title={group.label}
              onClick={() => { if (!isActiveGroup) toggle(group.id); }}
            >
              <GroupIcon size={20} aria-hidden="true" className="ui-navrail__section-icon" />
              <span className="ui-navrail__text ui-navrail__section-label">{group.label}</span>
              <ChevronRight size={16} aria-hidden="true" className="ui-navrail__chevron" />
            </button>
            <div id={bodyId} className="ui-navrail__items">
              {group.items.map((item) => {
                const active = item.id === activeId;
                return (
                  <Link
                    key={item.id}
                    to={item.to}
                    className={`ui-navrail__item ${active ? 'is-active' : ''}`}
                    aria-label={item.label}
                    aria-current={active ? 'page' : undefined}
                    title={item.label}
                    onClick={onNavigate}
                  >
                    <item.icon size={18} aria-hidden="true" />
                    <span className="ui-navrail__text">{item.label}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        );
      })}
    </nav>
  );
}
