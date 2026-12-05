import Icon from './Icon';

/**
 * Metric card. `tone` only tints the icon chip, so a row of cards stays
 * restrained instead of turning into a colour wheel.
 */
export default function StatCard({ label, value, foot, icon = 'activity', tone = '' }) {
  return (
    <div className="stat">
      <div className="stat-top">
        <span className="label">{label}</span>
        <span className={`stat-icon${tone ? ` ${tone}` : ''}`}>
          <Icon name={icon} />
        </span>
      </div>
      <div className="value">{value}</div>
      {foot ? <div className="stat-foot">{foot}</div> : null}
    </div>
  );
}