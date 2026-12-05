const STATUS_LABELS = {
  ACTIVE: 'Active',
  EXPIRED: 'Expired',
  REDEEMED: 'Redeemed',
  REVOKED: 'Revoked',
  INVALID: 'Invalid',
};

const AI_LABELS = {
  ready: 'AI ready',
  indexing: 'Indexing',
  failed: 'AI failed',
  NOT_INDEXED: 'Not indexed',
};

/** Document / package status. The tone maps to the semantic palette, not to decoration. */
export function StatusBadge({ status }) {
  const key = String(status || 'UNKNOWN').toUpperCase();
  const tone = {
    ACTIVE: 'ok',
    EXPIRED: 'warn',
    REDEEMED: 'info',
    REVOKED: 'danger',
    INVALID: 'danger',
  }[key] || 'muted';
  return (
    <span className={`badge badge-${tone}`}>
      <span className="badge-dot" aria-hidden="true" />
      {STATUS_LABELS[key] || status}
    </span>
  );
}

/** Local AI indexing state for a document. */
export function AiBadge({ status }) {
  const key = status || 'NOT_INDEXED';
  const tone =
    key === 'ready' ? 'ok' : key === 'indexing' ? 'warn' : key === 'failed' ? 'danger' : 'muted';
  return <span className={`badge badge-${tone}`}>{AI_LABELS[key] || key}</span>;
}

/**
 * Watermark state for a delivered copy. `unsupported:*` is shown honestly rather
 * than implying the document was watermarked.
 */
export function WatermarkBadge({ watermark, filename }) {
  if (!watermark) return null;
  const applied = watermark.state === 'applied';
  const format = applied
    ? 'Dynamic watermark applied'
    : watermark.state.replace('unsupported:', 'Watermark unavailable: ');
  return (
    <span className={`badge badge-${applied ? 'info' : 'warn'}`} title={filename || ''}>
      {format}
    </span>
  );
}

export default StatusBadge;