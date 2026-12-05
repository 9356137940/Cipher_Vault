/**
 * Loading placeholders. Every list and panel in the app now shows a skeleton
 * instead of a blank panel, so a slow API never reads as an empty account.
 */
export function Skeleton({ width = '100%', height = 12, style }) {
  return <span className="skeleton" style={{ display: 'block', width, height, ...style }} />;
}

export function SkeletonText({ lines = 3, widths }) {
  const sizes = widths || ['92%', '78%', '60%'];
  return (
    <div className="skeleton-stack" aria-hidden="true">
      {Array.from({ length: lines }).map((_, i) => (
        <Skeleton key={i} width={sizes[i % sizes.length]} />
      ))}
    </div>
  );
}

export function SkeletonRows({ rows = 5, columns = 4 }) {
  return (
    <div aria-hidden="true">
      {Array.from({ length: rows }).map((_, r) => (
        <div className="skeleton-row" key={r}>
          {Array.from({ length: columns }).map((__, c) => (
            <Skeleton key={c} width={c === 0 ? '34%' : `${Math.max(12, 26 - c * 4)}%`} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function StatSkeleton({ count = 4 }) {
  return (
    <div className="stat-row" aria-hidden="true">
      {Array.from({ length: count }).map((_, i) => (
        <div className="stat" key={i}>
          <Skeleton width="46%" height={10} />
          <div style={{ height: 8 }} />
          <Skeleton width="62%" height={26} />
          <div style={{ height: 8 }} />
          <Skeleton width="38%" height={9} />
        </div>
      ))}
    </div>
  );
}

export function LoadingLine({ label = 'Loading…' }) {
  return (
    <div className="loading-line" role="status">
      <span className="spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

export default Skeleton;