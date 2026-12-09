import type { FileTreeNode } from '../types';

/**
 * Several tree entries named in a dialog sentence — "**a.pdf**, **b.pdf** and **c.pdf**", or after
 * `limit` names "… and 3 more". Inline on purpose: a dialog's body is a `<p>`, which cannot hold a list.
 */
export function EntryNames({ nodes, limit = 5 }: { nodes: readonly FileTreeNode[]; limit?: number }) {
  const shown = nodes.length > limit + 1 ? nodes.slice(0, limit) : nodes;
  const rest = nodes.length - shown.length;
  return (
    <>
      {shown.map((node, i) => (
        <span key={node.path}>
          {i === 0 ? '' : i === shown.length - 1 && !rest ? ' and ' : ', '}
          <strong>{node.name}</strong>
        </span>
      ))}
      {rest > 0 && ` and ${rest} more`}
    </>
  );
}
