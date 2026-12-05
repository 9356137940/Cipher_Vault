import Icon from './Icon';

/**
 * Cipher Vault mark: a shield outline holding a keyhole, drawn with the same
 * stroke language as the icon set so the brand sits inside the UI, not on top of it.
 */
export default function Logo({ size = 34, withWordmark = false }) {
  const mark = (
    <span className="brand-mark" aria-hidden="true" style={{ width: size, height: size }}>
      <svg width={Math.round(size * 0.52)} height={Math.round(size * 0.52)} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3l7 2.9v5.4c0 4.3-2.9 8.1-7 9.4-4.1-1.3-7-5.1-7-9.4V5.9z" />
        <circle cx="12" cy="11.4" r="1.9" />
        <path d="M12 13.3v3.2" />
      </svg>
    </span>
  );

  if (!withWordmark) return mark;

  return (
    <div className="brand">
      {mark}
      <div>
        <div className="brand-name">
          Cipher <span>Vault</span>
        </div>
        <div className="brand-sub" style={{ paddingLeft: 0 }}>
          Secure document exchange
        </div>
      </div>
    </div>
  );
}

export function BrandLockup() {
  return (
    <div className="brand">
      <Logo />
      <div>
        <div className="brand-name">
          Cipher <span>Vault</span>
        </div>
        <div className="brand-sub" style={{ paddingLeft: 0 }}>Secure document exchange</div>
      </div>
    </div>
  );
}

export function SecurityPoint({ icon, title, text }) {
  return (
    <li className="auth-point">
      <span className="auth-point-icon">
        <Icon name={icon} />
      </span>
      <span>
        <span className="auth-point-title">{title}</span>
        <span className="auth-point-text" style={{ display: 'block' }}>{text}</span>
      </span>
    </li>
  );
}