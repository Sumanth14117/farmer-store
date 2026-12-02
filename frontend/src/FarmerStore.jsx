import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { getProducts, getProductCategories } from "./api";
import ProductCard from "./components/ProductCard";
import { MarketplaceHighlights } from "./MarketplaceExperience";
import SearchAutocomplete from "./SearchAutocomplete";

const emptyFilters = { q: "", category: "", minPrice: "", maxPrice: "", farmer: "", sort: "newest", attributes: {} };

export default function FarmerStore({ cart, setCart }) {
  const [products, setProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [page, setPage] = useState(0);
  const [filters, setFilters] = useState(emptyFilters);
  const [query, setQuery] = useState(emptyFilters);
  const selectedCategory = categories.find(category => Number(category.id) === Number(filters.category));
  const attributeSchema = selectedCategory?.effective_attribute_schema || [];

  useEffect(() => {
    let active = true;
    getProductCategories().then(data => active && setCategories(data.categories || [])).catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    getProducts({ ...query, limit: 12, offset: page * 12 }).then(data => {
      if (!active) return;
      setProducts(Array.isArray(data) ? data : data.products || []);
      setTotal(Array.isArray(data) ? data.length : data.total || 0);
      setError("");
    }).catch(requestError => active && setError(requestError.message || "Unable to load products")).finally(() => active && setLoading(false));
    return () => { active = false; };
  }, [query, page]);

  function applyFilters(event) {
    event.preventDefault();
    setLoading(true); setError(""); setPage(0);
    const attributeFilters = Object.fromEntries(Object.entries(filters.attributes)
      .filter(([, value]) => value !== "" && value !== undefined)
      .map(([key, value]) => [`attr_${key}`, Array.isArray(value) ? value.join(",") : value]));
    const plainFilters = { ...filters }; delete plainFilters.attributes;
    setQuery({ ...plainFilters, ...attributeFilters });
  }

  function setFilter(name, value) { setFilters(current => ({ ...current, [name]: value })); }
  function chooseSuggestion(item) {
    let next = { ...filters, attributes: {} };
    if (item.kind === "category") next = { ...next, q: "", category: String(item.id) };
    else if (item.kind === "farmer") next = { ...next, q: "", farmer: item.label };
    else next = { ...next, q: item.label };
    setFilters(next);
    const queryFilters = { ...next }; delete queryFilters.attributes;
    setQuery(queryFilters); setPage(0); setLoading(true); setError("");
  }
  function addToCart(product) {
    setCart(current => {
      const found = current.find(item => Number(item.productId ?? item.id) === product.id);
      if (found) return current.map(item => Number(item.productId ?? item.id) === product.id ? { ...item, productId: product.id, qty: (Number(item.qty) || 0) + 1 } : item);
      return [...current, { productId: product.id, name: product.name, price: product.price, image: product.image, qty: 1 }];
    });
  }
  function changeCategory(value) { setFilters(current => ({ ...current, category: value, attributes: {} })); }
  function updateAttribute(key, value) { setFilters(current => ({ ...current, attributes: { ...current.attributes, [key]: value } })); }

  return <section className="store-page">
    <div className="store-heading"><div><p className="eyebrow">Fresh from local farms</p><h1>Farmer marketplace</h1><p>Discover fresh, available products from verified growers.</p></div><div className="store-shortcuts"><Link className="button-link" to="/cart">View cart ({cart.reduce((n, item) => n + (Number(item.qty) || 0), 0)})</Link><Link to="/wishlist">Wishlist</Link><Link to="/recently-viewed">Recently viewed</Link></div></div>
    <MarketplaceHighlights onAdd={addToCart} />
    <form className="market-filters" onSubmit={applyFilters}>
      <label htmlFor="market-search">Search products<SearchAutocomplete value={filters.q} onChange={value => setFilter("q", value)} onChoose={chooseSuggestion} /></label>
      <label>Category<select value={filters.category} onChange={event => changeCategory(event.target.value)}><option value="">All categories</option>{categories.map(category => <option key={category.id} value={category.id}>{"— ".repeat(category.depth || 0)}{category.name} ({category.product_count || 0})</option>)}</select></label>
      <label>Min price ₹<input type="number" min="0" step="0.01" value={filters.minPrice} onChange={event => setFilter("minPrice", event.target.value)} /></label>
      <label>Max price ₹<input type="number" min="0" step="0.01" value={filters.maxPrice} onChange={event => setFilter("maxPrice", event.target.value)} /></label>
      <label>Farmer<input value={filters.farmer} onChange={event => setFilter("farmer", event.target.value)} maxLength="80" /></label>
      <label>Sort<select value={filters.sort} onChange={event => setFilter("sort", event.target.value)}><option value="newest">Newest</option><option value="price_asc">Price: low to high</option><option value="price_desc">Price: high to low</option><option value="name">Name</option></select></label>
      {attributeSchema.map(field => <label key={field.key}>{field.label}{field.unit ? ` (${field.unit})` : ""}{field.type === "select" ? <select value={filters.attributes[field.key] || ""} onChange={event => updateAttribute(field.key, event.target.value)}><option value="">Any</option>{field.options.map(option => <option key={option}>{option}</option>)}</select> : field.type === "multiselect" ? <select multiple value={filters.attributes[field.key] || []} onChange={event => updateAttribute(field.key, Array.from(event.target.selectedOptions, option => option.value))}>{field.options.map(option => <option key={option}>{option}</option>)}</select> : field.type === "boolean" ? <select value={filters.attributes[field.key] ?? ""} onChange={event => updateAttribute(field.key, event.target.value)}><option value="">Any</option><option value="true">Yes</option><option value="false">No</option></select> : <input type={field.type === "number" ? "number" : field.type === "date" ? "date" : "text"} value={filters.attributes[field.key] || ""} onChange={event => updateAttribute(field.key, event.target.value)} maxLength="200" />}</label>)}
      <button className="primary-button">Apply filters</button>
    </form>
    {loading && <p className="page-state" role="status">Loading products…</p>}
    {error && <p className="state-error" role="alert">{error} <button type="button" onClick={() => { setLoading(true); setError(""); setQuery(current => ({ ...current })); }}>Retry</button></p>}
    {!loading && !error && products.length === 0 && <p className="empty-state">No products match these filters. Try another search or category.</p>}
    {!loading && !error && products.length > 0 && <><div className="product-grid">{products.map(product => <ProductCard key={product.id} product={product} onAdd={addToCart} showReviews showAttribution />)}</div><div className="farmer-pagination"><span>{total} available products</span><button className="secondary-button" disabled={page === 0} onClick={() => { setLoading(true); setPage(value => value - 1); }}>Previous</button><button className="secondary-button" disabled={(page + 1) * 12 >= total} onClick={() => { setLoading(true); setPage(value => value + 1); }}>Next</button></div></>}
  </section>;
}
