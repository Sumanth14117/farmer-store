// Small monochrome stroke icons shared by the public navbar and workspace shells.
const PATHS = {
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></>,
  heart: <path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z" />,
  cart: <><path d="M3 4h2.2l2.3 10.6h9.8L19 7H6" /><circle cx="9" cy="19" r="1.4" /><circle cx="16.5" cy="19" r="1.4" /></>,
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  check: <path d="m5 12.5 4.5 4.5L19 7" />,
  home: <><path d="M3.5 10.5 12 3.5l8.5 7" /><path d="M5.5 9.5V20h13V9.5" /><path d="M9.5 20v-5.5h5V20" /></>,
  dashboard: <><rect x="3.5" y="3.5" width="7" height="7" rx="1.4" /><rect x="13.5" y="3.5" width="7" height="4.5" rx="1.4" /><rect x="13.5" y="10.5" width="7" height="10" rx="1.4" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.4" /></>,
  products: <><path d="M4.5 8.5h15L18 20H6L4.5 8.5Z" /><path d="M8.5 8.5a3.5 3.5 0 0 1 7 0" /></>,
  orders: <><path d="M6.5 3.5h11v17h-11z" /><path d="M9.5 8.5h5M9.5 12.5h5M9.5 16.5h3" /></>,
  analytics: <><path d="M4 20V4" /><path d="M4 20h16" /><path d="M8 16v-5M12.5 16V7M17 16v-8" /></>,
  delivery: <><path d="M3 7h11v9H3z" /><path d="M14 10h4l3 3v3h-7z" /><circle cx="6.5" cy="18" r="1.6" /><circle cx="17.5" cy="18" r="1.6" /></>,
  store: <><path d="M4 4h16l1 5a3 3 0 0 1-5 1 3 3 0 0 1-6 0 3 3 0 0 1-5-1l-1-5Z" /><path d="M5 11.5V20h14v-8.5" /><path d="M9.5 20v-4.5h5V20" /></>,
  profile: <><circle cx="12" cy="8" r="3.5" /><path d="M5 20a7 7 0 0 1 14 0" /></>,
  users: <><circle cx="9" cy="8" r="3" /><path d="M3 20a6 6 0 0 1 12 0" /><path d="M16 5.5a3 3 0 0 1 0 5.8" /><path d="M17 14.7a5 5 0 0 1 4 5.3" /></>,
  applications: <><path d="M7 3.5h7l4 4v13H7z" /><path d="M14 3.5v4h4" /><path d="M10 12.5h5M10 16h5" /></>,
  coupons: <><path d="M3.5 12.5v-8h8l8.5 8.5-7.5 7.5-9-8Z" /><circle cx="8" cy="8.5" r="1.2" /></>,
  oversight: <><path d="M12 3.5 5 6.5v5.8c0 4 3 7 7 8.7 4-1.7 7-4.7 7-8.7V6.5l-7-3Z" /><path d="m9 12 2.2 2.2L15 10.2" /></>,
  logout: <><path d="M10 4.5H5.5v15H10" /><path d="m14.5 8 4 4-4 4" /><path d="M18.5 12H9.5" /></>,
  collapse: <path d="m14.5 6-6 6 6 6" />,
  expand: <path d="m9.5 6 6 6-6 6" />,
};

export default function UiIcon({ name, className = "" }) {
  return (
    <svg
      className={`ui-icon ${className}`.trim()}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false">
      {PATHS[name] || PATHS.home}
    </svg>
  );
}
