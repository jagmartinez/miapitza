import { Outlet, useNavigate, useLocation } from 'react-router-dom';
import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { LogOut } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { useLanguage } from '../hooks/useLanguage';
import { ConfirmProvider } from '../context/ConfirmContext';
import { ErrorBoundary } from './ErrorBoundary';
import ThemeToggle from './ThemeToggle';
import LanguageSelector from './LanguageSelector';
import NetworkStatus from './NetworkStatus';
import MobileBottomNav from './MobileBottomNav';
import SyncStatus from './SyncStatus';
import DotConnectorBanner from './DotConnectorBanner';
import { AppShell, IconButton, Topbar } from '@/ui';
import { NAV_GROUPS, activeNavId, visibleNav } from '../navigation/navConfig';
import { getUserAccentColor, getUserRoleNames } from '../utils/authz';
import PrintNoticeHost from './PrintNoticeHost';
import './Layout.css';

/** Permite a una página ocultar el riel de navegación mientras lo necesite (p. ej. Mesas en vista Plano). */
const ShellNavContext = createContext<(hidden: boolean) => void>(() => undefined);

/** Oculta el riel lateral mientras `hidden` sea true; se restaura al cambiar a false o al desmontar la página.
 *  La barra superior sigue visible y su botón de menú abre la navegación en un panel. */
// eslint-disable-next-line react-refresh/only-export-components
export function useHideShellNav(hidden: boolean) {
    const setNavHidden = useContext(ShellNavContext);
    useEffect(() => {
        setNavHidden(hidden);
        return () => setNavHidden(false);
    }, [hidden, setNavHidden]);
}

/** Permite a una página quitar todo el marco (riel y barra superior), como el KDS. */
const ShellBareContext = createContext<(bare: boolean) => void>(() => undefined);

/** Quita riel y barra superior mientras `bare` sea true (p. ej. Mesas en pantalla completa); se restaura al desmontar. */
// eslint-disable-next-line react-refresh/only-export-components
export function useBareShell(bare: boolean) {
    const setBare = useContext(ShellBareContext);
    useEffect(() => {
        setBare(bare);
        return () => setBare(false);
    }, [bare, setBare]);
}

const COLLAPSED_KEY = 'ui.nav.collapsed';

export default function Layout() {
    const { user, logout } = useAuth();
    const { t } = useLanguage();
    const navigate = useNavigate();
    const location = useLocation();
    // /tables usa el shell normal (riel + barra superior) como el mockup de Mesas; solo el KDS es de pantalla completa.
    const isTableWorkspace = location.pathname === '/kds';
    // Por defecto el riel va contraído (64 px, solo iconos).
    const [collapsed, setCollapsed] = useState(() => {
        try { return localStorage.getItem(COLLAPSED_KEY) !== 'false'; } catch { return true; }
    });

    const [navHidden, setNavHidden] = useState(false);
    const [pageBare, setPageBare] = useState(false);

    const nav = useMemo(() => visibleNav(NAV_GROUPS, user), [user]);
    const currentGroup = useMemo(() => {
        const id = activeNavId(nav, location.pathname);
        return nav.find((g) => g.items.some((i) => i.id === id));
    }, [nav, location.pathname]);
    const currentItem = currentGroup?.items.find((i) => i.id === activeNavId(nav, location.pathname));

    // El componente también filtra por rol; aquí se evita montarlo para el resto del personal.
    const showDotBanner = getUserRoleNames(user).some((r) => r === 'ADMIN' || r === 'SUPERADMIN');

    const handleLogout = () => {
        void logout();
        navigate('/login');
    };

    const toggleCollapsed = () => {
        setCollapsed((prev) => {
            const next = !prev;
            try { localStorage.setItem(COLLAPSED_KEY, String(next)); } catch { /* ignore */ }
            return next;
        });
    };

    const logoutButton = <IconButton icon={LogOut} label={t('common.logout')} onClick={handleLogout} />;

    return (
        <ConfirmProvider>
            <ShellNavContext.Provider value={setNavHidden}>
            <ShellBareContext.Provider value={setPageBare}>
            <div className="app-layout" data-nav-hidden={navHidden ? 'true' : undefined} data-page-bare={pageBare ? 'true' : undefined}>
            <AppShell
                nav={nav}
                collapsed={collapsed}
                onToggleCollapsed={toggleCollapsed}
                bare={isTableWorkspace}
                topbar={
                    <Topbar
                        nav={nav}
                        breadcrumb={currentGroup && currentItem ? [currentGroup.label, currentItem.label] : undefined}
                        userName={user?.name}
                        userDetail={user?.username ? `@${user.username}` : undefined}
                        onLogout={handleLogout}
                        logoutLabel={t('common.logout')}
                        accentColor={getUserAccentColor(user)}
                        controls={
                            <>
                                <NetworkStatus />
                                <ThemeToggle />
                                <LanguageSelector />
                            </>
                        }
                    />
                }
            >
                {/* A crashing page keeps the shell (menu, sync, toasts) usable; navigating resets it. */}
                <ErrorBoundary variant="page" resetKey={location.pathname}>
                    {showDotBanner && !isTableWorkspace && !pageBare && <DotConnectorBanner />}
                    <Outlet />
                </ErrorBoundary>
                <SyncStatus />
                <PrintNoticeHost />
            </AppShell>
            </div>
            </ShellBareContext.Provider>
            </ShellNavContext.Provider>
            {/* En pantalla completa (Mesas en tablet) tampoco hay barra inferior, como el KDS. */}
            {!pageBare && <MobileBottomNav nav={nav} footer={logoutButton} />}
        </ConfirmProvider>
    );
}
