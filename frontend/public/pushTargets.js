/* M22.1 notification destinations.
 *
 * The backend derives the destination from the recipient's role, but the
 * service worker is the last component that decides where a click can go. Both
 * load this file, so the browser navigation rule and the server rule cannot
 * drift apart. Only same-origin application paths are ever accepted:
 *
 *   customer: /orders/<id> or /notifications
 *   farmer:   /farmer/orders
 *   admin:    /admin/orders
 *
 * External URLs, protocol-relative URLs ("//host"), credentials, fragments,
 * query strings, dot segments and malformed values are rejected.
 */
(function (globalScope) {
  "use strict";

  var FALLBACKS = Object.freeze({
    customer: "/notifications",
    farmer: "/farmer/orders",
    admin: "/admin/orders",
  });

  function audienceOf(value) {
    return Object.prototype.hasOwnProperty.call(FALLBACKS, value) ? value : "customer";
  }

  function isSafeSegment(value) {
    if (typeof value !== "string" || !value || value.length > 200) return false;
    if (/[\\\u0000-\u001f\u007f\s]/.test(value)) return false;
    if (value.indexOf("//") === 0) return false;
    if (value.indexOf("..") !== -1) return false;
    return value.charAt(0) === "/";
  }

  function targetForAudience(audience, orderId) {
    var role = audienceOf(audience);
    var id = Number(orderId);
    if (role === "customer") {
      return Number.isSafeInteger(id) && id > 0 ? "/orders/" + id : FALLBACKS.customer;
    }
    return FALLBACKS[role];
  }

  function normalizeTarget(value, audience, orderId) {
    var expected = targetForAudience(audience, orderId);
    if (!isSafeSegment(value) || value.indexOf("?") !== -1 || value.indexOf("#") !== -1) {
      return expected;
    }
    if (value === expected) return expected;
    // A customer notification may always open the notification centre.
    if (audienceOf(audience) === "customer" && value === "/notifications") return value;
    return expected;
  }

  function isApprovedTarget(value) {
    return value === "/notifications"
      || /^\/orders\/[1-9]\d{0,14}$/.test(value)
      || value === "/farmer/orders"
      || value === "/admin/orders";
  }

  var api = Object.freeze({
    FALLBACKS: FALLBACKS,
    audienceOf: audienceOf,
    isApprovedTarget: isApprovedTarget,
    normalizeTarget: normalizeTarget,
    targetForAudience: targetForAudience,
  });

  if (typeof module === "object" && module.exports) module.exports = api;
  if (globalScope) globalScope.FarmerStorePushTargets = api;
})(typeof self !== "undefined" ? self : undefined);
