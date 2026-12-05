export default function PageHeader({ title, eyebrow, subtitle, actions, meta }) {
  return (
    <header className="page-header">
      <div>
        {eyebrow ? <div className="eyebrow" style={{ marginBottom: '0.35rem' }}>{eyebrow}</div> : null}
        <h1>{title}</h1>
        {subtitle ? <p>{subtitle}</p> : null}
        {meta ? <div className="page-header-meta">{meta}</div> : null}
      </div>
      {actions ? <div className="page-header-actions">{actions}</div> : null}
    </header>
  );
}