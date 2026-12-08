import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import SurveyReportView, { type SurveyReportViewProps } from './SurveyReportView';
import { delta, previousRange, rangeLabel, type SurveyResponseRow } from '../../utils/surveyReport';

const resp = (id: number, nps: number, extra: Partial<SurveyResponseRow> = {}): SurveyResponseRow => ({
    id, createdAt: '2026-11-12T12:00:00Z', branchName: 'Centro', waiterName: 'Ana', orderId: id, nps,
    waiterRating: 5, foodRating: 4, waitRating: 3, ambienceRating: 4, comment: null, contactPhone: null, ...extra,
});

const base = (): SurveyReportViewProps => ({
    summary: {
        responses: 20, promoters: 14, passives: 3, detractors: 3, nps: 55,
        avgWaiter: 4.6, avgFood: 4.1, avgWait: 3.4, avgAmbience: 4.3,
        trend: [{ weekStart: '2026-11-02', responses: 8, nps: 40 }, { weekStart: '2026-11-09', responses: 12, nps: 66 }],
        byWaiter: [
            { userId: 1, name: 'Ana', responses: 5, nps: 60, avgWaiter: 4.8 },
            { userId: 2, name: 'Luis', responses: 15, nps: 50, avgWaiter: 4.4 },
        ],
        byBranch: [{ branchId: 1, name: 'Centro', responses: 12, nps: 60 }, { branchId: 2, name: 'Norte', responses: 8, nps: 45 }],
    },
    ranking: {
        month: '2026-11', minResponses: 10,
        items: [{ rank: 1, userId: 2, name: 'Luis', branchName: 'Centro', responses: 15, attentionAvg: 4.4, score: 4.3, nps: 50 }],
        ineligible: [{ userId: 1, name: 'Ana', responses: 5 }],
    },
    alerts: [resp(1, 2, { contactPhone: '555-1234', comment: 'Tardaron mucho' })],
    responses: { items: [resp(1, 2, { contactPhone: '555-1234', comment: 'Tardaron mucho' })], total: 1, page: 1, pageSize: 20 },
    detractorsOnly: false,
    onToggleDetractors: () => undefined,
    onPageChange: () => undefined,
    showBranches: true,
});

const html = (p: SurveyReportViewProps) => renderToStaticMarkup(createElement(SurveyReportView, p));

describe('SurveyReportView', () => {
    it('shows NPS with its context and four area averages for the period', () => {
        const out = html(base());
        expect(out).toContain('ui-statcard--success');
        for (const label of ['NPS', 'Atención', 'Comida', 'Tiempo de espera', 'Ambiente']) expect(out).toContain(label);
        expect(out).toContain('>55<');
        expect(out).toContain('20 respuestas');
        expect(out).toContain('4.6');
    });

    it('highlights the best waiter of the month and lists ineligible ones with N/10', () => {
        const out = html(base());
        expect(out).toContain('Mejor mesero de noviembre 2026');
        expect(out).toMatch(/Mejor mesero de noviembre 2026[\s\S]*Luis/);
        expect(out).toContain('Sin opiniones suficientes (5/10)');
    });

    it('renders the weekly NPS trend', () => {
        const out = html(base());
        expect(out).toContain('Tendencia semanal de NPS');
        expect(out).toContain('aria-label="Tendencia semanal de NPS"');
    });

    it('shows month in the heading, no duplicate by-waiter table, and NPS in the ranking', () => {
        const out = html(base());
        expect(out).toContain('Mejor mesero de noviembre 2026');
        expect(out).not.toContain('Resultados por mesero');
        expect(out.slice(out.indexOf('aria-label="Ranking de meseros"'))).toContain('>NPS<');
    });

    it('shows an inline error with Reintentar when the responses table failed', () => {
        const out = html({ ...base(), responsesError: 'Falló', onRetryResponses: () => undefined });
        expect(out).toContain('Falló');
        expect(out).toContain('Reintentar');
    });

    it('shows detractor alerts with the contact phone and the Solo detractores toggle', () => {
        const out = html(base());
        expect(out).toContain('Alertas de detractores');
        expect(out).toContain('555-1234');
        expect(out).toContain('Tardaron mucho');
        expect(out).toContain('Solo detractores');
    });

    it('compares branches only when more than one is present', () => {
        expect(html(base())).toContain('Comparativo por sucursal');
        expect(html({ ...base(), showBranches: false })).not.toContain('Comparativo por sucursal');
    });

    it('empty period shows Sin respuestas en el período', () => {
        const p = base();
        p.summary = { ...p.summary, responses: 0, promoters: 0, passives: 0, detractors: 0, nps: null, avgWaiter: null, avgFood: null, avgWait: null, avgAmbience: null, trend: [], byWaiter: [], byBranch: [] };
        p.ranking = { month: '2026-11', minResponses: 10, items: [], ineligible: [] };
        p.alerts = [];
        p.responses = { items: [], total: 0, page: 1, pageSize: 20 };
        expect(html(p)).toContain('Sin respuestas en el período');
    });

    it('separa las calificaciones en columnas legibles y muestra la distribución', () => {
        const out = html(base());
        for (const h of ['Atención', 'Comida', 'Espera', 'Ambiente']) expect(out).toContain(`>${h}<`);
        expect(out).not.toContain('Aten./Comida');
        expect(out).toContain('Distribución de puntajes');
        expect(out).toContain('70%');
    });

    it('muestra la variación contra el periodo anterior y el estado vacío explica cómo empezar', () => {
        const prev = { ...base().summary, nps: 40, promoters: 8, responses: 20 };
        expect(html({ ...base(), previous: prev })).toContain('+15 pts vs periodo anterior');
        const p = base();
        p.summary = { ...p.summary, responses: 0, nps: null };
        expect(html(p)).toContain('Para empezar a recolectar encuestas');
    });

    it('calcula delta y el periodo anterior de igual duración', () => {
        expect(delta(55, 40)).toBe(15);
        expect(delta(null, 40)).toBeNull();
        const dec = new Date(2026, 11, 15);
        // meses calendario completos: mes anterior completo (no 30 días atrás)
        expect(previousRange({ dateFrom: '2026-11-01', dateTo: '2026-11-30' }, dec)).toEqual({ dateFrom: '2026-10-01', dateTo: '2026-10-31' });
        expect(previousRange({ dateFrom: '2026-10-01', dateTo: '2026-12-31' }, new Date(2027, 0, 5))).toEqual({ dateFrom: '2026-07-01', dateTo: '2026-09-30' });
        // rango libre: misma duración
        expect(previousRange({ dateFrom: '2026-11-10', dateTo: '2026-11-19' }, dec)).toEqual({ dateFrom: '2026-10-31', dateTo: '2026-11-09' });
        // mes en curso: ambos periodos recortados a los días transcurridos (29 de 30)
        expect(previousRange({ dateFrom: '2026-11-01', dateTo: '2026-11-30' }, new Date(2026, 10, 29))).toEqual({ dateFrom: '2026-10-01', dateTo: '2026-10-29' });
        expect(rangeLabel({ dateFrom: '2026-10-01', dateTo: '2026-10-31' })).toBe('1–31 oct');
        expect(rangeLabel({ dateFrom: '2026-09-28', dateTo: '2026-10-04' })).toBe('28 sep–4 oct');
    });
});
