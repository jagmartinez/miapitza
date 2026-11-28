import './ui-kit.css';

interface Props {
    /** Rows shown so far. */
    shown: number;
    total: number;
    hasMore: boolean;
    loading: boolean;
    /** Text of the last failed load, if any (the rows already shown stay). */
    error?: string | null;
    onMore: () => void;
    /** Plural noun of the rows, for the end-of-list line ("turnos", "recibos"...). */
    noun?: string;
    /** Rows were added with "Cargar más": only then the end of the list is announced. */
    loadedMore?: boolean;
}

/**
 * The foot of a paged list: "Cargar más" while the server has more, a loading line while a page is on its way, a retry
 * when it failed, and "no hay más" once everything is shown (only after "Cargar más" was used: a one-page list says nothing).
 */
export function LoadMore({ shown, total, hasMore, loading, error, onMore, noun = 'registros', loadedMore = false }: Props) {
    if (shown === 0) return null;
    return (
        <div className="ui-loadmore" data-testid="load-more">
            {error && !loading && (
                <p className="error ui-loadmore-error" role="alert">
                    {error}
                </p>
            )}
            {loading ? (
                <p className="muted ui-loadmore-status" role="status">
                    Cargando más…
                </p>
            ) : hasMore ? (
                <button type="button" className="btn ui-loadmore-btn" onClick={onMore}>
                    {error ? 'Reintentar' : 'Cargar más'}
                    <span className="muted ui-loadmore-count">{`${shown} de ${total}`}</span>
                </button>
            ) : (
                !error &&
                loadedMore && <p className="muted ui-loadmore-status">{`No hay más ${noun} · ${shown} en total`}</p>
            )}
        </div>
    );
}
