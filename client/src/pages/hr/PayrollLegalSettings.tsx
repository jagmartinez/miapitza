import {
  Badge, Button, Checkbox, DataTable, EmptyState, Field, FormSection, FullScreenModal, IconButton, Input, LoadErrorState, PageContent, PageHeader, Tabs, formatMoney, formatPercent,
} from '@/ui';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarDays,
  Copy,
  Eye,
  Landmark,
  LockKeyhole,
  Plus,
  RefreshCw,
  Scale,
} from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import HrLoading from '../../components/hr/HrLoading';
import PayrollOnlineNotice from '../../components/hr/PayrollOnlineNotice';
import PayrollRuleConfigurationPanel from '../../components/hr/PayrollRuleConfigurationPanel';
import PayrollRuleForm from '../../components/hr/PayrollRuleForm';
import PayrollStatusPill from '../../components/hr/PayrollStatusPill';
import usePayrollOnline from '../../components/hr/usePayrollOnline';
import {
  createPayrollIdempotencyKey,
  getPayrollErrorMessage,
  payrollClient,
} from '../../components/hr/payrollClient';
import { useAppToast } from '../../context/ToastContext';
import type {
  HrPayrollConfigurationReviewPayload,
  HrPayrollConfigurationUploadPayload,
  HrPayrollCompanyTaxProfile,
  HrPayrollRuleConfigurationRevision,
  HrPayrollRulePayload,
  HrPayrollRuleVersion,
  HrPayrollTransitionPayload,
} from '../../types/hr-payroll';
import './payroll.css';
import './payroll-legal.css';
import { HrModalFooterSlot } from '../../components/hr/HrModalFormShell';
import form from '../../components/hr/hrForm.module.css';

type WorkspaceTab = 'summary' | 'configuration' | 'versions';

