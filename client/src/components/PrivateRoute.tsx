import { useEffect } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { rememberReturnPath } from '../utils/returnPath';

export default function PrivateRoute({ children }: { children: React.ReactNode }) {
    const { user, isLoading, mustChangePassword, passwordExpired } = useAuth();
    const location = useLocation();
    const sinSesion = !isLoading && !user;
    const ruta = location.pathname + location.search;

    useEffect(() => {
        if (sinSesion) rememberReturnPath(ruta);
    }, [sinSesion, ruta]);

    if (isLoading) {
        return (
            <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                height: '100vh'
            }}>
                <div>Cargando...</div>
            </div>
        );
    }

    if (!user) return <Navigate to="/login" replace />;

    // Force password change — allow only the change-password route
    if ((mustChangePassword || passwordExpired) && location.pathname !== '/change-password') {
        return <Navigate to="/change-password" replace />;
    }

    return <>{children}</>;
}
