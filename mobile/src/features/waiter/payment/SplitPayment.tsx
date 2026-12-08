import { useEffect, useMemo, useRef, useState } from 'react';
import { getApiErrorMessage } from '@web/utils/apiError';
import { hasUniqueNormalizedPayerNames, moneyToCents, normalizePayerName, summarizePaymentAllocation } from '@web/utils/payment';
import { IconPlus, IconX } from '../../../ui/Icon';
import { money, type ServerLine } from '../order/orderModel';
import { foreignTable } from '../order/seats';
import { buildSeatSplitPlan } from '@web/utils/seatAccounts';
import { parseTyped } from './controls';
import { cashChange, isCashType, type Leg, type ModeCtx } from './paymentFlow';
import { firstUsable } from './SinglePayment';

type Strategy = 'evenly' | 'items' | 'amount';

interface Person {
    id: string;
    name: string;
    methodId: number | null;
    reference: string;
    received: string; // '' = exact
    amountText: string; // by-amount
}

const MAX_PEOPLE = 12;
const STRATEGIES: { id: Strategy; label: string }[] = [
    { id: 'evenly', label: 'Iguales' },
    { id: 'items', label: 'Por productos' },
    { id: 'amount', label: 'Por monto' },
];

type SeatPlan = NonNullable<ReturnType<typeof buildSeatSplitPlan>>;

/** How a table the floor plan does not bring is named: never by its database id. */
const UNKNOWN_TABLE = 'Otra mesa';

const emptyOwners = (line: ServerLine): (string | null)[] => Array<string | null>(line.quantity).fill(null);

/** «2 comensales», or «1 de 3 comensales pendientes» once some diners of the plan have paid. */
const planNote = (pending: number, total: number) =>
    pending >= total ? `División guardada en caja: ${total} ${total === 1 ? 'comensal' : 'comensales'}` : `División guardada en caja: ${pending} de ${total} comensales pendientes`;

