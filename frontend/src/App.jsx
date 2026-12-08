import { lazy, Suspense, useEffect, useState } from "react";
import { Routes, Route, Navigate } from "react-router-dom";
import Navbar from "./Navbar";
import Login from "./Login";
import AccountSecurity from "./AccountSecurity";
import VerifyEmail from "./VerifyEmail";
import ForgotPassword from "./ForgotPassword";
import ResetPassword from "./ResetPassword";
import Signup from "./Signup";
import FarmerStore from "./FarmerStore";
import ProtectedRoute from "./ProtectedRoute";
import Cart from "./Cart";
import Checkout from "./Checkout";
import OrderSuccess from "./OrderSuccess";
import OrderHistory from "./OrderHistory";
import OrderTracking from "./OrderTracking";
import FarmerOrders from "./FarmerOrders";
import AdminOrderRequests from "./AdminOrderRequests";
import Notifications from "./Notifications";
import AuthCallback from "./AuthCallback";
import Profile from "./Profile";
import AdminUsers from "./AdminUsers";
import FarmerApplication from "./FarmerApplication";
import FarmerApplicationAdmin from "./FarmerApplicationAdmin";
import FarmerProducts from "./FarmerProducts";
import AdminProducts from "./AdminProducts";
import AdminCoupons from "./AdminCoupons";
import ProductDetail from "./ProductDetail";
import NearbyFarmers from "./NearbyFarmers";
import ComparePrices from "./ComparePrices";
import { WishlistPage, RecentlyViewedPage } from "./MarketplaceExperience";
import { WishlistProvider } from "./WishlistContext";
const Dashboard = lazy(() => import("./Dashboard"));
const FarmerAnalytics = lazy(() => import("./FarmerAnalytics"));
import { AuthProvider } from "./AuthContext.jsx";
import { ThemeProvider } from "./ThemeContext.jsx";
function readCart() {
  try {
    const saved = JSON.parse(localStorage.getItem("cart") || "[]");
    return Array.isArray(saved) ? saved.filter(item => item && typeof item === "object" && Number(item.qty) > 0) : [];
  } catch {
    return [];
  }
}
function Shell({ children, cart, setCart }) {
  return <><Navbar cart={cart} setCart={setCart} /><main>{children}</main></>;
}
function StoreApp() {
  const [cart, setCart] = useState(readCart);
  useEffect(() => {
    try {
      localStorage.setItem("cart", JSON.stringify(cart));
    } catch {
      // Cart state remains usable for this visit when browser storage is unavailable.
    }
  }, [cart]);
  function addToCart(product) {
    setCart(current => {
      const found = current.find(item => Number(item.productId ?? item.id) === Number(product.id));
      if (found) return current.map(item => Number(item.productId ?? item.id) === Number(product.id) ? { ...item, productId: product.id, qty: (Number(item.qty) || 0) + 1 } : item);
      return [...current, { productId: product.id, name: product.name, price: product.price, image: product.image, qty: 1 }];
    });
  }
  const page = (content, admin = false, allowedRoles) => <ProtectedRoute adminOnly={admin} allowedRoles={allowedRoles}><Shell cart={cart} setCart={setCart}>{content}</Shell></ProtectedRoute>;
  return <Routes><Route path="/" element={<Navigate to="/store" replace />} /><Route path="/login" element={<Login />} /><Route path="/signup" element={<Signup />} />
<Route path="/verify-email" element={<VerifyEmail />} />
<Route path="/forgot-password" element={<ForgotPassword />} />
<Route path="/reset-password" element={<ResetPassword />} /><Route path="/auth/callback" element={<AuthCallback />} /><Route path="/store" element={page(<FarmerStore cart={cart} setCart={setCart} />)} /><Route path="/products/:id" element={page(<ProductDetail cart={cart} setCart={setCart} />)} /><Route path="/wishlist" element={page(<WishlistPage onAdd={addToCart} />, false, ["customer"])} /><Route path="/recently-viewed" element={page(<RecentlyViewedPage onAdd={addToCart} />, false, ["customer"])} /><Route path="/nearby" element={page(<NearbyFarmers />)} /><Route path="/compare" element={page(<ComparePrices cart={cart} setCart={setCart} />)} /><Route path="/cart" element={page(<Cart cart={cart} setCart={setCart} />)} /><Route path="/checkout" element={page(<Checkout cart={cart} setCart={setCart} />)} /><Route path="/success" element={page(<OrderSuccess />)} /><Route path="/orders" element={page(<OrderHistory />, false, ["customer"])} /><Route path="/orders/:id" element={page(<OrderTracking />, false, ["customer"])} /><Route path="/notifications" element={page(<Notifications />)} /><Route path="/profile" element={page(<Profile />)} />
<Route path="/account-security" element={page(<AccountSecurity />)} /><Route path="/farmer-application" element={page(<FarmerApplication />, false, ["customer", "farmer"])} /><Route path="/farmer/products" element={page(<FarmerProducts />, false, ["farmer"])} /><Route path="/farmer/orders" element={page(<FarmerOrders />, false, ["farmer"])} /><Route path="/farmer/analytics" element={page(<Suspense fallback={<p className="page-state" role="status">Loading analytics…</p>}><FarmerAnalytics /></Suspense>, false, ["farmer"])} /><Route path="/dashboard" element={page(<Suspense fallback={<p className="page-state" role="status">Loading dashboard…</p>}><Dashboard /></Suspense>, true)} /><Route path="/admin/users" element={page(<AdminUsers />, true)} /><Route path="/admin/products" element={page(<AdminProducts />, true)} /><Route path="/admin/coupons" element={page(<AdminCoupons />, true)} /><Route path="/admin/order-requests" element={page(<AdminOrderRequests />, true)} /><Route path="/admin/farmer-applications" element={page(<FarmerApplicationAdmin />, true)} /><Route path="*" element={<Navigate to="/store" replace />} /></Routes>;
}
export default function App() {
  return <ThemeProvider><AuthProvider><WishlistProvider><StoreApp /></WishlistProvider></AuthProvider></ThemeProvider>;
}
