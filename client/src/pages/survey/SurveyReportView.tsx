import { Award, MessageSquare, Phone, Star } from 'lucide-react';
import { Checkbox, DataTable, EmptyState, StatCard, formatNumber, type Column } from '@/ui';
import {
    areaAverages, bestWaiter, delta, detractorAlerts, fmtAvg, fmtDelta, fmtNps, ineligibleLabel, monthLabel, npsTone, pct, trendPoints,
    type SurveyRanking, type SurveyRankingItem, type SurveyResponseRow, type SurveyResponsesPage, type SurveySummary,
} from '../../utils/surveyReport';
import './SurveyReport.css';

export interface SurveyReportViewProps {
    summary: SurveySummary;
    /** Resumen del periodo inmediato anterior (misma duración) para mostrar variaciones. */
    previous?: SurveySummary | null;
    /** Rango comparado (p. ej. "1–29 oct") para el texto de variación. */
    previousLabel?: string;
    ranking: SurveyRanking | null;
    alerts: SurveyResponseRow[];
    responses: SurveyResponsesPage;
    detractorsOnly: boolean;
    onToggleDetractors: (value: boolean) => void;
    onPageChange: (page: number) => void;
    showBranches: boolean;
    responsesError?: string | null;
    onRetryResponses?: () => void;
}

const dateTime = (iso: string) => new Date(iso).toLocaleString('es', { dateStyle: 'short', timeStyle: 'short' });

const rankingColumns: Column<SurveyRankingItem>[] = [
    { key: 'rank', header: '#', type: 'number', decimals: 0, render: (r) => r.rank },
    { key: 'name', header: 'Mesero', render: (r) => r.name || '—' },
    { key: 'branch', header: 'Sucursal', render: (r) => r.branchName ?? '—' },
    { key: 'responses', header: 'Respuestas', type: 'number', render: (r) => r.responses },
    { key: 'avg', header: 'Atención (1-5)', type: 'number', render: (r) => fmtAvg(r.attentionAvg) },
    { key: 'nps', header: 'NPS', type: 'number', render: (r) => fmtNps(r.nps) },
    { key: 'score', header: 'Puntaje', type: 'number', render: (r) => formatNumber(r.score, 2) },
];

/** Calificación 1-5 legible: estrella + número, con el área en el texto accesible. */
function Rating({ value, label }: { value: number | null; label: string }) {
    if (value === null || value === undefined) return <span className="survey-muted" aria-label={`${label}: sin calificar`}>—</span>;
    return (
        <span className={`survey-rating survey-rating-${value >= 4 ? 'good' : value <= 2 ? 'bad' : 'mid'}`} aria-label={`${label}: ${value} de 5`}>
            <Star size={13} aria-hidden="true" /> {value}
        </span>
    );
}

const responseColumns: Column<SurveyResponseRow>[] = [
    { key: 'date', header: 'Fecha', type: 'date', render: (r) => dateTime(r.createdAt) },
    { key: 'branch', header: 'Sucursal', render: (r) => r.branchName },
    { key: 'waiter', header: 'Mesero', render: (r) => r.waiterName },
    { key: 'nps', header: 'NPS', type: 'number', render: (r) => <span className={`survey-nps survey-nps-${r.nps <= 6 ? 'detractor' : r.nps >= 9 ? 'promoter' : 'passive'}`}>{r.nps}</span> },
    { key: 'waiterRating', header: 'Atención', render: (r) => <Rating value={r.waiterRating} label="Atención" /> },
    { key: 'foodRating', header: 'Comida', render: (r) => <Rating value={r.foodRating} label="Comida" /> },
    { key: 'waitRating', header: 'Espera', render: (r) => <Rating value={r.waitRating} label="Tiempo de espera" /> },
    { key: 'ambienceRating', header: 'Ambiente', render: (r) => <Rating value={r.ambienceRating} label="Ambiente" /> },
    { key: 'comment', header: 'Comentario', render: (r) => r.comment ?? '' },
    { key: 'phone', header: 'Teléfono', render: (r) => r.contactPhone ?? '' },
];

const CHART_W = 640;
const CHART_H = 220;
const PAD = { left: 40, right: 12, top: 10, bottom: 26 };

