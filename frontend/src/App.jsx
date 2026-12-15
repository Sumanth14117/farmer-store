import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Routes, Route, Navigate, useNavigate } from "react-router-dom";
import Navbar from "./Navbar";
import Login from "./Login";
import AccountSecurity from "./AccountSecurity";
import VerifyEmail from "./VerifyEmail";
import ForgotPassword from "./ForgotPassword";
import ResetPassword from "./ResetPassword";
import Signup from "./Signup";
import FarmerStore from "./FarmerStore";
import LandingPage from "./LandingPage.jsx";
import ProtectedRoute from "./ProtectedRoute";
import Cart from "./Cart";
import Checkout from "./Checkout";
import OrderSuccess from "./OrderSuccess";
import OrderHistory from "./OrderHistory";
import OrderTracking from "./OrderTracking";
import FarmerOrders from "./FarmerOrders";
import AdminOrderRequests from "./AdminOrderRequests";
import AdminOrderOversight from "./AdminOrderOversight";
import Notifications from "./Notifications";
import AuthCallback from "./AuthCallback";
import Profile from "./Profile";
import AdminUsers from "./AdminUsers";
import FarmerApplication from "./FarmerApplication";
import FarmerApplicationAdmin from "./FarmerApplicationAdmin";
import FarmerProducts from "./FarmerProducts";
import FarmerDeliverySettings from "./FarmerDeliverySettings";
import FarmerOverview from "./FarmerOverview";
import FarmerShell from "./FarmerShell";
import AdminShell from "./AdminShell";
import AdminProducts from "./AdminProducts";
import AdminCoupons from "./AdminCoupons";
import ProductDetail from "./ProductDetail";
import NearbyFarmers from "./NearbyFarmers";
import ComparePrices from "./ComparePrices";
import FarmerProfile from "./FarmerProfile";
import { WishlistPage, RecentlyViewedPage } from "./MarketplaceExperience";
import { WishlistProvider } from "./WishlistContext";
import { addCartLine, captureAddSource, flyToCart, validateOfferForCart } from "./cartFeedback";
import { getProduct } from "./api.js";
import { cartStorageKey, readCartFrom, reconcileCart, safeLocalStorage, writeCartTo } from "./offlineModel.js";
import OfflineBanner from "./components/OfflineBanner.jsx";
import InstallPrompt from "./components/InstallPrompt.jsx";
import UpdateBanner from "./components/UpdateBanner.jsx";
import { useAuth } from "./useAuth";
const Dashboard = lazy(() => import("./Dashboard"));
const FarmerAnalytics = lazy(() => import("./FarmerAnalytics"));
import { AuthProvider } from "./AuthContext.jsx";
import { ThemeProvider } from "./ThemeContext.jsx";
function readCart(key) {
  return readCartFrom(safeLocalStorage(), key);
}
function Shell({ children, cart, setCart, unverified }) {
  return <><Navbar cart={cart} setCart={setCart} /><OfflineBanner unverified={unverified} /><InstallPrompt /><UpdateBanner /><main>{children}</main></>;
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
      await Promise.all(currentCart.map(async (item) => {
        try {
          const result = await getProduct(item.productId);
          if (result?.product) fetched[item.productId] = result.product;
        } catch (error) {
          if (error?.status === 404) fetched[item.productId] = { unavailable: true };
        }
      }));
      if (cancelled || !Object.keys(fetched).length) return;
      const result = reconcileCart(cartRef.current, fetched);
      if (!result.removed.length && !result.changed.length) return;
      const messages = [];
      if (result.removed.length) messages.push(`${result.removed.length} item(s) are no longer available and were removed.`);
      if (result.changed.length) messages.push(`${result.changed.length} item(s) had price or stock changes. Check the totals before checkout.`);
      setCart(result.cart);
      setCartNotice(messages.join(" "));
    }
    syncCart();
    window.addEventListener("online", syncCart);
    return () => { cancelled = true; window.removeEventListener("online", syncCart); };
  }, []);
  async function addToCart(product, options = {}) {
    if (!user) { navigate(`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`); return; }
    const source = captureAddSource(options.source);
    const offer = await validateOfferForCart(product);
    setCart(current => addCartLine(current, offer));
    flyToCart(source, offer);
  }
  const page = (content, admin = false, allowedRoles) => <ProtectedRoute adminOnly={admin} allowedRoles={allowedRoles}><Shell cart={cart} setCart={setCart} unverified={unverified}>{content}</Shell></ProtectedRoute>;
  const farmerPage = (content, allowedRoles = ["farmer"]) => <ProtectedRoute allowedRoles={allowedRoles}><FarmerShell unverified={unverified}>{content}</FarmerShell></ProtectedRoute>;
  const adminPage = (content) => <ProtectedRoute adminOnly><AdminShell unverified={unverified}>{content}</AdminShell></ProtectedRoute>;
  return <Routes><Route path="/" element={<LandingPage onAdd={addToCart} />} /><Route path="/login" element={<Login />} /><Route path="/signup" element={<Signup />} />
