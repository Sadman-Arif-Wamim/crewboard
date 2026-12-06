import './Logo.css';

export function Logo() {
  return (
    <span className="logo">
      <svg className="logo-mark" width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="1" y="1" width="22" height="22" rx="6" />
        <path d="M7 8h10M7 12h7M7 16h4" strokeWidth="2" strokeLinecap="round" />
      </svg>
      <span className="logo-name">crewboard</span>
    </span>
  );
}
