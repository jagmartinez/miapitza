import { useEffect, useRef } from 'react';

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'scroll', 'touchmove'] as const;

/**
 * Calls onLock after `ms` without input (pointerdown, keydown, scroll, touchmove). Any of them restarts the countdown.
 * Timers may be frozen while the app is in the background: on return (visibilitychange) it locks at once if the last
 * input is older than `ms`.
 */
export function useIdleLock(onLock: () => void, ms = 120_000): void {
    const lockRef = useRef(onLock);
    lockRef.current = onLock;

    useEffect(() => {
        let timer: ReturnType<typeof setTimeout>;
        let last = Date.now();
        const arm = () => {
            last = Date.now();
            clearTimeout(timer);
            timer = setTimeout(() => lockRef.current(), ms);
        };
        arm();
        // Capture phase: still counts when a child stops propagation.
        for (const name of ACTIVITY_EVENTS) document.addEventListener(name, arm, { capture: true, passive: true });
        const onVisible = () => {
            if (document.visibilityState !== 'visible') return;
            if (Date.now() - last >= ms) {
                clearTimeout(timer);
                lockRef.current();
            }
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
            document.removeEventListener('visibilitychange', onVisible);
            clearTimeout(timer);
            for (const name of ACTIVITY_EVENTS) document.removeEventListener(name, arm, true);
        };
    }, [ms]);
}
