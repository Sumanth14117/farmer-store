import test from "node:test";
import assert from "node:assert/strict";
import {
  PERIOD_OPTIONS,
  PRODUCT_PAGE_SIZE,
  changeTone,
  describeChange,
  describeOrdersSeries,
  describeQuantityRanking,
  describeSalesSeries,
  describeStatusRows,
  describeValueRanking,
  formatCompactCurrency,
  formatCurrency,
  formatDate,
  formatNumber,
  formatPercentChange,
  isEmptyPeriod,
  listingLabel,
  periodLabel,
  rankByQuantity,
  rankByValue,
  sortProductRows,
  statusChartRows,
} from "../src/analyticsModel.js";

function product(name, units, salesValue, orderCount = units > 0 ? 1 : 0) {
  return { name, units, salesValue, orderCount };
}

test("analytics model formats Indian currency and whole numbers", () => {
  assert.equal(formatCurrency(1234.5), "₹1,234.50");
  assert.equal(formatCurrency(0), "₹0.00");
  assert.equal(formatCurrency(undefined), "₹0.00");
  assert.equal(formatNumber(1234567), "12,34,567");
  assert.equal(formatNumber(null), "0");
  assert.match(formatCompactCurrency(150000), /^₹1\.5L$/);
  assert.equal(formatCompactCurrency(500), "₹500");
  assert.equal(formatDate("2026-12-01 08:30:00"), "1 Dec 2026");
  assert.equal(formatDate("not-a-date"), "Unknown date");
  assert.equal(periodLabel("7d"), "Last 7 days");
  assert.equal(periodLabel("nonsense"), "Last 30 days");
  assert.deepEqual(PERIOD_OPTIONS.map(option => option.value), ["7d", "30d", "90d", "all"]);
  assert.equal(PRODUCT_PAGE_SIZE, 25);
});

test("analytics model never invents a percentage without a baseline", () => {
  assert.equal(formatPercentChange(null), null);
  assert.equal(formatPercentChange(undefined), null);
  assert.equal(formatPercentChange(0), "0%");
  assert.equal(formatPercentChange(12.34), "+12.3%");
  assert.equal(formatPercentChange(-7.5), "-7.5%");
  assert.equal(changeTone(null), "none");
  assert.equal(changeTone(0), "flat");
  assert.equal(changeTone(4), "up");
  assert.equal(changeTone(-4), "down");
  assert.match(describeChange(null, "30d", "Orders"), /No comparable previous period/);
  assert.match(describeChange(50, "30d", "Orders"), /up 50% compared with the previous 30 days/);
  assert.match(describeChange(-25, "all", "Sales value"), /down 25% compared with the previous period/);
});

test("analytics model describes series and tables", () => {
  const series = [
    { bucket: "2026-12-01", label: "01 Dec", salesValue: 100, orders: 1, units: 4 },
    { bucket: "2026-12-02", label: "02 Dec", salesValue: 140, orders: 2, units: 6 },
  ];
  assert.match(describeSalesSeries(series), /totalling ₹240\.00/);
  assert.match(describeSalesSeries(series), /highest interval is 02 Dec at ₹140\.00/);
  assert.match(describeOrdersSeries(series), /totalling 3 eligible orders/);
  assert.match(describeSalesSeries([]), /No sales data points/);
  assert.match(describeOrdersSeries([{ label: "01 Dec", salesValue: 0, orders: 0, units: 0 }]), /totalling 0 eligible orders/);

  assert.deepEqual(statusChartRows([{ status: "Placed", count: 3 }]), [{ status: "Placed", label: "Placed", count: 3 }]);
  assert.match(describeStatusRows([{ status: "Placed", count: 3 }, { status: "Cancelled", count: 1 }]), /Placed, 3 orders; Cancelled, 1 order\./);
  assert.match(describeStatusRows([]), /No order statuses/);
  assert.equal(isEmptyPeriod({ totals: { orders: 0 } }), true);
  assert.equal(isEmptyPeriod({ totals: { orders: 2 } }), false);
  assert.equal(isEmptyPeriod(null), true);
});

