import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Routes, Route, Navigate, useNavigate } from "react-router-dom";
import Navbar from "./Navbar";
import LandingPage from "./LandingPage.jsx";
import Login from "./Login";
import Signup from "./Signup";
import AuthCallback from "./AuthCallback";
import GoogleRelay from "./GoogleRelay";
import ShoppingHome from "./ShoppingHome";
import { WishlistPage, RecentlyViewedPage } from "./MarketplaceExperience";
import ProtectedRoute from "./ProtectedRoute";
import FarmerShell from "./FarmerShell";
import AdminShell from "./AdminShell";
import { WishlistProvider } from "./WishlistContext";
import { addCartLine, captureAddSource, flyToCart, validateOfferForCart } from "./cartFeedback";
import { getProduct } from "./api.js";
import { cartStorageKey, readCartFrom, reconcileCart, safeLocalStorage, writeCartTo } from "./offlineModel.js";
import { pluralize } from "./pluralize.js";
import OfflineBanner from "./components/OfflineBanner.jsx";
import InstallPrompt from "./components/InstallPrompt.jsx";
import UpdateBanner from "./components/UpdateBanner.jsx";
import { useAuth } from "./useAuth";
import { roleHome } from "./returnTo";
import { AuthProvider } from "./AuthContext.jsx";
import { ThemeProvider } from "./ThemeContext.jsx";
const AccountSecurity = lazy(() => import("./AccountSecurity"));
const VerifyEmail = lazy(() => import("./VerifyEmail"));
const ForgotPassword = lazy(() => import("./ForgotPassword"));
const ResetPassword = lazy(() => import("./ResetPassword"));
const Cart = lazy(() => import("./Cart"));
const Checkout = lazy(() => import("./Checkout"));
const OrderSuccess = lazy(() => import("./OrderSuccess"));
const OrderHistory = lazy(() => import("./OrderHistory"));
const OrderTracking = lazy(() => import("./OrderTracking"));
const FarmerOrders = lazy(() => import("./FarmerOrders"));
const AdminOrderRequests = lazy(() => import("./AdminOrderRequests"));
const AdminOrderOversight = lazy(() => import("./AdminOrderOversight"));
const Notifications = lazy(() => import("./Notifications"));
const Profile = lazy(() => import("./Profile"));
const AccountAddresses = lazy(() => import("./AccountAddresses"));
const AdminUsers = lazy(() => import("./AdminUsers"));
const FarmerApplication = lazy(() => import("./FarmerApplication"));
const FarmerApplicationAdmin = lazy(() => import("./FarmerApplicationAdmin"));
const FarmerProducts = lazy(() => import("./FarmerProducts"));
const FarmerDeliverySettings = lazy(() => import("./FarmerDeliverySettings"));
const FarmerOverview = lazy(() => import("./FarmerOverview"));
const AdminProducts = lazy(() => import("./AdminProducts"));
const AdminCoupons = lazy(() => import("./AdminCoupons"));
const ProductDetail = lazy(() => import("./ProductDetail"));
const NearbyFarmers = lazy(() => import("./NearbyFarmers"));
const ComparePrices = lazy(() => import("./ComparePrices"));
const FarmerProfile = lazy(() => import("./FarmerProfile"));
const Dashboard = lazy(() => import("./Dashboard"));
const FarmerAnalytics = lazy(() => import("./FarmerAnalytics"));
const Catalogue = lazy(() => import("./Catalogue"));
const CatalogueDetail = lazy(() => import("./CatalogueDetail"));
const CatalogueOffers = lazy(() => import("./CatalogueOffers"));
function readCart(key) {
  return readCartFrom(safeLocalStorage(), key);
}
function UnknownRouteRedirect() {
  const { user } = useAuth();
  return <Navigate to={roleHome(user?.role)} replace />;
}
function Shell({ children, cart, setCart, unverified }) {
  return <><a className="skip-link" href="#store-main">Skip to main content</a><Navbar cart={cart} setCart={setCart} /><OfflineBanner unverified={unverified} /><InstallPrompt /><UpdateBanner /><main id="store-main" tabIndex={-1}>{children}</main></>;
}
function StoreApp() {
  const { user, unverified } = useAuth();
  const navigate = useNavigate();
  const storageKey = cartStorageKey(user?.id);
  // The cart state carries its owner key. When the account changes, the state
  // is replaced before it can be written to the new account's key.
  const [keyedCart, setKeyedCart] = useState(() => ({ key: storageKey, cart: readCart(storageKey) }));
  if (keyedCart.key !== storageKey) setKeyedCart({ key: storageKey, cart: readCart(storageKey) });
  const cart = keyedCart.key === storageKey ? keyedCart.cart : readCart(storageKey);
  const setCart = (updater) => {
    setKeyedCart(previous => {
      const next = typeof updater === "function" ? updater(previous.cart) : updater;
      writeCartTo(safeLocalStorage(), previous.key, next);
      return { key: previous.key, cart: next };
    });
  };
  const [cartNotice, setCartNotice] = useState("");
  const cartRef = useRef(cart);
  useEffect(() => { cartRef.current = cart; }, [cart]);
  useEffect(() => {
    let cancelled = false;
    async function syncCart() {
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      const currentCart = cartRef.current;
      if (!currentCart.length) return;
      const fetched = {};
      let failed = 0;
      await Promise.all(currentCart.map(async (item) => {
        try {
          const result = await getProduct(item.productId);
          if (result?.product) fetched[item.productId] = result.product;
        } catch (error) {
          if (error?.status === 404) fetched[item.productId] = { unavailable: true };
          else failed += 1;
        }
      }));
      if (cancelled) return;
      const hasFetched = Object.keys(fetched).length > 0;
      const result = hasFetched ? reconcileCart(cartRef.current, fetched) : { cart: cartRef.current, removed: [], changed: [] };
      const messages = [];
      if (failed) messages.push(`${pluralize(failed, "item")} could not be checked with the server. Stock and prices may have changed.`);
      if (result.removed.length) messages.push(`${pluralize(result.removed.length, "item")} ${result.removed.length === 1 ? "is" : "are"} no longer available and ${result.removed.length === 1 ? "was" : "were"} removed.`);
      if (result.changed.length) messages.push(`${pluralize(result.changed.length, "item")} had price or stock changes. Check the totals before checkout.`);
      if (result.removed.length || result.changed.length) setCart(result.cart);
      setCartNotice(messages.join(" "));
    }
    syncCart();
    window.addEventListener("online", syncCart);
    return () => { cancelled = true; window.removeEventListener("online", syncCart); };
  }, []);
  async function addToCart(product, options = {}) {
    if (!user) { navigate(`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`); return false; }
    const source = captureAddSource(options.source);
    const offer = await validateOfferForCart(product, cartRef.current);
    setCart(current => addCartLine(current, offer));
    flyToCart(source, offer);
  }
  const page = (content, admin = false, allowedRoles) => <ProtectedRoute adminOnly={admin} allowedRoles={allowedRoles}><Shell cart={cart} setCart={setCart} unverified={unverified}>{content}</Shell></ProtectedRoute>;
  const farmerPage = (content, allowedRoles = ["farmer"]) => <ProtectedRoute allowedRoles={allowedRoles}><FarmerShell unverified={unverified}>{content}</FarmerShell></ProtectedRoute>;
  const adminPage = (content) => <ProtectedRoute adminOnly><AdminShell unverified={unverified}>{content}</AdminShell></ProtectedRoute>;
  return <Suspense fallback={<p className="page-state" role="status">Loading page…</p>}><Routes><Route path="/" element={<LandingPage onAdd={addToCart} />} /><Route path="/login" element={<Login />} /><Route path="/signup" element={<Signup />} />
<Route path="/verify-email" element={<VerifyEmail />} />
<Route path="/forgot-password" element={<ForgotPassword />} />
<Route path="/reset-password" element={<ResetPassword />} /><Route path="/auth/callback" element={<AuthCallback />} /><Route path="/auth/google-relay" element={<GoogleRelay />} /><Route path="/store" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><Catalogue /></Shell>} /><Route path="/marketplace" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><ShoppingHome cart={cart} setCart={setCart} /></Shell>} /><Route path="/catalogue" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><Catalogue /></Shell>} /><Route path="/catalogue/:slug/offers" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><CatalogueOffers /></Shell>} /><Route path="/catalogue/:slug" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><CatalogueDetail /></Shell>} /><Route path="/products/:id" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><ProductDetail cart={cart} setCart={setCart} /></Shell>} /><Route path="/wishlist" element={page(<WishlistPage onAdd={addToCart} />, false, ["customer"])} /><Route path="/recently-viewed" element={page(<RecentlyViewedPage onAdd={addToCart} />, false, ["customer"])} /><Route path="/nearby" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><NearbyFarmers /></Shell>} /><Route path="/compare" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><ComparePrices cart={cart} setCart={setCart} /></Shell>} /><Route path="/farmers/:publicId" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><FarmerProfile cart={cart} setCart={setCart} user={user} /></Shell>} /><Route path="/cart" element={page(<Cart cart={cart} setCart={setCart} notice={cartNotice} user={user} unverified={unverified} />)} /><Route path="/checkout" element={page(<Checkout cart={cart} setCart={setCart} />)} /><Route path="/success" element={page(<OrderSuccess />)} /><Route path="/orders" element={page(<OrderHistory />, false, ["customer"])} /><Route path="/orders/:id" element={page(<OrderTracking />, false, ["customer"])} /><Route path="/notifications" element={page(<Notifications user={user} />)} /><Route path="/profile" element={page(<Profile />)} />
<Route path="/account/addresses" element={page(<AccountAddresses />, false, ["customer"])} />
<Route path="/account-security" element={page(<AccountSecurity />)} /><Route path="/farmer-application" element={page(<FarmerApplication />, false, ["customer", "farmer"])} /><Route path="/farmer" element={farmerPage(<FarmerOverview />)} /><Route path="/farmer/products" element={farmerPage(<FarmerProducts />)} /><Route path="/farmer/orders" element={farmerPage(<FarmerOrders />)} /><Route path="/farmer/analytics" element={farmerPage(<Suspense fallback={<p className="page-state" role="status">Loading analytics…</p>}><FarmerAnalytics /></Suspense>)} /><Route path="/farmer/delivery-settings" element={farmerPage(<FarmerDeliverySettings standalone />)} /><Route path="/dashboard" element={adminPage(<Suspense fallback={<p className="page-state" role="status">Loading dashboard…</p>}><Dashboard /></Suspense>)} /><Route path="/admin/analytics" element={adminPage(<Suspense fallback={<p className="page-state" role="status">Loading analytics…</p>}><Dashboard /></Suspense>)} /><Route path="/admin/users" element={adminPage(<AdminUsers />)} /><Route path="/admin/products" element={adminPage(<AdminProducts />)} /><Route path="/admin/coupons" element={adminPage(<AdminCoupons />)} /><Route path="/admin/order-requests" element={adminPage(<AdminOrderRequests />)} />
<Route path="/admin/orders" element={adminPage(<AdminOrderOversight />)} /><Route path="/admin/farmer-applications" element={adminPage(<FarmerApplicationAdmin />)} /><Route path="*" element={<UnknownRouteRedirect />} /></Routes></Suspense>;
}
export default function App() {
  return <ThemeProvider><AuthProvider><WishlistProvider><StoreApp /></WishlistProvider></AuthProvider></ThemeProvider>;
}