function formatLegalDate(value?: string | null) {
  if (!value) return 'Sin fecha fin';
  const date = new Date(value.length === 10 ? `${value}T12:00:00` : value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('es-NI', { day: '2-digit', month: 'short', year: 'numeric' }).format(date);
}

export default function PayrollLegalSettings() {
  const online = usePayrollOnline();
  const { success: showSuccess, error: showError } = useAppToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const [rules, setRules] = useState<HrPayrollRuleVersion[]>([]);
  const [companyTaxProfile, setCompanyTaxProfile] = useState<HrPayrollCompanyTaxProfile | null>(null);
  const [selectedRuleId, setSelectedRuleId] = useState('');
  const [revisions, setRevisions] = useState<HrPayrollRuleConfigurationRevision[]>([]);
  const [loading, setLoading] = useState(true);
  const [configurationLoading, setConfigurationLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [cloneSource, setCloneSource] = useState<HrPayrollRuleVersion | null>(null);
  const [activationReason, setActivationReason] = useState('Activación de parámetros legales verificados');
  const [activationConfirmed, setActivationConfirmed] = useState(false);
  const [activationOpen, setActivationOpen] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('summary');
  const [error, setError] = useState<string | null>(null);
  const requestedRuleId = searchParams.get('ruleId') || '';
  const initialRequestedRuleId = useRef(requestedRuleId);

  const selectedRule = useMemo(
    () => rules.find((rule) => String(rule.id) === selectedRuleId) ?? null,
    [rules, selectedRuleId]
  );
  const activeRule = useMemo(() => rules.find((rule) => rule.status === 'ACTIVE') ?? null, [rules]);

  const loadRules = useCallback(async (preferredId?: string) => {
    setLoading(true);
    setError(null);
    try {
      const [result, profile] = await Promise.all([
        payrollClient.getRules({ limit: 100 }),
        payrollClient.getCompanyTaxProfile(),
      ]);
      setRules(result.items);
      setCompanyTaxProfile(profile);
      const requested = preferredId || '';
      const next = result.items.find((rule) => String(rule.id) === requested)
        ?? result.items.find((rule) => rule.status === 'ACTIVE')
        ?? result.items[0]
        ?? null;
      setSelectedRuleId(next ? String(next.id) : '');
    } catch (loadError) {
      setRules([]);
      setCompanyTaxProfile(null);
      setSelectedRuleId('');
      setError(getPayrollErrorMessage(loadError, 'No fue posible cargar las reglas legales de nómina.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadRules(initialRequestedRuleId.current); }, [loadRules]);

  const loadRevisions = useCallback(async (ruleId: number) => {
    setConfigurationLoading(true);
    try {
      setRevisions(await payrollClient.getRuleConfigurations(ruleId));
    } catch (loadError) {
      setRevisions([]);
      showError(getPayrollErrorMessage(loadError, 'No fue posible cargar las revisiones legales.'));
    } finally {
      setConfigurationLoading(false);
    }
  }, [showError]);

  useEffect(() => {
    if (selectedRuleId && !requestedRuleId) setSearchParams({ ruleId: selectedRuleId }, { replace: true });
  }, [requestedRuleId, selectedRuleId, setSearchParams]);

  useEffect(() => {
    if (requestedRuleId && requestedRuleId !== selectedRuleId && rules.some((rule) => String(rule.id) === requestedRuleId)) {
      setSelectedRuleId(requestedRuleId);
    }
  }, [requestedRuleId, rules, selectedRuleId]);

  useEffect(() => {
    const ruleId = Number(selectedRuleId);
    if (!Number.isInteger(ruleId) || ruleId <= 0) {
      setRevisions([]);
      return;
    }
    void loadRevisions(ruleId);
  }, [loadRevisions, selectedRuleId]);

  const refreshSelected = async (ruleId: number) => {
    const [ruleResult, configurationResult] = await Promise.all([
      payrollClient.getRules({ limit: 100 }),
      payrollClient.getRuleConfigurations(ruleId),
    ]);
    setRules(ruleResult.items);
    setSelectedRuleId(String(ruleId));
    setRevisions(configurationResult);
  };

  const saveRule = async (payload: HrPayrollRulePayload) => {
    setSaving(true);
    try {
      const created = cloneSource
        ? await payrollClient.cloneRule(cloneSource.id, { ...payload, expectedRevision: cloneSource.revision }, createPayrollIdempotencyKey())
        : await payrollClient.createRule(payload, createPayrollIdempotencyKey());
      showSuccess(cloneSource
        ? 'Borrador clonado. Revisa los cambios, guarda una nueva revisión y envíala a validación.'
        : 'Regla base creada. Ya puedes configurar INSS, INATEC e IR laboral.');
      setCreateOpen(false);
      setCloneSource(null);
      // La versión nueva aún no tiene parámetros: abre directamente la pestaña donde se configuran.
      setWorkspaceTab('configuration');
      await loadRules(String(created.id));
    } catch (mutationError) {
      showError(getPayrollErrorMessage(mutationError, cloneSource ? 'No fue posible clonar la versión.' : 'No fue posible crear la regla base.'));
    } finally {
      setSaving(false);
    }
  };

  const uploadConfiguration = async (payload: HrPayrollConfigurationUploadPayload) => {
    if (!selectedRule) return;
    setSaving(true);
    try {
      await payrollClient.uploadRuleConfiguration(selectedRule.id, payload, createPayrollIdempotencyKey());
      showSuccess('Configuración guardada y enviada a validación independiente.');
      await refreshSelected(selectedRule.id);
    } catch (mutationError) {
      showError(getPayrollErrorMessage(mutationError, 'No fue posible guardar la configuración legal.'));
    } finally {
      setSaving(false);
    }
  };

  const reviewConfiguration = async (payload: HrPayrollConfigurationReviewPayload) => {
    if (!selectedRule) return;
    setSaving(true);
    try {
      await payrollClient.reviewRuleConfiguration(selectedRule.id, payload, createPayrollIdempotencyKey());
      showSuccess(payload.decision === 'VALIDATED' ? 'Configuración validada. Ya puede activarse.' : 'Configuración rechazada. Puedes corregirla en una nueva revisión.');
      await refreshSelected(selectedRule.id);
    } catch (mutationError) {
      showError(getPayrollErrorMessage(mutationError, 'No fue posible registrar el dictamen.'));
    } finally {
      setSaving(false);
    }
  };

  const activateRule = async () => {
    if (!selectedRule || !activationConfirmed || activationReason.trim().length < 3) return;
    setSaving(true);
    try {
      const payload: HrPayrollTransitionPayload = { reason: activationReason.trim(), confirmed: true, expectedRevision: selectedRule.revision };
      await payrollClient.activateRule(selectedRule.id, payload, createPayrollIdempotencyKey());
      showSuccess('Regla activada. Se aplicará a las nóminas dentro de su vigencia.');
      setActivationConfirmed(false);
      setActivationOpen(false);
      await refreshSelected(selectedRule.id);
    } catch (mutationError) {
      showError(getPayrollErrorMessage(mutationError, 'No fue posible activar la regla legal.'));
    } finally {
      setSaving(false);
    }
  };

  const activeRevision = selectedRule
    ? revisions.find((revision) => revision.id === selectedRule.activeConfigurationRevisionId)
      ?? revisions.find((revision) => revision.status === 'VALIDATED')
      ?? revisions[0]
    : undefined;
  const validatedRevision = revisions.find((revision) => revision.status === 'VALIDATED');
  const pendingRevision = revisions.find((revision) => revision.status === 'UPLOADED');
  const statutory = activeRevision?.configuration.statutory;
  const selectedProfileIsCurrent = !statutory || (
    statutory.companyTaxRegime.code === companyTaxProfile?.taxRegime &&
    statutory.companyTaxRegime.incomeTaxApplicability === (companyTaxProfile?.incomeTaxWithholding ? 'APPLIES' : 'DOES_NOT_APPLY') &&
    statutory.companyTaxRegime.sourceReference === companyTaxProfile?.sourceReference
  );

  const regimeLabel = companyTaxProfile
    ? companyTaxProfile.taxRegime === 'GENERAL' ? 'General' : companyTaxProfile.taxRegime === 'SIMPLIFIED_FIXED_QUOTA' ? 'Cuota fija / simplificado' : companyTaxProfile.taxRegime === 'SPECIAL' ? 'Especial' : companyTaxProfile.taxRegime === 'EXEMPT' ? 'Exento' : 'Otro'
    : '';
  const showCommandCenter = !loading && !error && Boolean(companyTaxProfile);
  const lifecycleTitle = selectedRule
    ? selectedRule.status === 'ACTIVE' ? 'Activa en nómina' : selectedRule.status === 'RETIRED' ? 'Retirada' : validatedRevision ? 'Validada, lista para activar' : pendingRevision ? 'Esperando revisión independiente' : 'Borrador editable'
    : '';
  const lifecycleHelp = selectedRule
    ? selectedRule.status === 'ACTIVE' ? 'Participa en los cálculos cuya fecha cae dentro de su vigencia.' : validatedRevision ? 'Los parámetros ya están congelados. Confirma la vigencia para activarla.' : pendingRevision ? 'Otra persona debe aprobar o rechazar la revisión cargada.' : 'Configura tasas, tramos y conceptos; luego envíalos a revisión.'
    : '';
  const canActivate = Boolean(selectedRule && selectedRule.status === 'DRAFT' && validatedRevision);
  const currency = activeRevision?.configuration.currency;
  const currencySymbol = currency === 'USD' ? 'US$' : currency === 'NIO' || !currency ? 'C$' : currency;
  const money = (value: string | null | undefined) => (value == null || value === '' || !Number.isFinite(Number(value)) ? 'N/D' : formatMoney(value, currencySymbol));
  const pct = (value: string | null | undefined) => (value == null || value === '' || !Number.isFinite(Number(value)) ? 'N/D' : formatPercent(Number(value) * 100));
  const brackets = statutory?.incomeTax.brackets ?? [];
  const selectRule = (rule: HrPayrollRuleVersion) => {
    setActivationConfirmed(false);
    setSelectedRuleId(String(rule.id));
    setSearchParams({ ruleId: String(rule.id) }, { replace: true });
    setWorkspaceTab('summary');
  };
  const openClone = (rule: HrPayrollRuleVersion) => { setCloneSource(rule); setCreateOpen(true); };

  return (
    <PageContent>
      <PageHeader
        breadcrumb={['Recursos humanos', 'Nómina']}
        title="IR laboral, INSS e INATEC"
        description="Configura qué se retiene al empleado, qué aporta la empresa y desde cuándo se aplican esas reglas"
        actions={(
          <>
            <Button variant="ghost" icon={RefreshCw} onClick={() => void loadRules(selectedRuleId)} disabled={loading}>Actualizar</Button>
            {companyTaxProfile && <Button variant="ghost" icon={Landmark} onClick={() => navigate('/companies')}>Editar perfil fiscal</Button>}
            <Button variant="primary" icon={Plus} onClick={() => { setCloneSource(null); setCreateOpen(true); }} disabled={!online || !companyTaxProfile?.ready}>Nueva versión</Button>
          </>
        )}
      />

      {!online && <PayrollOnlineNotice online={online} />}

      {showCommandCenter && companyTaxProfile && (
        // Centro de control plano: datos del perfil fiscal sin tarjeta; las acciones viven en el PageHeader.
        <section className="hr-legal-overview" aria-label="Centro de control legal de nómina">
          <p className={form.help}>
            <strong>Centro de control legal · {companyTaxProfile.companyName}.</strong> Administra en un solo flujo el perfil fiscal, las vigencias y los parámetros congelados que utiliza cada nómina.
          </p>
          <dl className="hr-legal-overview-facts">
            <div><dt>Régimen DGI</dt><dd>{regimeLabel}</dd><dd className={form.cellSub}>{companyTaxProfile.incomeTaxWithholding ? 'Retiene IR laboral' : 'No retiene IR laboral'}</dd></div>
            <div><dt>Perfil maestro</dt><dd><Badge tone={companyTaxProfile.ready ? 'success' : 'warning'} dot>{companyTaxProfile.ready ? 'Confirmado' : 'Pendiente'}</Badge></dd><dd className={form.cellSub}>Fuente para nuevas versiones</dd></div>
            <div><dt>Versión activa</dt><dd>{activeRule ? `v${activeRule.version}` : 'Sin activar'}</dd><dd className={form.cellSub}>{activeRule?.name ?? 'Requiere configuración validada'}</dd></div>
          </dl>
        </section>
      )}

      {loading && <HrLoading text="Cargando configuración legal…" />}
      {!loading && error && <LoadErrorState message={error} onRetry={() => void loadRules()} />}
      {!loading && !error && rules.length === 0 && (
        <EmptyState
          icon={Scale}
          title="No hay una versión legal de nómina."
          description="Crea una vigencia para luego configurar tasas de INSS, INATEC y tramos de IR laboral."
          action={<Button variant="primary" onClick={() => { setCloneSource(null); setCreateOpen(true); }} disabled={!online || !companyTaxProfile?.ready}>Crear primera versión</Button>}
        />
      )}

      {!loading && !error && companyTaxProfile && !companyTaxProfile.ready && (
        <div className={`${form.alertWarning} ${form.actions}`} role="alert">
          <span><strong>El perfil fiscal de la empresa está pendiente.</strong> Confirma régimen, retención de IR y respaldo en Empresas. Hasta entonces no se pueden validar reglas ni iniciar nuevas corridas.</span>
          <Button variant="primary" onClick={() => navigate('/companies')}>Completar perfil</Button>
        </div>
      )}

      {!loading && !error && selectedRule && companyTaxProfile && (
        <section className="hr-legal-workspace" aria-label="Espacio de trabajo de la versión abierta">
          {/* Identidad de la versión abierta: plana, con sus acciones a la derecha. */}
          <section className="hr-legal-selected" aria-label="Versión legal seleccionada">
            <div className="hr-legal-selected-identity">
              <span className={form.cellSub}>Versión abierta</span>
              <h2 className={form.panelTitle}>{selectedRule.name} · v{selectedRule.version}</h2>
              <span className="hr-legal-selected-meta">
                <PayrollStatusPill status={selectedRule.status} />
                <span><CalendarDays size={14} aria-hidden="true" /> {formatLegalDate(selectedRule.effectiveFrom)} – {formatLegalDate(selectedRule.effectiveTo).toLocaleLowerCase()}</span>
                <span>Fuente: {selectedRule.sourceReference}</span>
              </span>
            </div>
            <div className="hr-legal-selected-actions">
              {selectedRule.activeConfigurationRevisionId && <Button type="button" icon={Copy} disabled={!companyTaxProfile.ready} onClick={() => openClone(selectedRule)}>Clonar para editar</Button>}
              {canActivate && <Button variant="primary" icon={LockKeyhole} onClick={() => { setActivationConfirmed(false); setActivationOpen(true); }} disabled={!online}>Activar versión</Button>}
            </div>
          </section>

          {!selectedProfileIsCurrent && (
            <div className={`${form.alertWarning} ${form.actions}`} role="alert">
              <span><strong>El perfil fiscal de Empresa cambió después de validar esta versión.</strong> La versión activa conserva su copia histórica. Clónala para crear un borrador con el régimen y la retención vigentes.</span>
              <Button variant="primary" type="button" icon={Copy} disabled={!companyTaxProfile.ready} onClick={() => openClone(selectedRule)}>Clonar ahora</Button>
            </div>
          )}

          <Tabs
            ariaLabel="Secciones de la configuración legal"
            active={workspaceTab}
            onChange={(id) => setWorkspaceTab(id as WorkspaceTab)}
            tabs={[
              { id: 'summary', label: 'Resumen' },
              { id: 'configuration', label: 'Parámetros y revisiones', badge: pendingRevision ? 1 : undefined },
              { id: 'versions', label: 'Versiones', badge: rules.length },
            ]}
          />

          {workspaceTab === 'summary' && (
            <div className="hr-legal-summary" role="tabpanel" aria-label="Resumen">
              <FormSection title={lifecycleTitle} description={lifecycleHelp}>
                <dl className="hr-legal-rates" aria-label="Estado de la versión">
                  <div><dt>Revisión</dt><dd>{activeRevision ? `v${activeRevision.revision} · ${activeRevision.status === 'VALIDATED' ? 'validada' : activeRevision.status === 'UPLOADED' ? 'pendiente' : 'rechazada'}` : 'Sin revisión'}</dd></div>
                  <div><dt>Siguiente acción</dt><dd>{selectedRule.status === 'ACTIVE' ? 'Consultar o clonar' : validatedRevision ? 'Activar versión' : pendingRevision ? 'Emitir dictamen' : 'Guardar para revisión'}</dd></div>
                  <div><dt>Uso en nómina</dt><dd>{selectedRule.status === 'ACTIVE' ? 'En uso' : selectedRule.status === 'RETIRED' ? 'Retirada' : validatedRevision ? 'Lista para activar' : 'Aún no'}</dd></div>
                  <div><dt>Vigencia</dt><dd>{formatLegalDate(selectedRule.effectiveFrom)} – {formatLegalDate(selectedRule.effectiveTo).toLocaleLowerCase()}</dd></div>
                </dl>
              </FormSection>

              <FormSection title="INSS e INATEC" description="INSS laboral se deduce al empleado; INSS patronal e INATEC son costo de la empresa.">
                {statutory ? (
                  <dl className="hr-legal-rates" aria-label="Obligaciones configuradas">
                    <div><dt>INSS laboral<small>Régimen {statutory.inss.regime}</small></dt><dd>{statutory.inss.applicability === 'DOES_NOT_APPLY' ? 'No aplica' : pct(statutory.inss.employeeRate)}</dd></div>
                    <div><dt>INSS patronal<small>Menos de {statutory.inss.employerSizeThreshold} empleados</small></dt><dd>{pct(statutory.inss.employerRateBelowThreshold)}</dd></div>
                    <div><dt>INSS patronal<small>Desde {statutory.inss.employerSizeThreshold} empleados</small></dt><dd>{pct(statutory.inss.employerRateAtOrAboveThreshold)}</dd></div>
                    <div><dt>Base mínima mensual INSS</dt><dd>{money(statutory.inss.minimumMonthlyContributionBase)}</dd></div>
                    <div><dt>INATEC patronal<small>{statutory.inatec.applicability === 'DOES_NOT_APPLY' ? 'Excepción documentada' : 'No se deduce al empleado'}</small></dt><dd>{statutory.inatec.applicability === 'DOES_NOT_APPLY' ? 'No aplica' : pct(statutory.inatec.employerRate)}</dd></div>
                    <div className="hr-legal-rates-source"><dt>Fuentes</dt><dd>INSS: {statutory.inss.sourceReference} · INATEC: {statutory.inatec.sourceReference}</dd></div>
                  </dl>
                ) : (
                  <p className={form.help}>Pendiente: esta versión aún no tiene una revisión configurada. Ábrela en «Parámetros y revisiones» para cargar tasas.</p>
                )}
              </FormSection>

              <FormSection
                title="Tabla progresiva de IR laboral"
                description={statutory
                  ? statutory.companyTaxRegime.incomeTaxApplicability === 'DOES_NOT_APPLY'
                    ? 'No aplica por régimen de la empresa.'
                    : `Tabla anual · régimen ${statutory.companyTaxRegime.code}. Impuesto = impuesto base + (renta anual − sobre exceso) × %.`
                  : 'Pendiente de configurar.'}
              >
                {statutory && (
                  <>
                    <DataTable
                      ariaLabel="Tabla progresiva de IR laboral"
                      rows={brackets.map((bracket, index) => ({ bracket, index }))}
                      rowKey={({ bracket, index }) => `${bracket.lowerBound}-${index}`}
                      pagination={{ mode: 'client' }}
                      empty={<EmptyState title="Sin tramos configurados" />}
                      columns={[
                        { key: 'bracket', header: 'Tramo', type: 'number', render: ({ index }) => <>{index + 1}</> },
                        { key: 'from', header: 'Desde', type: 'money', render: ({ bracket }) => <>{money(bracket.lowerBound)}</> },
                        { key: 'to', header: 'Hasta', type: 'money', render: ({ bracket }) => <>{bracket.upperBound === null ? 'En adelante' : money(bracket.upperBound)}</> },
                        { key: 'rate', header: '%', headerTitle: 'Porcentaje aplicable', type: 'percent', render: ({ bracket }) => <>{pct(bracket.rate)}</> },
                        { key: 'base', header: 'Impuesto base', type: 'money', render: ({ bracket }) => <>{money(bracket.baseTax)}</> },
                        { key: 'excess', header: 'Sobre exceso', type: 'money', render: ({ bracket }) => <>{money(bracket.excessOver)}</> },
                      ]}
                    />
                    <p className={form.help}>Fuente: {statutory.incomeTax.sourceReference}</p>
                  </>
                )}
              </FormSection>
            </div>
          )}

          {workspaceTab === 'configuration' && (
            <section role="tabpanel" aria-label="Parámetros de la versión">
              <FormSection title="Parámetros de la versión" description="Las tasas se muestran como porcentajes. Montos, fuentes y tramos quedan congelados después de validar.">
                <PayrollRuleConfigurationPanel key={`${selectedRule.id}-${selectedRule.revision}-${revisions[0]?.id ?? 'new'}`} rule={selectedRule} revisions={revisions} loading={configurationLoading} saving={saving} online={online} companyTaxProfile={companyTaxProfile} onUpload={uploadConfiguration} onReview={reviewConfiguration} />
              </FormSection>
            </section>
          )}

          {workspaceTab === 'versions' && (
            <section role="tabpanel" aria-label="Versiones legales">
              <FormSection title={`Versiones legales (${rules.length})`} description="Abre una fila para consultar. Para modificar una versión activa, clónala como borrador.">
                <DataTable
                  ariaLabel="Versiones legales"
                  rows={rules}
                  rowKey={(rule) => rule.id}
                  pagination={{ mode: 'client' }}
                  rowTone={(rule) => (String(rule.id) === selectedRuleId ? 'primary' : undefined)}
                  onRowClick={selectRule}
                  empty={<EmptyState title="Sin versiones" />}
                  columns={[
                    { key: 'version', header: 'Versión', render: (rule) => <span className={form.cellStack}><span className={form.cellSub}>Versión {rule.version}</span><span className={form.cellTitle}>{rule.name}</span></span> },
                    { key: 'validity', header: 'Vigencia', type: 'date', render: (rule) => <span className={form.cellStack}><span className={form.cellTitle}>{formatLegalDate(rule.effectiveFrom)}</span><span className={form.cellSub}>Hasta {formatLegalDate(rule.effectiveTo).toLocaleLowerCase()}</span></span> },
                    { key: 'status', header: 'Estado', type: 'status', render: (rule) => <PayrollStatusPill status={rule.status} /> },
                    { key: 'configuration', header: 'Configuración', render: (rule) => <span className={form.cellStack}><span className={form.cellTitle}>{rule.configurationSummary ? 'Configurada' : 'Pendiente'}</span><span className={form.cellSub}>{rule.configurationSummary || 'Sin revisión validada'}</span></span> },
                    {
                      key: 'actions',
                      header: 'Acciones',
                      width: '100px',
                      type: 'actions',
                      render: (rule) => {
                        const isSelected = String(rule.id) === selectedRuleId;
                        return <div className={form.rowActions}><IconButton size="sm" icon={Eye} tone={isSelected ? 'primary' : 'default'} tooltip={isSelected ? 'Abierta' : 'Abrir'} label={`Abrir ${rule.name}`} aria-pressed={isSelected} onClick={() => selectRule(rule)} />{rule.activeConfigurationRevisionId && <IconButton size="sm" icon={Copy} tooltip="Duplicar" label={`Clonar ${rule.name} para editar`} disabled={!companyTaxProfile.ready} onClick={() => openClone(rule)} />}</div>;
                      },
                    },
                  ]}
                />
              </FormSection>
            </section>
          )}
        </section>
      )}

      <FullScreenModal
        size="compact"
        isOpen={activationOpen && canActivate}
        onClose={() => { if (!saving) { setActivationConfirmed(false); setActivationOpen(false); } }}
        breadcrumb={['Recursos humanos', 'Nómina', 'Configuración legal']}
        title="Activar esta versión"
        footer={(
          <>
            <Button variant="ghost" onClick={() => { setActivationConfirmed(false); setActivationOpen(false); }} disabled={saving}>Cancelar</Button>
            <Button variant="primary" icon={LockKeyhole} loading={saving} onClick={() => void activateRule()} disabled={!online || !activationConfirmed || activationReason.trim().length < 3}>Activar versión legal</Button>
          </>
        )}
      >
        {selectedRule && (
          <FormSection title={`${selectedRule.name} · v${selectedRule.version}`} description={`Al activarla, las nuevas corridas con fecha dentro de ${selectedRule.effectiveFrom} – ${selectedRule.effectiveTo ?? 'sin fecha fin'} podrán usar estos parámetros.`}>
            <Field label="Motivo de activación" htmlFor="legal-activation-reason" required>
              <Input id="legal-activation-reason" value={activationReason} onChange={(event) => setActivationReason(event.target.value)} maxLength={900} />
            </Field>
            <Checkbox checked={activationConfirmed} onChange={(event) => setActivationConfirmed(event.target.checked)} label={<span>Confirmo la vigencia y que esta versión debe quedar disponible para calcular nómina.</span>} />
          </FormSection>
        )}
      </FullScreenModal>

      <FullScreenModal footer={<HrModalFooterSlot />} isOpen={createOpen} onClose={() => { if (!saving) { setCreateOpen(false); setCloneSource(null); } }} breadcrumb={['Recursos humanos', 'Nómina', 'Configuración legal']} title={cloneSource ? 'Clonar como nuevo borrador' : 'Nueva versión legal de nómina'}><PayrollRuleForm key={cloneSource?.id ?? 'new'} initial={cloneSource ? { ...cloneSource, effectiveFrom: '', effectiveTo: null } : null} online={online} saving={saving} onSubmit={saveRule} onCancel={() => { setCreateOpen(false); setCloneSource(null); }} notice={cloneSource ? <div className={form.alertInfo}>Se copiarán tasas, tramos y conceptos. Define la nueva vigencia; el perfil fiscal se actualizará desde Empresa y la copia deberá validarse antes de activarse.</div> : undefined} /></FullScreenModal>
    </PageContent>
  );
}
