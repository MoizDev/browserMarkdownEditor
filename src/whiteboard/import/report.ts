export interface ImportIssue {
    readonly id: string | null;
    readonly reason: string;
    readonly item?: string;
    readonly notice?: string;
}
export interface ImportReport {
    readonly counts: Readonly<Record<string, number>>;
    readonly repairs: readonly ImportIssue[];
    readonly unrepresentable: readonly ImportIssue[];
}
export class ReportBuilder {
    private readonly counts: Record<string, number> = Object.create(null) as Record<string, number>;
    private readonly repairs: ImportIssue[] = [];
    private readonly unrepresentable: ImportIssue[] = [];
    private readonly named = new Set<string>();
    count(kind: string): void { this.counts[kind] = (this.counts[kind] ?? 0) + 1; }
    include(report: ImportReport): void {
        for (const [kind, count] of Object.entries(report.counts)) this.counts[kind] = (this.counts[kind] ?? 0) + count;
        this.repairs.push(...report.repairs);
        this.unrepresentable.push(...report.unrepresentable);
        for (const issue of report.unrepresentable) if (issue.item && issue.id !== null) this.named.add(issue.id);
    }
    repair(id: string | null, reason: string, notice?: string, item = 'item'): void {
        this.repairs.push(notice ? { id, reason, notice, item } : { id, reason });
    }
    refuse(id: string | null, reason: string, item?: string): void {
        this.unrepresentable.push(item ? { id, reason, item } : { id, reason });
        if (item && id !== null) this.named.add(id);
    }
    refused(id: string): boolean { return this.named.has(id); }
    finish(): ImportReport {
        return { counts: { ...this.counts }, repairs: [...this.repairs], unrepresentable: [...this.unrepresentable] };
    }
}

export function groupIssueText(texts: readonly string[], cap = 4): string {
    const counts = new Map<string, number>();
    for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);
    const sorted = [...counts].sort((a, b) => b[1] - a[1]);
    const shown = sorted.slice(0, cap).map(([text, count]) => count > 1 ? `${text} (×${count})` : text);
    const rest = sorted.length - cap;
    return rest > 0 ? `${shown.join('; ')}; +${rest} more` : shown.join('; ');
}

export function importFailure(prefix: string, issues: readonly ImportIssue[]): string {
    const reasons = groupIssueText(issues.map(issue => issue.reason));
    return reasons ? `${prefix}: ${reasons}.` : `${prefix}.`;
}
