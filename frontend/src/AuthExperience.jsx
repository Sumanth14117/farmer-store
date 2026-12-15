import { Link } from "react-router-dom";
import "./AuthExperience.css";

const brand = {
  login: {
    image: "/images/indian-farmer-harvest.webp",
    alt: "A farmer gathering a fresh harvest",
    eyebrow: "Grown with care",
    message: "Good food starts with good people.",
    detail: "Meet the growers behind the ingredients you bring home.",
  },
  signup: {
    image: "/images/produce-harvest-basket.webp",
    alt: "A basket of freshly harvested produce",
    eyebrow: "A fresher kind of marketplace",
    message: "Bring the best of the harvest to your table.",
    detail: "Discover seasonal produce, grown by farmers near you.",
  },
};

export default function AuthExperience({ variant = "login", children }) {
  const story = brand[variant] || brand.login;

  return (
    <main className={`auth-experience auth-experience--${variant}`}>
      <aside className="auth-visual" aria-label="Farmer Store">
        <img className="auth-visual-photo" src={story.image} alt={story.alt} fetchPriority="high" />
        <div className="auth-visual-shade" aria-hidden="true" />
        <div className="auth-visual-content">
          <Link className="auth-brand" to="/" aria-label="Farmer Store home">
            <span className="auth-brand-logo"><img src="/images/farmer-store-logo.webp" alt="" /></span>
            <span>Farmer Store</span>
          </Link>
          <div className="auth-brand-story">
            <p className="auth-eyebrow"><span aria-hidden="true" />{story.eyebrow}</p>
            <h2>{story.message}</h2>
            <p className="auth-brand-detail">{story.detail}</p>
            <p className="auth-tagline">From Our Farms, Fresh to You.</p>
          </div>
          <span className="auth-visual-caption">Freshness with a story behind it</span>
        </div>
      </aside>
      <section className="auth-form-side">
        {children}
      </section>
    </main>
  );
}

export function GoogleMark() {
  return (
    <svg className="auth-google-g" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#4285F4" d="M43.6 24.5c0-1.4-.1-2.8-.4-4.1H24v7.8h11a9.4 9.4 0 0 1-4.1 6.2v5h6.6c3.9-3.6 6.1-8.8 6.1-14.9Z" />
      <path fill="#34A853" d="M24 44c5.5 0 10.1-1.8 13.5-4.9l-6.6-5c-1.8 1.2-4.1 2-6.9 2-5.3 0-9.8-3.6-11.4-8.4H5.8v5.2A20 20 0 0 0 24 44Z" />
      <path fill="#FBBC05" d="M12.6 27.7a12 12 0 0 1 0-7.4v-5.2H5.8a20 20 0 0 0 0 17.8l6.8-5.2Z" />
      <path fill="#EA4335" d="M24 12c3 0 5.7 1 7.8 3.1l5.8-5.8A19.4 19.4 0 0 0 24 4 20 20 0 0 0 5.8 15.1l6.8 5.2C14.2 15.6 18.7 12 24 12Z" />
    </svg>
  );
}
