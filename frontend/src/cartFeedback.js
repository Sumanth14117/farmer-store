import { getProduct } from "./api.js";
import { localProductImage } from "./productImages.js";

export async function validateOfferForCart(product) {
  const id = Number(product?.id ?? product?.productId);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("This item is no longer linked to a product.");
  const result = await getProduct(id);
  const fresh = result?.product;
  if (!fresh || fresh.approved === false) throw new Error("This offer is no longer available.");
  if (fresh.is_demo || fresh.farmer_is_demo) throw new Error("This offer is no longer available.");
  if (!fresh.farmer_name && !fresh.farmer_public_id) throw new Error("This is a catalogue product, not a farmer offer.");
  if (!(Number(fresh.quantity) > 0) || fresh.available === false) throw new Error(`${fresh.name || "This product"} is out of stock.`);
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

export function addCartLine(current, offer) {
  const id = Number(offer.productId ?? offer.id);
  const found = current.find((item) => Number(item.productId ?? item.id) === id);
  if (found) {
    return current.map((item) => Number(item.productId ?? item.id) === id
      ? { ...item, ...offer, productId: id, qty: (Number(item.qty) || 0) + 1 }
      : item);
  }
  return [...current, { ...offer, productId: id, qty: 1 }];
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