/** NPS va de -100 a 100: línea SVG propia con el eje simétrico (los gráficos de @/ui parten de 0). */
function NpsTrendChart({ points }: { points: { label: string; nps: number | null }[] }) {
    if (points.length === 0) return <p className="ui-chart__empty">Sin datos en el periodo</p>;
    const pw = CHART_W - PAD.left - PAD.right;
    const ph = CHART_H - PAD.top - PAD.bottom;
    const x = (i: number) => PAD.left + (points.length === 1 ? pw / 2 : (i * pw) / (points.length - 1));
    const y = (v: number) => PAD.top + ((100 - Math.max(-100, Math.min(100, v))) / 200) * ph;
    const segments: string[] = [];
    let current = '';
    points.forEach((p, i) => {
        if (p.nps === null || !Number.isFinite(p.nps)) return;
        current += `${current ? ' L' : 'M'}${x(i).toFixed(1)} ${y(p.nps).toFixed(1)}`;
    });
    if (current) segments.push(current);
    const step = Math.max(1, Math.ceil(points.length / 6));
    return (
        <svg className="survey-trend-svg" viewBox={`0 0 ${CHART_W} ${CHART_H}`} focusable="false" aria-hidden="true">
            {[-100, -50, 0, 50, 100].map((t) => (
                <g key={t}>
                    <line x1={PAD.left} x2={CHART_W - PAD.right} y1={y(t)} y2={y(t)} stroke="var(--ui-border)" strokeDasharray={t === 0 ? undefined : '3 3'} />
                    <text x={PAD.left - 6} y={y(t) + 4} textAnchor="end" fontSize="11" fill="var(--ui-text-muted)">{t}</text>
                </g>
            ))}
            {segments.map((d) => <path key={d} d={d} fill="none" stroke="var(--ui-primary)" strokeWidth={2} />)}
            {points.map((p, i) => (
                <g key={p.label + i}>
                    {p.nps !== null && Number.isFinite(p.nps) && (
                        <circle cx={x(i)} cy={y(p.nps)} r={3} fill="var(--ui-primary)"><title>{`${p.label}: NPS ${p.nps}`}</title></circle>
                    )}
                    {i % step === 0 && <text x={x(i)} y={CHART_H - 6} textAnchor="middle" fontSize="11" fill="var(--ui-text-muted)">{p.label}</text>}
                </g>
            ))}
        </svg>
    );
}