export function SplitPayment({ ctx }: { ctx: ModeCtx }) {
    const { methods, shiftOk, payable, busy, paid, lines, orderId, api, onError } = ctx;
    const defaultMethod = firstUsable(methods, shiftOk);
    const makePerson = (n: number): Person => ({ id: `p${n}`, name: `Persona ${n}`, methodId: defaultMethod, reference: '', received: '', amountText: '' });
    const saved = (ctx.restored ?? null) as { persons: Person[]; counter: number; strategy: Strategy; owners: Record<number, (string | null)[]>; shares: Record<string, number>; shareSig: string; fromPlan?: boolean } | null;
    // A plan saved on the web (caja) fixes who pays and how much: its diners come preloaded and only the method is chosen here.
    const webPlan = saved ? null : (ctx.webPlan ?? null);
    const planPersons = (): Person[] => webPlan!.diners.map((d, i) => ({ id: `w${i + 1}`, name: d.payerName, methodId: defaultMethod, reference: '', received: '', amountText: String(d.amount) }));
    const [fromPlan] = useState(() => saved?.fromPlan ?? !!webPlan);
    const [persons, setPersons] = useState<Person[]>(() => saved?.persons ?? (webPlan ? planPersons() : [makePerson(1), makePerson(2)]));
    const [counter, setCounter] = useState(saved?.counter ?? 3);
    const [strategy, setStrategy] = useState<Strategy>(saved?.strategy ?? (webPlan ? 'amount' : 'items'));
    const [owners, setOwners] = useState<Record<number, (string | null)[]>>(saved?.owners ?? {});
    const [selectedLine, setSelectedLine] = useState<number | null>(null);
    const [shares, setShares] = useState<Record<string, number>>(() => saved?.shares ?? (webPlan ? Object.fromEntries(webPlan.diners.map((d, i) => [`w${i + 1}`, d.amount])) : {}));
    const [shareSig, setShareSig] = useState(saved?.shareSig ?? (webPlan ? 'web-plan' : ''));
    const seq = useRef(0);
    // once a leg was attempted the plan is fixed: the calculators would now split what is left, not the original bill.
    // A web plan is fixed from the start.
    const locked = ctx.locked || fromPlan;

    const ownersOf = (line: ServerLine) => owners[line.id] ?? emptyOwners(line);
    const namesUnique = hasUniqueNormalizedPayerNames(persons.map((p) => p.name));
    const allAssigned = lines.length > 0 && lines.every((l) => ownersOf(l).every((o) => o !== null)) && persons.every((p) => lines.some((l) => ownersOf(l).includes(p.id)));

    const assignments = useMemo(
        () =>
            persons.map((p) => ({
                personName: normalizePayerName(p.name),
                items: lines.map((l) => ({ orderItemId: l.id, quantity: (owners[l.id] ?? emptyOwners(l)).filter((o) => o === p.id).length })).filter((i) => i.quantity > 0),
            })),
        [persons, lines, owners],
    );
    const itemsSig = JSON.stringify(assignments);
    const evenSig = `${persons.length}|${payable}`;
    const amountSig = fromPlan ? 'web-plan' : JSON.stringify(persons.map((p) => [normalizePayerName(p.name), p.amountText]));

    // Amounts per person come from the server's calculators (previews: nothing is stored). A new request makes older ones stale.
    useEffect(() => {
        if (locked) return undefined;
        const mine = ++seq.current;
        const fail = (cause: unknown) => {
            if (mine !== seq.current) return;
            setShares({});
            setShareSig('');
            onError(getApiErrorMessage(cause));
        };
        const ok = (next: Record<string, number>, sig: string) => {
            if (mine !== seq.current) return;
            setShares(next);
            setShareSig(sig);
            onError(null);
        };
        if (strategy === 'evenly' && persons.length >= 2) {
            api.splitEvenly(orderId, persons.length).then((res) => {
                const list = ((res as { splits?: { amount: unknown }[] }).splits ?? []).map((s) => Number(s.amount));
                ok(Object.fromEntries(persons.map((p, i) => [p.id, list[i] ?? 0])), evenSig);
            }, fail);
        } else if (strategy === 'items' && allAssigned && namesUnique) {
            api.splitByItems(orderId, assignments).then((res) => {
                const byName = new Map(((res as { splits?: { personName: string; total: unknown }[] }).splits ?? []).map((s) => [s.personName, Number(s.total)]));
                ok(Object.fromEntries(persons.map((p) => [p.id, byName.get(normalizePayerName(p.name)) ?? 0])), itemsSig);
            }, fail);
        } else if (strategy === 'amount' && namesUnique) {
            const typed = persons.map((p) => parseTyped(p.amountText));
            if (typed.every((a): a is number => a !== null && a > 0) && summarizePaymentAllocation(payable, typed).exact) {
                api.splitByAmount(orderId, persons.map((p, i) => ({ personName: normalizePayerName(p.name), amount: typed[i] as number }))).then((res) => {
                    const r = res as { valid?: boolean; error?: string };
                    if (r.valid === false) return fail(new Error(r.error || 'La división por monto no es válida.'));
                    ok(Object.fromEntries(persons.map((p, i) => [p.id, typed[i] as number])), amountSig);
                }, fail);
            } else {
                setShares({});
                setShareSig('');
            }
        } else {
            setShares({});
            setShareSig('');
        }
        return () => {
            seq.current++;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- the signatures stand for the objects they summarise
    }, [strategy, locked, itemsSig, evenSig, amountSig, allAssigned, namesUnique, orderId, api]);

    const currentSig = strategy === 'items' ? itemsSig : strategy === 'evenly' ? evenSig : amountSig;
    const sharesFresh = shareSig === currentSig && persons.every((p) => (shares[p.id] ?? 0) > 0);
    const reconciles = sharesFresh && summarizePaymentAllocation(payable, persons.map((p) => shares[p.id] ?? 0)).exact;
    const paidTotal = persons.filter((p) => paid.includes(p.id)).reduce((n, p) => n + (shares[p.id] ?? 0), 0);

    const patch = (id: string, change: Partial<Person>) => setPersons((cur) => cur.map((p) => (p.id === id ? { ...p, ...change } : p)));
    const addPerson = () => {
        if (persons.length >= MAX_PEOPLE || locked) return;
        setPersons((cur) => [...cur, makePerson(counter)]);
        setCounter((n) => n + 1);
    };
    const removePerson = (id: string) => {
        if (persons.length <= 2 || locked) return;
        setPersons((cur) => cur.filter((p) => p.id !== id));
        setOwners((cur) => Object.fromEntries(Object.entries(cur).map(([k, v]) => [k, v.map((o) => (o === id ? null : o))])));
    };
    const changeStrategy = (next: Strategy) => {
        if (locked) return;
        seatSeq.current++;
        setSeatAsk(null);
        setStrategy(next);
        setOwners({});
        setSelectedLine(null);
        setShares({});
        setShareSig('');
        onError(null);
    };

    const assignTo = (personId: string) => {
        const line = lines.find((l) => l.id === selectedLine);
        if (!line || locked) return;
        const units = ownersOf(line);
        const at = units.indexOf(null);
        if (at < 0) return;
        setOwners((cur) => ({ ...cur, [line.id]: units.map((o, i) => (i === at ? personId : o)) }));
        if (units.filter((o) => o === null).length === 1) setSelectedLine(null);
    };
    const unassign = (line: ServerLine, personId: string) => {
        if (locked) return;
        const units = ownersOf(line);
        const at = units.lastIndexOf(personId);
        if (at < 0) return;
        setOwners((cur) => ({ ...cur, [line.id]: units.map((o, i) => (i === at ? null : o)) }));
    };

    const chargePerson = (p: Person) => {
        const method = methods.find((m) => m.id === p.methodId);
        const amount = shares[p.id] ?? 0;
        if (!method || busy || !reconciles || amount <= 0) return;
        const cash = isCashType(method.type);
        const received = p.received === '' ? amount : (parseTyped(p.received) ?? 0);
        // a web plan's diner is charged under the plan's exact name (the server matches it to the plan)
        const leg: Leg = { id: p.id, paymentMethodId: method.id, amount, payerName: fromPlan ? p.name : normalizePayerName(p.name), ...(!cash && p.reference.trim() ? { reference: p.reference.trim() } : {}) };
        void ctx.charge([leg], {
            allIds: persons.map((x) => x.id),
            changeOf: { [p.id]: cash ? cashChange(received, amount) : 0 },
            methodOf: Object.fromEntries(persons.map((x) => [x.id, methods.find((m) => m.id === x.methodId)?.name ?? ''])),
            expected: payable,
            plan: { persons, counter, strategy, owners, shares, shareSig, fromPlan },
        });
    };

    // Cuentas por silla: one diner per seat with products, each unit on its seat; the table's lines stay for the cashier.
    // As on the web caja and the printed ticket, a seat is (origin table, seat): one that came from another table always
    // carries that table in its name, so the floor plan is needed whenever a seated line is foreign.
    const seatTable = ctx.tableId ?? 0; // without a table the split by seat is not offered (canSeatSplit)
    const seatsForeign = ctx.tableId != null && lines.some((l) => l.seat != null && foreignTable(l, ctx.tableId) != null);
    const seatPreview = useMemo(() => buildSeatSplitPlan(lines, seatTable, new Map()), [lines, seatTable]);
    // As on the web caja: only with the branch's setting on, a real table and no plan saved in caja (its diners are charged
    // under their exact names; replacing them would break the match).
    const canSeatSplit = !locked && !fromPlan && !ctx.webPlan && ctx.seatAccounts === true && ctx.tableId != null && strategy === 'items' && !!seatPreview && seatPreview.payers.length <= MAX_PEOPLE;
    // The floor plan may take a moment and the confirmation waits for a tap: a later change (strategy, a charge, another
    // order read) makes the answer stale.
    const seatSeq = useRef(0);
    // `busy`: a charge on its way already carries these persons, even before the plan is marked as attempted.
    const live = useRef({ ok: canSeatSplit && !busy, lines, persons, owners });
    live.current = { ok: canSeatSplit && !busy, lines, persons, owners };
    const [seatLoading, setSeatLoading] = useState(false);
    /** The seat plan waiting for the cashier's «Reemplazar» (there is manual work it would wipe). */
    const [seatAsk, setSeatAsk] = useState<{ plan: SeatPlan; lines: ServerLine[]; seq: number } | null>(null);
    const seatStale = (mine: number, forLines: ServerLine[]) => mine !== seatSeq.current || !live.current.ok || live.current.lines !== forLines;
    useEffect(() => {
        // locked, another strategy or a fresh read of the order: whatever was loading or asked no longer applies
        seatSeq.current++;
        setSeatAsk(null);
    }, [canSeatSplit, lines]);

    const applySeatPlan = (plan: SeatPlan) => {
        const next = plan.payers.map((payer, i): Person => ({ id: `s${i + 1}`, name: payer.payerName, methodId: defaultMethod, reference: '', received: '', amountText: '' }));
        setPersons(next);
        setCounter(next.length + 1);
        setOwners(Object.fromEntries(Object.entries(plan.owners).map(([lineId, units]) => [lineId, units.map((o) => (o == null ? null : next[o].id))])));
        setSelectedLine(null);
        setShares({});
        setShareSig('');
        onError(null);
    };
    const splitBySeat = async () => {
        if (!canSeatSplit || busy || seatLoading || seatAsk) return;
        const mine = ++seatSeq.current;
        const numbers = new Map<number, string>();
        if (seatsForeign) {
            if (ctx.tableNumbers) {
                setSeatLoading(true);
                try {
                    for (const [id, number] of await ctx.tableNumbers()) numbers.set(id, number);
                } catch {
                    /* without the floor plan the other tables are "Otra mesa" */
                } finally {
                    setSeatLoading(false);
                }
                if (seatStale(mine, lines)) return;
            }
            // Another table the floor plan does not bring: the shared util would name it by its database id. Several
            // unknown tables get a counter ("Otra mesa 1", "Otra mesa 2") so the util never falls back to "(#id)".
            const unknown = new Set<number>();
            for (const l of lines) {
                const origin = l.seat != null ? foreignTable(l, ctx.tableId) : null;
                if (origin != null && !numbers.get(origin)) unknown.add(origin);
            }
            [...unknown].sort((a, b) => a - b).forEach((id, i) => numbers.set(id, unknown.size > 1 ? `${UNKNOWN_TABLE} ${i + 1}` : UNKNOWN_TABLE));
        }
        const plan = buildSeatSplitPlan(lines, seatTable, numbers);
        if (!plan || plan.payers.length > MAX_PEOPLE) return;
        // What is on screen now (the cashier may have kept working while the floor plan loaded).
        const { persons: people, owners: assigned } = live.current;
        const unitsOf = (l: ServerLine) => assigned[l.id] ?? emptyOwners(l);
        const already = people.length === plan.payers.length && people.every((p, i) => p.name === plan.payers[i].payerName) && lines.every((l) => unitsOf(l).length === l.quantity && unitsOf(l).every((o, i) => o === (plan.owners[l.id]?.[i] == null ? null : people[plan.owners[l.id][i] as number].id)));
        if (already) return; // nothing to do: applying again would only reset each person's method and reference
        const untouched = people.length === 2 && people.every((p, i) => p.name === `Persona ${i + 1}`) && lines.every((l) => unitsOf(l).every((o) => o === null));
        if (untouched) applySeatPlan(plan);
        else setSeatAsk({ plan, lines, seq: mine });
    };
    const confirmSeatSplit = () => {
        const ask = seatAsk;
        if (!ask) return;
        setSeatAsk(null);
        if (!seatStale(ask.seq, ask.lines)) applySeatPlan(ask.plan);
    };

    // The question replaces the button that was tapped (it unmounts): focus goes to the safe answer instead of the body.
    // From an effect: the question may open after the floor plan arrived, long after the tap.
    const seatCancel = useRef<HTMLButtonElement>(null);
    const seatAsking = canSeatSplit && !!seatAsk;
    useEffect(() => {
        if (seatAsking) seatCancel.current?.focus();
    }, [seatAsking]);

    const unassignedLines = lines.filter((l) => ownersOf(l).some((o) => o === null));

    return (
        <>
            <section className="pay-col pay-center" aria-label="Dividir cuenta">
                {fromPlan && (
                    <p className="muted pay-web-plan" role="status">
                        {planNote(persons.length, ctx.webPlan?.count ?? persons.length)}
                    </p>
                )}
                <div className="seg pay-seg" role="group" aria-label="Forma de dividir">
                    {STRATEGIES.map((s) => (
                        <button key={s.id} type="button" className="seg-item" aria-pressed={strategy === s.id} disabled={locked} onClick={() => changeStrategy(s.id)}>
                            {s.label}
                        </button>
                    ))}
                </div>
                {canSeatSplit && !seatAsk && (
                    <button type="button" className="btn btn-outline pay-seat-split" disabled={seatLoading || busy} onClick={() => void splitBySeat()}>
                        Cada silla paga lo suyo
                    </button>
                )}
                {seatAsking && (
                    <div className="pay-seat-confirm" role="group" aria-label="Cada silla paga lo suyo" aria-describedby="pay-seat-ask">
                        <p id="pay-seat-ask" className="muted" role="status">
                            ¿Reemplazar la división actual por sillas?
                        </p>
                        <div className="pay-modal-actions">
                            <button type="button" className="btn" ref={seatCancel} onClick={() => setSeatAsk(null)}>
                                Cancelar
                            </button>
                            <button type="button" className="btn btn-primary" disabled={busy} onClick={confirmSeatSplit}>
                                Reemplazar
                            </button>
                        </div>
                    </div>
                )}
                {strategy === 'items' && (
                    <div className="pay-unassigned">
                        <h3 className="pay-h">Sin asignar</h3>
                        {unassignedLines.length === 0 && <p className="muted">Todo asignado.</p>}
                        <ul>
                            {unassignedLines.map((l) => {
                                const left = ownersOf(l).filter((o) => o === null).length;
                                const label = l.quantity > 1 ? `${l.name} · ${left} de ${l.quantity}` : l.name;
                                return (
                                    <li key={l.id}>
                                        <button type="button" className="btn-ghost pay-line" aria-label={label} aria-pressed={selectedLine === l.id} disabled={locked} onClick={() => setSelectedLine(l.id)}>
                                            <span>{label}</span>
                                            <span>{money((l.subtotal / l.quantity) * left)}</span>
                                        </button>
                                    </li>
                                );
                            })}
                        </ul>
                        <p className="muted">{selectedLine == null ? 'Toca un producto y luego a la persona.' : 'Ahora toca a la persona.'}</p>
                    </div>
                )}
                {strategy === 'evenly' && <p className="muted">{`La cuenta se divide en ${persons.length} partes iguales. Usa + Persona para cambiar el número.`}</p>}
                {strategy === 'amount' && !fromPlan && <p className="muted">Escribe lo que paga cada persona; la suma debe ser exactamente el total.</p>}
            </section>

            <section className="pay-col pay-people" aria-label="Personas">
                {persons.map((p, index) => {
                    const done = paid.includes(p.id);
                    const method = methods.find((m) => m.id === p.methodId);
                    const cash = isCashType(method?.type);
                    const share = shares[p.id] ?? 0;
                    const received = p.received === '' ? share : (parseTyped(p.received) ?? 0);
                    const cashBlocked = cash && !shiftOk;
                    const cashShort = cash && moneyToCents(received) < moneyToCents(share);
                    const mine = lines.flatMap((l) => {
                        const n = ownersOf(l).filter((o) => o === p.id).length;
                        return n > 0 ? [{ line: l, n }] : [];
                    });
                    const canCharge = !done && !busy && reconciles && !!method && !cashBlocked && !cashShort && namesUnique;
                    return (
                        <article key={p.id} className="pay-person" aria-label={`Persona ${index + 1}`} data-paid={done}>
                            <div className="pay-person-head">
                                <input aria-label={`Nombre de la persona ${index + 1}`} value={p.name} maxLength={60} disabled={locked} onChange={(e) => patch(p.id, { name: e.target.value })} />
                                {!locked && persons.length > 2 && (
                                    <button type="button" className="pay-x" aria-label={`Quitar a ${p.name}`} onClick={() => removePerson(p.id)}>
                                        <IconX size={18} stroke={1.5} aria-hidden />
                                    </button>
                                )}
                            </div>
                            {strategy === 'items' && (
                                <>
                                    <button type="button" className="btn btn-outline" aria-label={`Asignar a ${p.name}`} disabled={locked || selectedLine == null} onClick={() => assignTo(p.id)}>
                                        Asignar aquí
                                    </button>
                                    <ul className="pay-mine">
                                        {mine.map(({ line, n }) => (
                                            <li key={line.id}>
                                                <span>{n > 1 ? `${line.name} ×${n}` : line.name}</span>
                                                {!locked && (
                                                    <button type="button" className="pay-x" aria-label={`Quitar ${line.name} de ${p.name}`} onClick={() => unassign(line, p.id)}>
                                                        <IconX size={18} stroke={1.5} aria-hidden />
                                                    </button>
                                                )}
                                            </li>
                                        ))}
                                    </ul>
                                </>
                            )}
                            {strategy === 'amount' && !locked && (
                                <input aria-label={`Monto de ${p.name}`} inputMode="decimal" placeholder="0.00" value={p.amountText} onChange={(e) => patch(p.id, { amountText: e.target.value.replace(/[^\d.]/g, '') })} />
                            )}
                            <div className="pay-person-total">
                                <span className="muted">A cobrar</span>
                                <strong>{sharesFresh ? money(share) : '—'}</strong>
                            </div>
                            {done ? (
                                <span className="pay-paid">Pagado</span>
                            ) : (
                                <>
                                    <select aria-label={`Método de ${p.name}`} disabled={ctx.pending.includes(p.id)} value={p.methodId ?? ''} onChange={(e) => patch(p.id, { methodId: Number(e.target.value) })}>
                                        {methods.map((m) => (
                                            <option key={m.id} value={m.id}>
                                                {m.name}
                                            </option>
                                        ))}
                                    </select>
                                    {cashBlocked && (
                                        <p className="error" role="alert">
                                            {ctx.shiftIssue ? ctx.shiftIssue.text : 'Abre tu turno de caja para cobrar en efectivo.'}
                                        </p>
                                    )}
                                    {cashBlocked && ctx.shiftIssue?.onAction && (
                                        <button type="button" className="btn" disabled={busy} onClick={ctx.shiftIssue.onAction}>
                                            {ctx.shiftIssue.actionLabel}
                                        </button>
                                    )}
                                    {cashBlocked && !ctx.shiftIssue && ctx.onOpenShift && (
                                        <button type="button" className="btn" disabled={busy} onClick={ctx.onOpenShift}>
                                            Abrir turno
                                        </button>
                                    )}
                                    {cash && !cashBlocked && (
                                        <input aria-label={`Recibido de ${p.name}`} inputMode="decimal" placeholder="Recibido (exacto)" value={p.received} onChange={(e) => patch(p.id, { received: e.target.value.replace(/[^\d.]/g, '') })} />
                                    )}
                                    {cash && !cashBlocked && !cashShort && share > 0 && received > share && <span className="pay-change">{`Cambio ${money(cashChange(received, share))}`}</span>}
                                    {method && !cash && <input aria-label={`Referencia de ${p.name}`} placeholder="Referencia" maxLength={191} disabled={ctx.pending.includes(p.id)} value={p.reference} onChange={(e) => patch(p.id, { reference: e.target.value })} />}
                                    <button type="button" className="btn btn-primary" aria-label={`Cobrar a ${p.name}`} disabled={!canCharge} onClick={() => chargePerson(p)}>
                                        {sharesFresh ? `Cobrar ${money(share)}` : 'Cobrar'}
                                    </button>
                                </>
                            )}
                        </article>
                    );
                })}
                {!locked && persons.length < MAX_PEOPLE && (
                    <button type="button" className="pay-add" aria-label="+ Persona" onClick={addPerson}>
                        <IconPlus size={18} stroke={1.5} aria-hidden />
                        Persona
                    </button>
                )}
            </section>
            <footer className="pay-foot pay-foot-split">
                <span>{`Pagado ${money(paidTotal)}`}</span>
                <span className="muted">{`Pendiente ${money(Math.max(0, payable - paidTotal))}`}</span>
            </footer>
        </>
    );
}
