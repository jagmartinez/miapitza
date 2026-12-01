import { useState } from 'react';
import { ChevronDown, FileText } from 'lucide-react';
import { Field, Input, Switch } from '@/ui';
import {
    INVOICE_NAME_MAX, INVOICE_TAX_ID_MAX, describeInvoiceDetails, invoiceDetailsError, type InvoiceDetailsDraft,
} from './invoiceDetails';

interface InvoiceDetailsPanelProps {
    idPrefix: string;
    value: InvoiceDetailsDraft;
    onChange: (patch: Partial<InvoiceDetailsDraft>) => void;
    disabled?: boolean;
    /** División sin ítems (equitativa / por monto): la factura sale siempre como consumo. */
    summaryLocked?: boolean;
    compact?: boolean;
    title?: string;
}

/** Panel plegable "Datos de factura": razón social, RUC y "Consumo de restaurante". */
export default function InvoiceDetailsPanel({
    idPrefix,
    value,
    onChange,
    disabled = false,
    summaryLocked = false,
    compact = false,
    title = 'Datos de factura',
}: InvoiceDetailsPanelProps) {
    const [open, setOpen] = useState(false);
    const bodyId = `${idPrefix}-invoice-body`;
    const effective = summaryLocked ? { ...value, summary: true } : value;
    const problem = invoiceDetailsError(value);
    return (
        <section className={`invoice-details ${compact ? 'invoice-details--compact' : ''} ${open ? 'is-open' : ''}`}>
            <button
                type="button"
                className="invoice-details__toggle"
                aria-expanded={open}
                aria-controls={bodyId}
                onClick={() => setOpen((current) => !current)}
            >
                <FileText size={16} aria-hidden="true" />
                <span className="invoice-details__title">{title}</span>
                <span className="invoice-details__summary">{describeInvoiceDetails(effective)}</span>
                <ChevronDown size={16} aria-hidden="true" className="invoice-details__chevron" />
            </button>
            {open && (
                <div className="invoice-details__body" id={bodyId}>
                    <Field label="Nombre / Razón social" htmlFor={`${idPrefix}-customer-name`}>
                        <Input
                            id={`${idPrefix}-customer-name`}
                            value={value.customerName}
                            onChange={(event) => onChange({ customerName: event.target.value })}
                            disabled={disabled}
                            maxLength={INVOICE_NAME_MAX}
                            placeholder="Consumidor final"
                            autoComplete="off"
                        />
                    </Field>
                    <Field label="RUC" htmlFor={`${idPrefix}-customer-tax-id`} error={problem ?? undefined}>
                        <Input
                            id={`${idPrefix}-customer-tax-id`}
                            value={value.customerTaxId}
                            onChange={(event) => onChange({ customerTaxId: event.target.value })}
                            disabled={disabled}
                            maxLength={INVOICE_TAX_ID_MAX}
                            placeholder="Opcional"
                            autoComplete="off"
                        />
                    </Field>
                    <div className="invoice-details__switch">
                        <Switch
                            id={`${idPrefix}-summary`}
                            checked={effective.summary}
                            onChange={(checked) => onChange({ summary: checked })}
                            disabled={disabled || summaryLocked}
                            label="Consumo de restaurante (sin detalle)"
                        />
                        <small>
                            {summaryLocked
                                ? 'Al dividir sin asignar platos, la factura siempre sale como consumo de restaurante.'
                                : 'Imprime una sola línea por el subtotal; totales, descuento e IVA no cambian.'}
                        </small>
                    </div>
                </div>
            )}
        </section>
    );
}
