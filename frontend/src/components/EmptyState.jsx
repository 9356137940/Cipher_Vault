import Icon from './Icon';

/**
 * Empty states carry an icon, a plain sentence and an optional action, so an
 * account with no data reads as "nothing here yet" rather than a broken page.
 */
export default function EmptyState({ icon = 'inbox', title, children, action }) {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Icon name={icon} />
      </span>
      {title ? <span className="empty-title">{title}</span> : null}
      {children ? <p>{children}</p> : null}
      {action ? <div className="row-actions" style={{ marginTop: '0.75rem' }}>{action}</div> : null}
    </div>
  );
}