test("chart rankings use their own metric and never depend on the table sort", () => {
  // Ten products with deliberately divergent quantity and value rankings. The
  // expensive single-unit product must lead the value chart and stay out of the
  // eight-row quantity chart.
  const products = [
    product("Bulk A", 10, 50),
    product("Bulk B", 10, 50),
    product("Bulk C", 10, 50),
    product("Bulk D", 10, 50),
    product("Bulk E", 10, 50),
    product("Bulk F", 10, 50),
    product("Bulk G", 10, 50),
    product("Bulk H", 10, 50),
    product("Bulk I", 10, 50),
    product("Premium Saffron", 1, 1000),
  ];
  const originalOrder = products.map(row => row.name);
  const tableByQuantity = sortProductRows(products, "quantity").map(row => row.name);
  const tableByValue = sortProductRows(products, "value").map(row => row.name);
  const tableByOrders = sortProductRows(products, "orders").map(row => row.name);

  // Chart order is identical no matter which table sort was applied.
  for (const tableOrder of [tableByQuantity, tableByValue, tableByOrders]) {
    const reshuffled = [...products].sort((a, b) => tableOrder.indexOf(a.name) - tableOrder.indexOf(b.name));
    const quantity = rankByQuantity(reshuffled).map(row => row.name);
    const value = rankByValue(reshuffled).map(row => row.name);
    assert.equal(quantity.length, 8, "the quantity chart is capped at eight rows");
    assert.equal(quantity.includes("Premium Saffron"), false, "the single-unit product is not in the quantity top eight");
    assert.equal(value[0], "Premium Saffron", "the value chart is ranked by sales value");
    assert.equal(value.length, 8);
    assert.equal(quantity[0], "Bulk A");
  }

  assert.deepEqual(products.map(row => row.name), originalOrder, "ranking never mutates the shared dataset");
  assert.equal(tableByValue[0], "Premium Saffron", "the table sort itself still reorders the table");
  assert.notDeepEqual(tableByQuantity, tableByValue, "the divergent rankings really differ");

  assert.match(describeQuantityRanking(rankByQuantity(products)), /led by Bulk A at 10 units\. 8 products shown\./);
  assert.match(describeValueRanking(rankByValue(products)), /led by Premium Saffron at ₹1,000\.00\. ₹1,350\.00 across 8 products\./);
  assert.match(describeQuantityRanking([]), /No products sold in this period/);
  assert.match(describeValueRanking([]), /No product sales to compare/);
  assert.deepEqual(rankByQuantity(null), []);
  assert.deepEqual(rankByValue(undefined), []);
});

test("listing labels never describe a product as publicly live without marketplace visibility", () => {
  assert.equal(listingLabel({ archived: true, listing: null }), "Archived listing");
  assert.equal(listingLabel({ listing: { approval_status: "approved", available: true, quantity: 4, publicly_visible: true } }), "Live in the marketplace");
  assert.equal(listingLabel({ listing: { approval_status: "pending", available: true, quantity: 4, publicly_visible: false } }), "Pending approval");
  assert.equal(listingLabel({ listing: { approval_status: "rejected", available: true, quantity: 4, publicly_visible: false } }), "Rejected");
  assert.equal(listingLabel({ listing: { approval_status: "approved", available: true, quantity: 0, publicly_visible: false } }), "Out of stock");
  assert.equal(listingLabel({ listing: { approval_status: "approved", available: false, quantity: 4, publicly_visible: false } }), "Unavailable");
  assert.equal(listingLabel({ listing: { approval_status: "approved", available: true, quantity: 4, publicly_visible: false } }), "Not publicly visible");
  assert.equal(listingLabel({}), "Listing unavailable");
  assert.equal(listingLabel(null), "Unknown listing");
});
