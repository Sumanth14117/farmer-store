import { NavLink } from "react-router-dom";
import { useAuth } from "./useAuth";
import "./Account.css";

function tabClass({ isActive }) {
  return isActive ? "account-tab is-active" : "account-tab";
}

export default function AccountLayout({ title, description, children }) {
  const { user } = useAuth();
  return (
    <div className="content-page account-page">
      <header className="account-header">
        <p className="eyebrow">Your account</p>
        <h1>{title}</h1>
        {description && <p className="account-description">{description}</p>}
      </header>
      <nav className="account-tabs" aria-label="Account sections">
        <NavLink to="/profile" end className={tabClass}>Profile</NavLink>
        {user?.role === "customer" && <NavLink to="/account/addresses" className={tabClass}>Addresses</NavLink>}
        <NavLink to="/account-security" className={tabClass}>Account security</NavLink>
      </nav>
      {children}
    </div>
  );
}
