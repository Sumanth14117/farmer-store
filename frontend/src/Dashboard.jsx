import { useEffect, useState } from "react";
import { getAdminStats } from "./api";
import { Link } from "react-router-dom";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
export default function Dashboard() {
  const [stats, setStats] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    getAdminStats().then((data) => { if (active) setStats(data); })
      .catch((err) => { if (active) setError(err.message || "Unable to load dashboard"); });
    return () => { active = false; };
  }, []);
  if (error) return <section className="content-page"><h1>Admin dashboard</h1><p className="state-error" role="alert">{error}</p></section>;
  if (!stats) return <p className="page-state" role="status">Loading dashboard…</p>;
  const orderData = [{ name: "Orders", value: stats.totalOrders }, { name: "Items sold", value: stats.totalItems }];
  return <section className="content-page"><p className="eyebrow">Store operations</p><h1>Admin dashboard</h1>
    <p className="dashboard-actions"><Link className="button-link" to="/admin/farmer-applications">Review farmer applications</Link><Link className="button-link" to="/admin/products">Moderate products</Link><Link className="button-link" to="/admin/users">Manage users</Link></p><div className="stats-grid"><article className="stat-card"><span>Total revenue</span><strong>₹{Number(stats.totalRevenue).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong></article><article className="stat-card"><span>Orders</span><strong>{stats.totalOrders}</strong></article><article className="stat-card"><span>Items sold</span><strong>{stats.totalItems}</strong></article></div>
    <div className="dashboard-charts"><article className="chart-card"><h2>Revenue (₹)</h2><div className="chart-area"><ResponsiveContainer width="100%" height="100%"><BarChart data={[{ name: "Lifetime", value: Number(stats.totalRevenue) }]} margin={{ top: 12, right: 12, left: 20, bottom: 8 }}><CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)" /><XAxis dataKey="name" stroke="var(--chart-label)" tick={{ fill: "var(--chart-label)" }} /><YAxis tickFormatter={(value) => `₹${value}`} stroke="var(--chart-label)" tick={{ fill: "var(--chart-label)" }} /><Tooltip contentStyle={{ backgroundColor: "var(--tooltip-background)", borderColor: "var(--border-default)", color: "var(--text-primary)" }} labelStyle={{ color: "var(--text-primary)" }} itemStyle={{ color: "var(--text-secondary)" }} formatter={(value) => [`₹${Number(value).toLocaleString("en-IN")}`, "Revenue"]} /><Bar dataKey="value" fill="var(--chart-series-one)" radius={[6,6,0,0]} /></BarChart></ResponsiveContainer></div></article>
      <article className="chart-card"><h2>Order volume</h2><div className="chart-area"><ResponsiveContainer width="100%" height="100%"><BarChart data={orderData} margin={{ top: 12, right: 12, left: 12, bottom: 8 }}><CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)" /><XAxis dataKey="name" stroke="var(--chart-label)" tick={{ fill: "var(--chart-label)" }} /><YAxis allowDecimals={false} stroke="var(--chart-label)" tick={{ fill: "var(--chart-label)" }} /><Tooltip contentStyle={{ backgroundColor: "var(--tooltip-background)", borderColor: "var(--border-default)", color: "var(--text-primary)" }} labelStyle={{ color: "var(--text-primary)" }} itemStyle={{ color: "var(--text-secondary)" }} /><Bar dataKey="value" fill="var(--chart-series-two)" radius={[6,6,0,0]} /></BarChart></ResponsiveContainer></div></article></div>
  </section>;
}
