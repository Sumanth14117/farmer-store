import { getProduct } from "./api.js";
import { cartQuantity, mergeCartProductLines } from "./offlineModel.js";
import { localProductImage } from "./productImages.js";

export function validOfferPrice(value) {
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function offerStock(quantity) {
  const value = Number(quantity);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

export async function validateOfferForCart(product, cart = []) {
  const id = Number(product?.id ?? product?.productId);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("This item is no longer linked to a product.");
  const result = await getProduct(id);
  const fresh = result?.product;
  if (!fresh || fresh.approved === false) throw new Error("This offer is no longer available.");
  // Demo and genuine products cannot be mixed in one cart.
  const newItemIsDemo = Boolean(fresh.is_demo || fresh.farmer_is_demo);
  const cartHasDemo = (Array.isArray(cart) ? cart : []).some((item) => item?.is_demo || item?.farmer_is_demo);
  const cartHasGenuine = (Array.isArray(cart) ? cart : []).some((item) => !(item?.is_demo || item?.farmer_is_demo));
  if (cart.length > 0 && ((newItemIsDemo && cartHasGenuine) || (!newItemIsDemo && cartHasDemo))) {
    throw new Error("Demo and genuine products cannot be mixed in the same cart.");
  }
  if (!fresh.farmer_name && !fresh.farmer_public_id) throw new Error("This is a catalogue product, not a farmer offer.");
  if (validOfferPrice(fresh.price) === null) throw new Error(`${fresh.name || "This product"} has no valid price right now.`);
  const stock = offerStock(fresh.quantity);
  if (stock === null || stock <= 0 || fresh.available === false) throw new Error(`${fresh.name || "This product"} is out of stock.`);
  const existingQty = (Array.isArray(cart) ? cart : [])
    .filter((item) => Number(item?.productId ?? item?.id) === Number(fresh.id))
    .reduce((sum, item) => sum + Math.max(0, Number(item?.qty) || 0), 0);
  if (existingQty >= stock) {
    throw new Error(`Only ${stock} ${fresh.unit || "unit"} of ${fresh.name || "this item"} available. Your cart already has ${existingQty}.`);
  }
  return {
    ...fresh,
    id: fresh.id,
    productId: fresh.id,
    qty: 1,
    image: fresh.image,
    farmer_public_id: fresh.farmer_public_id || null,
    farmer_location: fresh.farmer_location || "",
    catalogue_product_id: fresh.catalogue_product_id ?? null,
  };
}

export function addCartQuantity(current, offer, amount = 1) {
  const id = Number(offer.productId ?? offer.id);
  const ceiling = offerStock(offer.quantity);
  const requested = Math.max(1, Math.floor(Number(amount) || 1));
  const matching = current.filter((item) => Number(item.productId ?? item.id) === id);
  if (matching.length) {
    const currentQty = matching.reduce((sum, item) => sum + cartQuantity(item?.qty), 0);
    const nextQty = ceiling === null ? currentQty + requested : Math.min(currentQty + requested, ceiling);
    if (matching.length === 1 && nextQty <= currentQty) return current;
    return mergeCartProductLines(current, id, nextQty, offer);
  }
  if (ceiling !== null && ceiling < 1) return current;
  return [...current, { ...offer, productId: id, qty: ceiling === null ? requested : Math.min(requested, ceiling) }];
}

export function addCartLine(current, offer) {
  return addCartQuantity(current, offer, 1);
}

export function captureAddSource(element) {
  if (!element || typeof element.getBoundingClientRect !== "function") return null;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

export function reducedMotion() {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

export function flyToCart(sourceRect, product) {
  if (typeof document === "undefined" || reducedMotion()) return;
  const target = document.querySelector("[data-cart-target]");
  if (!sourceRect || !target || typeof target.getBoundingClientRect !== "function") return;
  const destination = target.getBoundingClientRect();
  if (!destination.width || !destination.height) return;
  const image = document.createElement("img");
  image.src = localProductImage(product);
  image.alt = "";
  image.setAttribute("aria-hidden", "true");
  image.className = "fly-to-cart-image";
  image.style.left = `${sourceRect.left}px`;
  image.style.top = `${sourceRect.top}px`;
  image.style.width = `${Math.min(sourceRect.width, 110)}px`;
  image.style.height = `${Math.min(sourceRect.height, 110)}px`;
  document.body.appendChild(image);
  const deltaX = destination.left + destination.width / 2 - (sourceRect.left + sourceRect.width / 2);
  const deltaY = destination.top + destination.height / 2 - (sourceRect.top + sourceRect.height / 2);
  const animation = image.animate?.([
    { transform: "translate(0, 0) scale(1)", opacity: 1 },
    { transform: `translate(${deltaX * 0.55}px, ${deltaY * 0.4 - 80}px) scale(.65)`, opacity: 0.85, offset: 0.6 },
    { transform: `translate(${deltaX}px, ${deltaY}px) scale(.12)`, opacity: 0.15 },
  ], { duration: 650, easing: "cubic-bezier(.22,.8,.3,1)" });
  const finish = () => {
    image.remove();
    target.classList.remove("cart-bump");
    void target.offsetWidth;
    target.classList.add("cart-bump");
    window.setTimeout(() => target.classList.remove("cart-bump"), 450);
    window.dispatchEvent(new CustomEvent("cart:added"));
  };
  if (animation) animation.addEventListener("finish", finish, { once: true });
  else finish();
}
