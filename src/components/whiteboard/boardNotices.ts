import { useCallback, useMemo, useState } from 'react';

const MAX_BOARD_NOTICES = 4;

export interface BoardNotices {
    readonly list: readonly string[];
    readonly show: (message: string) => void;
    readonly dismiss: (message: string) => void;
    readonly clear: (message: string) => void;
}

export function useBoardNotices(): BoardNotices {
    const [list, setList] = useState<readonly string[]>([]);
    const show = useCallback((message: string) => setList(shown => shown.includes(message) ? shown : [...shown, message].slice(-MAX_BOARD_NOTICES)), []);
    const remove = useCallback((message: string) => setList(shown => shown.includes(message) ? shown.filter(item => item !== message) : shown), []);
    return useMemo(() => ({ list, show, dismiss: remove, clear: remove }), [list, show, remove]);
}
