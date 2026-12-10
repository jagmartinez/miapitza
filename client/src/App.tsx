import { lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import { CurrencyProvider } from './context/CurrencyContext';
import { useAuth } from './hooks/useAuth';
import Login from './pages/Login';
import PrivateRoute from './components/PrivateRoute';
import Layout from './components/Layout';
import LoadingSpinner from './components/LoadingSpinner';

import { ThemeProvider } from './context/ThemeContext';
import { LanguageProvider } from './context/LanguageContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ToastProvider } from './context/ToastContext';
import UpdateAvailableBanner from './components/UpdateAvailableBanner';
import { getUserRoleNames, hasPermission } from './utils/authz';
import { readCachedPreferences } from './utils/userPreferences';
import {
    ROLES,
    ADMIN,
    PLATFORM_ADMIN,
    OPS,
    CASHIER,
    WAITER_TABLE,
    KITCHEN_ROLES,
    HOST_ROLES,
    WAREHOUSE,
    CHEF_MGMT,
    HR_OWNER,
} from './constants/roles';

/** Raíz: lleva a la página de inicio elegida en Preferencias (por defecto /dashboard). */
function HomeRedirect() {
    const { user } = useAuth();
    const home = user ? readCachedPreferences(user.id)?.homePage : null;
    return <Navigate to={home && home !== '/' ? home : '/dashboard'} replace />;
}

/** Route guard: redirects to /dashboard if none of the user's roles are in the allowed list */
function RoleGuard({ roles, permission, children }: { roles: string[]; permission?: string; children: React.ReactNode }) {
    const { user } = useAuth();
    if (!user) return <Navigate to="/dashboard" replace />;
    const userRoleNames = getUserRoleNames(user);
    const hasAccess = permission
        ? hasPermission(user, permission, roles)
        : userRoleNames.some(rn => roles.includes(rn));
    if (!hasAccess) return <Navigate to="/dashboard" replace />;
    return <>{children}</>;
}

/** Administradores ven el Dashboard BI; el resto conserva su panel personal. */
function DashboardHome() {
    const { user } = useAuth();
    const isAdmin = getUserRoleNames(user).some((rn) => (ADMIN as string[]).includes(rn));
    return isAdmin ? <BiDashboard /> : <Dashboard />;
}

/** Self-service is only meaningful for users with a persisted employee profile. */
function InternalEmployeeGuard({ permission, children }: { permission?: string; children: React.ReactNode }) {
    const { user } = useAuth();
    if (!user || user.accountType !== 'INTERNAL' || !user.employeeId) {
        return <Navigate to="/dashboard" replace />;
    }
    if (permission && !hasPermission(user, permission, Object.values(ROLES))) {
        return <Navigate to="/dashboard" replace />;
    }
    return <>{children}</>;
}

// Lazy-loaded pages (code-split per route)
const Dashboard = lazy(() => import('./pages/Dashboard'));
const BiDashboard = lazy(() => import('./pages/dashboard/BiDashboard'));
const UiPlayground = import.meta.env.DEV ? lazy(() => import('./pages/UiPlayground')) : null;
const Tables = lazy(() => import('./pages/Tables'));
const Kitchen = lazy(() => import('./pages/Kitchen'));
const Users = lazy(() => import('./pages/Users'));
const Menu = lazy(() => import('./pages/Menu'));
const Orders = lazy(() => import('./pages/Orders'));
const Inventory = lazy(() => import('./pages/Inventory'));
const UnitsOfMeasure = lazy(() => import('./pages/UnitsOfMeasure'));
const ProductUnitSettings = lazy(() => import('./pages/ProductUnitSettings'));
const Suppliers = lazy(() => import('./pages/Suppliers'));
const PurchaseOrders = lazy(() => import('./pages/PurchaseOrders'));
const PurchaseOrderForm = lazy(() => import('./pages/PurchaseOrderForm'));
const ProductionRecipes = lazy(() => import('./pages/ProductionRecipes'));
const ProductionOrders = lazy(() => import('./pages/ProductionOrders'));
const ProductionDashboard = lazy(() => import('./pages/ProductionDashboard'));
const CashRegisters = lazy(() => import('./pages/CashRegisters'));
const CashShiftPage = lazy(() => import('./pages/CashShift'));
const Branches = lazy(() => import('./pages/Branches'));
const SettingsPage = lazy(() => import('./pages/settings/SettingsPage'));
const AsistenteIA = lazy(() => import('./pages/settings/AsistenteIA'));
const PropuestasAsistente = lazy(() => import('./pages/settings/PropuestasAsistente'));
const RolesPermissions = lazy(() => import('./pages/RolesPermissions'));
const Reservations = lazy(() => import('./pages/Reservations'));
const InvoiceHistory = lazy(() => import('./pages/InvoiceHistory'));
const Companies = lazy(() => import('./pages/Companies'));
const WasteReport = lazy(() => import('./pages/WasteReport'));
const SurveyReport = lazy(() => import('./pages/SurveyReport'));
const InventoryCountReview = lazy(() => import('./pages/inventory-count/InventoryCountReview'));
const BankReconciliation = lazy(() => import('./pages/BankReconciliation'));
const Kardex = lazy(() => import('./pages/Kardex'));
const Catering = lazy(() => import('./pages/Catering'));
const CateringServices = lazy(() => import('./pages/CateringServices'));
const Categories = lazy(() => import('./pages/Categories'));
const Brands = lazy(() => import('./pages/Brands'));
const Promotions = lazy(() => import('./pages/Promotions'));
const WarehousesPage = lazy(() => import('./pages/Warehouses'));
const CostReport = lazy(() => import('./pages/CostReport'));
const Reports = lazy(() => import('./pages/Reports'));
const PedidosYaIntegration = lazy(() => import('./pages/PedidosYaIntegration'));
const PrinterSettings = lazy(() => import('./pages/PrinterSettings'));
const Profile = lazy(() => import('./pages/Profile'));
const ChangePassword = lazy(() => import('./pages/ChangePassword'));
const HrDashboard = lazy(() => import('./pages/hr/HrDashboard'));
const Employees = lazy(() => import('./pages/hr/Employees'));
const EmployeeDetail = lazy(() => import('./pages/hr/EmployeeDetail'));
const Schedules = lazy(() => import('./pages/hr/Schedules'));
const ShiftTemplates = lazy(() => import('./pages/hr/ShiftTemplates'));
const MySchedule = lazy(() => import('./pages/hr/MySchedule'));
const TimeClock = lazy(() => import('./pages/hr/TimeClock'));
const Biometrics = lazy(() => import('./pages/hr/Biometrics'));
const AttendanceReview = lazy(() => import('./pages/hr/AttendanceReview'));
const AttendanceSettings = lazy(() => import('./pages/hr/AttendanceSettings'));
const AttendanceManagement = lazy(() => import('./pages/hr/AttendanceManagement'));
const LeaveManagement = lazy(() => import('./pages/hr/LeaveManagement'));
const MyWorkforce = lazy(() => import('./pages/hr/MyWorkforce'));
const PayrollManagement = lazy(() => import('./pages/hr/PayrollManagement'));
const PayrollLegalSettings = lazy(() => import('./pages/hr/PayrollLegalSettings'));
const MyPayroll = lazy(() => import('./pages/hr/MyPayroll'));
const BenefitsManagement = lazy(() => import('./pages/hr/BenefitsManagement'));
const MyBenefits = lazy(() => import('./pages/hr/MyBenefits'));
const NotFound = lazy(() => import('./pages/NotFound'));

function App() {
    return (
        <ErrorBoundary>
        <ThemeProvider>
        <ToastProvider>
            <UpdateAvailableBanner />
            <LanguageProvider>
                <AuthProvider>
                    <CurrencyProvider>
                    <BrowserRouter>
                      <Suspense fallback={<LoadingSpinner />}>
                        <Routes>
                            <Route path="/login" element={<Login />} />

                            {/* Force password change (no layout, full-screen) */}
                            <Route path="/change-password" element={
                                <PrivateRoute><ChangePassword /></PrivateRoute>
                            } />

                            <Route element={<PrivateRoute><Layout /></PrivateRoute>}>
                                {/* Open to all authenticated users */}
                                <Route path="/dashboard" element={<DashboardHome />} />
                                {UiPlayground && <Route path="/dev/ui" element={<UiPlayground />} />}
                                <Route path="/profile" element={<Profile />} />
                                <Route path="/impresora" element={<PrinterSettings />} />
                                <Route path="/rh/mi-portal" element={<InternalEmployeeGuard><Navigate to="/profile?tab=hr" replace /></InternalEmployeeGuard>} />
                                <Route path="/rh/mi-portal/horario" element={<InternalEmployeeGuard permission="hr.schedule.self"><MySchedule /></InternalEmployeeGuard>} />
                                <Route path="/rh/marcaje" element={<InternalEmployeeGuard permission="hr.attendance.self"><TimeClock /></InternalEmployeeGuard>} />
                                <Route path="/rh/biometria" element={<InternalEmployeeGuard permission="hr.biometric.self"><Biometrics /></InternalEmployeeGuard>} />
                                <Route path="/rh/mi-portal/biometria" element={<Navigate to="/rh/biometria" replace />} />
                                <Route path="/rh/mi-portal/gestion" element={<InternalEmployeeGuard permission="hr.workforce.self"><MyWorkforce /></InternalEmployeeGuard>} />
                                <Route path="/rh/mi-portal/nomina" element={<InternalEmployeeGuard permission="hr.payroll.self"><MyPayroll /></InternalEmployeeGuard>} />
                                <Route path="/rh/mi-portal/prestaciones" element={<InternalEmployeeGuard permission="hr.benefits.self"><MyBenefits /></InternalEmployeeGuard>} />
                                <Route path="/manual" element={<Navigate to="/manual-usuario.html" replace />} />

                                {/* Human Resources – Owner administration + authenticated self-service */}
                                <Route path="/rh" element={<RoleGuard roles={HR_OWNER} permission="hr.dashboard.read"><HrDashboard /></RoleGuard>} />
                                <Route path="/rh/personal" element={<RoleGuard roles={HR_OWNER} permission="hr.employee.read"><Employees /></RoleGuard>} />
                                <Route path="/rh/personal/:employeeId" element={<RoleGuard roles={HR_OWNER} permission="hr.employee.read"><EmployeeDetail /></RoleGuard>} />
                                <Route path="/rh/horarios" element={<RoleGuard roles={HR_OWNER} permission="hr.schedule.read"><Schedules /></RoleGuard>} />
                                <Route path="/rh/horarios/jornadas" element={<RoleGuard roles={HR_OWNER} permission="hr.schedule.read"><ShiftTemplates /></RoleGuard>} />
                                <Route path="/rh/asistencia" element={<RoleGuard roles={HR_OWNER} permission="hr.attendance.review"><AttendanceReview /></RoleGuard>} />
                                <Route path="/rh/asistencia/configuracion" element={<RoleGuard roles={HR_OWNER} permission="hr.attendance.manage"><AttendanceSettings /></RoleGuard>} />
                                <Route path="/rh/jornadas" element={<RoleGuard roles={HR_OWNER} permission="hr.workforce.read"><AttendanceManagement /></RoleGuard>} />
                                <Route path="/rh/ausencias" element={<RoleGuard roles={HR_OWNER} permission="hr.workforce.read"><LeaveManagement /></RoleGuard>} />
                                <Route path="/rh/nomina" element={<RoleGuard roles={HR_OWNER} permission="hr.payroll.read"><PayrollManagement /></RoleGuard>} />
                                <Route path="/rh/nomina/configuracion-legal" element={<RoleGuard roles={HR_OWNER} permission="hr.payroll.manage"><PayrollLegalSettings /></RoleGuard>} />
                                <Route path="/rh/prestaciones" element={<RoleGuard roles={HR_OWNER} permission="hr.benefits.read"><BenefitsManagement /></RoleGuard>} />

                                {/* Operations – role-restricted */}
                                <Route path="/pos" element={<Navigate to="/tables" replace />} />
                                <Route path="/tables" element={<RoleGuard roles={WAITER_TABLE} permission="tables.map.view"><Tables /></RoleGuard>} />
                                <Route path="/kitchen" element={<RoleGuard roles={KITCHEN_ROLES} permission="kds.view"><Kitchen /></RoleGuard>} />
                                <Route path="/kds" element={<RoleGuard roles={KITCHEN_ROLES} permission="kds.view"><Kitchen displayMode /></RoleGuard>} />
                                <Route path="/orders" element={<RoleGuard roles={OPS} permission="orders.view"><Orders /></RoleGuard>} />
                                <Route path="/reservations" element={<RoleGuard roles={HOST_ROLES}><Reservations /></RoleGuard>} />
                                <Route path="/cash-registers" element={<RoleGuard roles={CASHIER}><CashRegisters /></RoleGuard>} />
                                <Route path="/cash-shifts/:id" element={<RoleGuard roles={CASHIER}><CashShiftPage /></RoleGuard>} />
                                <Route path="/invoices" element={<RoleGuard roles={CASHIER} permission="invoices.view"><InvoiceHistory /></RoleGuard>} />

                                {/* Management – admin + chef */}
                                <Route path="/menu" element={<RoleGuard roles={CHEF_MGMT} permission="view_menu"><Menu /></RoleGuard>} />
                                <Route path="/catering" element={<RoleGuard roles={CASHIER}><Catering /></RoleGuard>} />
                                <Route path="/catering-services" element={<RoleGuard roles={CASHIER}><CateringServices /></RoleGuard>} />
                                <Route path="/categories" element={<RoleGuard roles={CHEF_MGMT} permission="view_menu"><Categories /></RoleGuard>} />
                                <Route path="/menu-brands" element={<RoleGuard roles={CHEF_MGMT} permission="view_menu"><Brands /></RoleGuard>} />
                                <Route path="/promotions" element={<RoleGuard roles={ADMIN}><Promotions /></RoleGuard>} />
                                <Route path="/inventory" element={<RoleGuard roles={WAREHOUSE} permission="view_inventory"><Inventory /></RoleGuard>} />
                                <Route path="/production-dashboard" element={<RoleGuard roles={WAREHOUSE} permission="view_inventory"><ProductionDashboard /></RoleGuard>} />
                                <Route path="/production-recipes" element={<RoleGuard roles={WAREHOUSE} permission="view_inventory"><ProductionRecipes /></RoleGuard>} />
                                <Route path="/production-orders" element={<RoleGuard roles={WAREHOUSE} permission="view_inventory"><ProductionOrders /></RoleGuard>} />
                                <Route path="/units-of-measure" element={<RoleGuard roles={WAREHOUSE} permission="view_inventory"><UnitsOfMeasure /></RoleGuard>} />
                                <Route path="/inventory/:productId/units" element={<RoleGuard roles={WAREHOUSE} permission="view_inventory"><ProductUnitSettings /></RoleGuard>} />
                                <Route path="/kardex" element={<RoleGuard roles={WAREHOUSE} permission="view_inventory"><Kardex /></RoleGuard>} />
                                <Route path="/suppliers" element={<RoleGuard roles={WAREHOUSE} permission="view_inventory"><Suppliers /></RoleGuard>} />
                                <Route path="/purchase-orders" element={<RoleGuard roles={WAREHOUSE} permission="view_inventory"><PurchaseOrders /></RoleGuard>} />
                                <Route path="/purchase-orders/new" element={<RoleGuard roles={WAREHOUSE} permission="view_inventory"><PurchaseOrderForm /></RoleGuard>} />
                                <Route path="/purchase-orders/:id" element={<RoleGuard roles={WAREHOUSE} permission="view_inventory"><PurchaseOrderForm /></RoleGuard>} />
                                <Route path="/warehouses" element={<RoleGuard roles={WAREHOUSE} permission="view_inventory"><WarehousesPage /></RoleGuard>} />
                                <Route path="/cost-report" element={<RoleGuard roles={ADMIN} permission="view_reports"><CostReport /></RoleGuard>} />
                                <Route path="/reporteria" element={<RoleGuard roles={ADMIN} permission="view_reports"><Reports /></RoleGuard>} />
                                <Route path="/reporteria/:reportId" element={<RoleGuard roles={ADMIN} permission="view_reports"><Reports /></RoleGuard>} />
                                <Route path="/users" element={<RoleGuard roles={ADMIN} permission="view_users"><Users /></RoleGuard>} />
                                <Route path="/waste-report" element={<RoleGuard roles={ADMIN} permission="view_reports"><WasteReport /></RoleGuard>} />
                                <Route path="/inventario/conteos" element={<RoleGuard roles={ADMIN}><InventoryCountReview /></RoleGuard>} />
                                <Route path="/encuestas" element={<RoleGuard roles={ADMIN} permission="surveys.view"><SurveyReport /></RoleGuard>} />
                                <Route path="/bank-reconciliation" element={<RoleGuard roles={ADMIN} permission="view_reports"><BankReconciliation /></RoleGuard>} />

                                {/* Configuration – admin/superadmin */}
                                <Route path="/branches" element={<RoleGuard roles={ADMIN} permission="view_branches"><Branches /></RoleGuard>} />
                                <Route path="/integraciones/pedidosya" element={<RoleGuard roles={ADMIN}><PedidosYaIntegration /></RoleGuard>} />
                                <Route path="/settings" element={<RoleGuard roles={ADMIN}><SettingsPage /></RoleGuard>} />
                                <Route path="/configuracion/asistente-ia" element={<RoleGuard roles={ADMIN}><AsistenteIA /></RoleGuard>} />
                                <Route path="/configuracion/asistente-ia/propuestas" element={<RoleGuard roles={ADMIN} permission="hr.workforce.approve"><PropuestasAsistente /></RoleGuard>} />
                                <Route path="/roles-permissions" element={<RoleGuard roles={ADMIN}><RolesPermissions /></RoleGuard>} />
                                <Route path="/companies" element={<RoleGuard roles={PLATFORM_ADMIN}><Companies /></RoleGuard>} />
                            </Route>

                            <Route path="/" element={<HomeRedirect />} />
                            <Route path="*" element={<NotFound />} />
                        </Routes>
                      </Suspense>
                    </BrowserRouter>
                    </CurrencyProvider>
                </AuthProvider>
            </LanguageProvider>
        </ToastProvider>
        </ThemeProvider>
        </ErrorBoundary>
    );
}

export default App;