<Route path="/verify-email" element={<VerifyEmail />} />
<Route path="/forgot-password" element={<ForgotPassword />} />
<Route path="/reset-password" element={<ResetPassword />} /><Route path="/auth/callback" element={<AuthCallback />} /><Route path="/store" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><FarmerStore cart={cart} setCart={setCart} /></Shell>} /><Route path="/products/:id" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><ProductDetail cart={cart} setCart={setCart} /></Shell>} /><Route path="/wishlist" element={page(<WishlistPage onAdd={addToCart} />, false, ["customer"])} /><Route path="/recently-viewed" element={page(<RecentlyViewedPage onAdd={addToCart} />, false, ["customer"])} /><Route path="/nearby" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><NearbyFarmers /></Shell>} /><Route path="/compare" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><ComparePrices cart={cart} setCart={setCart} /></Shell>} /><Route path="/farmers/:publicId" element={<Shell cart={cart} setCart={setCart} unverified={unverified}><FarmerProfile cart={cart} setCart={setCart} user={user} /></Shell>} /><Route path="/cart" element={page(<Cart cart={cart} setCart={setCart} notice={cartNotice} />)} /><Route path="/checkout" element={page(<Checkout cart={cart} setCart={setCart} />)} /><Route path="/success" element={page(<OrderSuccess />)} /><Route path="/orders" element={page(<OrderHistory />, false, ["customer"])} /><Route path="/orders/:id" element={page(<OrderTracking />, false, ["customer"])} /><Route path="/notifications" element={page(<Notifications />)} /><Route path="/profile" element={page(<Profile />)} />
<Route path="/account-security" element={page(<AccountSecurity />)} /><Route path="/farmer-application" element={page(<FarmerApplication />, false, ["customer", "farmer"])} /><Route path="/farmer" element={farmerPage(<FarmerOverview />)} /><Route path="/farmer/products" element={farmerPage(<FarmerProducts />)} /><Route path="/farmer/orders" element={farmerPage(<FarmerOrders />)} /><Route path="/farmer/analytics" element={farmerPage(<Suspense fallback={<p className="page-state" role="status">Loading analytics…</p>}><FarmerAnalytics /></Suspense>)} /><Route path="/farmer/delivery-settings" element={farmerPage(<FarmerDeliverySettings />)} /><Route path="/dashboard" element={adminPage(<Suspense fallback={<p className="page-state" role="status">Loading dashboard…</p>}><Dashboard /></Suspense>)} /><Route path="/admin/analytics" element={adminPage(<Suspense fallback={<p className="page-state" role="status">Loading analytics…</p>}><Dashboard /></Suspense>)} /><Route path="/admin/users" element={adminPage(<AdminUsers />)} /><Route path="/admin/products" element={adminPage(<AdminProducts />)} /><Route path="/admin/coupons" element={adminPage(<AdminCoupons />)} /><Route path="/admin/order-requests" element={adminPage(<AdminOrderRequests />)} />
<Route path="/admin/orders" element={adminPage(<AdminOrderOversight />)} /><Route path="/admin/farmer-applications" element={adminPage(<FarmerApplicationAdmin />)} /><Route path="*" element={<Navigate to="/store" replace />} /></Routes>;
}
export default function App() {
  return <ThemeProvider><AuthProvider><WishlistProvider><StoreApp /></WishlistProvider></AuthProvider></ThemeProvider>;
}