export default function SurveyReportView({
    summary, previous, previousLabel, ranking, alerts, responses, detractorsOnly, onToggleDetractors, onPageChange, showBranches, responsesError, onRetryResponses,
}: SurveyReportViewProps) {
    const tone = npsTone(summary.nps);
    const areas = areaAverages(summary);
    const prevAreas = previous ? areaAverages(previous) : null;
    const rated = areas.filter((a) => a.value !== null);
    const weakest = rated.length > 1 ? rated.reduce((min, a) => ((a.value as number) < (min.value as number) ? a : min)) : null;
    const best = bestWaiter(ranking);
    const trend = trendPoints(summary.trend);
    const alertRows = detractorAlerts(alerts);
    const empty = summary.responses === 0;
    const callable = alertRows.filter((r) => r.contactPhone).length;
    const npsDelta = delta(summary.nps, previous?.nps);
    const promoterPct = pct(summary.promoters, summary.responses);
    const passivePct = pct(summary.passives, summary.responses);
    const detractorPct = pct(summary.detractors, summary.responses);
    const prevPromoterPct = previous && previous.responses > 0 ? pct(previous.promoters, previous.responses) : null;
    const promoterDelta = delta(promoterPct, prevPromoterPct);
    const segments = [
        { key: 'detractor', label: 'Detractores', range: '0 a 6', count: summary.detractors, pct: detractorPct },
        { key: 'passive', label: 'Pasivos', range: '7 y 8', count: summary.passives, pct: passivePct },
        { key: 'promoter', label: 'Promotores', range: '9 y 10', count: summary.promoters, pct: promoterPct },
    ];

    if (empty) {
        return (
            <div className="survey-report">
                <EmptyState
                    icon={MessageSquare}
                    title="Sin respuestas en el período"
                    description={(
                        <>
                            Para empezar a recolectar encuestas: 1) pide a tus meseros que ofrezcan la encuesta al cliente al cerrar la cuenta,
                            2) el cliente califica su visita de 0 a 10 y evalúa atención, comida, espera y ambiente,
                            3) en cuanto lleguen respuestas verás aquí el NPS, la tendencia y el ranking de meseros.
                            Si ya recolectas encuestas, amplía el rango de fechas o cambia de sucursal.
                        </>
                    )}
                />
            </div>
        );
    }

    return (
        <div className="survey-report">
            <div className="survey-kpis">
                <StatCard
                    label="NPS"
                    value={fmtNps(summary.nps)}
                    tone={tone}
                    context={(
                        <>
                            <span className="survey-scale" role="img" aria-label={`NPS ${fmtNps(summary.nps)} en una escala de -100 a 100`}>
                                <span className="survey-scale-marker" style={{ left: `${(((summary.nps ?? 0) + 100) / 200) * 100}%` }} />
                            </span>
                            <span className="survey-scale-ends"><span>-100</span><span>0</span><span>100</span></span>
                            <span className="survey-context-line">{fmtDelta(npsDelta, 0, ' pts', previousLabel)}</span>
                            <span className="survey-context-line">{summary.responses} respuestas en el período</span>
                        </>
                    )}
                />
                <StatCard
                    label="Promotores"
                    value={`${promoterPct}%`}
                    tone={promoterPct >= 60 ? 'success' : promoterPct >= 40 ? 'warning' : 'danger'}
                    context={`${fmtDelta(promoterDelta, 0, ' pts', previousLabel)} · ${passivePct}% pasivos · ${detractorPct}% detractores`}
                />
                {weakest && (
                    <StatCard
                        label="Punto a mejorar"
                        value={fmtAvg(weakest.value)}
                        tone="warning"
                        context={`${weakest.label} es el área con la calificación más baja (de 5)`}
                    />
                )}
                {alertRows.length > 0 && (
                    <StatCard
                        label="Detractores por contactar"
                        value={formatNumber(callable, 0)}
                        tone="danger"
                        context={`${callable === 1 ? 'deja' : 'dejan'} teléfono, de ${alertRows.length} ${alertRows.length === 1 ? 'detractor' : 'detractores'} del período`}
                    />
                )}
            </div>

            <div className="survey-split">
                <section className="survey-section">
                    <h2>Tendencia semanal de NPS</h2>
                    <div className="survey-chart" role="img" aria-label="Tendencia semanal de NPS">
                        <NpsTrendChart points={trend} />
                    </div>
                </section>
                <section className="survey-section">
                    <h2>Distribución de puntajes</h2>
                    <div className="survey-stack" role="img" aria-label={`Detractores ${detractorPct}%, pasivos ${passivePct}%, promotores ${promoterPct}%`}>
                        {segments.filter((x) => x.count > 0).map((x) => (
                            <span key={x.key} className={`survey-stack-seg survey-seg-${x.key}`} style={{ flexGrow: x.count }} title={`${x.label}: ${x.count} (${x.pct}%)`}>{x.pct >= 8 ? `${x.pct}%` : ''}</span>
                        ))}
                    </div>
                    <ul className="survey-legend">
                        {segments.map((x) => (
                            <li key={x.key}>
                                <span className={`survey-dot survey-seg-${x.key}`} aria-hidden="true" />
                                <span className="survey-legend-name">{x.label} <small className="survey-muted">({x.range})</small></span>
                                <span className="survey-legend-count">{x.count}</span>
                                <span className="survey-legend-pct">{x.pct}%</span>
                            </li>
                        ))}
                    </ul>
                </section>
            </div>

            <section className="survey-section">
                <h2>Calificación por área <small className="survey-muted">(promedio de 1 a 5)</small></h2>
                <ul className="survey-bars">
                    {areas.map((a, i) => {
                        const d = delta(a.value, prevAreas?.[i]?.value, 1);
                        return (
                            <li key={a.key}>
                                <span className="survey-bar-label">{a.label}</span>
                                <span className="survey-bar-track"><span className={`survey-bar-fill${a === weakest ? ' is-weak' : ''}`} style={{ width: `${((a.value ?? 0) / 5) * 100}%` }} /></span>
                                <span className="survey-bar-value">{fmtAvg(a.value)}</span>
                                <span className={`survey-bar-delta${d === null || d === 0 ? '' : d > 0 ? ' is-up' : ' is-down'}`}>{d === null ? '' : d === 0 ? '=' : `${d > 0 ? '▲ +' : '▼ −'}${formatNumber(Math.abs(d), 1)}`}</span>
                            </li>
                        );
                    })}
                </ul>
            </section>

            <section className="survey-section">
                <h2>Mejor mesero de {ranking ? monthLabel(ranking.month) : 'el mes'}</h2>
                {best ? (
                    <p className="survey-best">
                        <Award size={22} aria-hidden="true" />
                        <strong>{best.name}</strong>
                        <span><Star size={14} aria-hidden="true" /> {fmtAvg(best.attentionAvg)} en atención · {best.responses} opiniones · NPS {fmtNps(best.nps)}</span>
                    </p>
                ) : (
                    <p className="survey-muted">Aún no hay meseros con opiniones suficientes este mes.</p>
                )}
                {ranking && ranking.items.length > 0 && (
                    <DataTable<SurveyRankingItem> columns={rankingColumns} rows={ranking.items} rowKey={(r) => r.userId} ariaLabel="Ranking de meseros" pagination={{ mode: 'client' }} />
                )}
                {ranking && ranking.ineligible.length > 0 && (
                    <ul className="survey-ineligible">
                        {ranking.ineligible.map((w) => (
                            <li key={w.userId}><strong>{w.name || '—'}</strong> <span>{ineligibleLabel(w, ranking.minResponses)}</span></li>
                        ))}
                    </ul>
                )}
            </section>

            {showBranches && summary.byBranch.length > 1 && (
                <section className="survey-section">
                    <h2>Comparativo por sucursal</h2>
                    <ul className="survey-branches">
                        {summary.byBranch.map((b) => (
                            <li key={b.branchId}>
                                <span>{b.name}</span>
                                <span>{b.responses} respuestas</span>
                                <span className={`survey-nps-text kpi-${npsTone(b.nps)}`}>NPS {fmtNps(b.nps)}</span>
                            </li>
                        ))}
                    </ul>
                </section>
            )}

            <section className="survey-section">
                <h2>Alertas de detractores <small className="survey-muted">(últimos con teléfono primero)</small></h2>
                {alertRows.length === 0 ? (
                    <p className="survey-muted">Sin detractores en el período.</p>
                ) : (
                    <ul className="survey-alerts">
                        {alertRows.map((r) => (
                            <li key={r.id}>
                                <span className="survey-nps survey-nps-detractor">{r.nps}</span>
                                <span className="survey-alert-main">{r.comment ?? 'Sin comentario'}<small>{r.waiterName} · {r.branchName} · {dateTime(r.createdAt)}</small></span>
                                {r.contactPhone && <span className="survey-alert-phone"><Phone size={14} aria-hidden="true" /> <a href={`tel:${r.contactPhone}`}>{r.contactPhone}</a></span>}
                            </li>
                        ))}
                    </ul>
                )}
            </section>

            <section className="survey-section">
                <div className="survey-section-head">
                    <h2>Respuestas</h2>
                    <Checkbox label="Solo detractores" checked={detractorsOnly} onChange={(e) => onToggleDetractors(e.target.checked)} />
                </div>
                <DataTable<SurveyResponseRow>
                    columns={responseColumns}
                    rows={responses.items}
                    rowKey={(r) => r.id}
                    ariaLabel="Respuestas de encuesta"
                    empty="Sin respuestas"
                    error={responsesError}
                    onRetry={onRetryResponses}
                    pagination={{
                        mode: 'server',
                        page: responses.page,
                        pageSize: responses.pageSize,
                        total: responses.total,
                        onChange: (page) => onPageChange(page),
                    }}
                    pageSizeOptions={[responses.pageSize]}
                />
            </section>
        </div>
    );
}
