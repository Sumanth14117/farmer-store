import test from "node:test";
import assert from "node:assert/strict";
import { galleryImageUrl, localProductImage } from "../src/productImages.js";

test("Pexels images accept only the HTTPS image CDN host", () => {
  assert.equal(
    localProductImage({ primary_image: { provider: "pexels", url: "https://images.pexels.com/photos/12/photo.jpeg" } }),
    "https://images.pexels.com/photos/12/photo.jpeg"
  );
  assert.equal(
    localProductImage({ primary_image: { provider: "pexels", url: "https://images.pexels.com.attacker.test/photo.jpeg" } }),
    "/images/fallback.svg"
  );
  assert.equal(
    localProductImage({ primary_image: { provider: "pexels", url: "http://images.pexels.com/photo.jpeg" } }),
    "/images/fallback.svg"
  );
});

test("image gallery resolves server-generated uploads and safely falls back on unknown sources", () => {
  assert.match(galleryImageUrl({ source_type: "upload", storage_key: "a".repeat(36) }), /\/api\/product-images\/a{36}$/);
  assert.match(galleryImageUrl({ source_type: "upload", storage_key: "628c008b-4c20-4b08-a5c4-e360d04db7bf.jpg" }), /\/api\/product-images\/628c008b-4c20-4b08-a5c4-e360d04db7bf\.jpg$/);
  assert.match(galleryImageUrl({ url: "/api/product-images/628c008b-4c20-4b08-a5c4-e360d04db7bf.jpg" }), /\/api\/product-images\/628c008b-4c20-4b08-a5c4-e360d04db7bf\.jpg$/);
  assert.equal(galleryImageUrl({ source_type: "provider", image_url: "https://example.test/image.jpg" }), "/images/fallback.svg");
  assert.equal(galleryImageUrl({ storage_key: "photo.jpg" }), "/images/fallback.svg");
});

test("the card image uses the current primary image URL and the API origin", () => {
  assert.match(localProductImage({ primary_image: { url: "/api/product-images/628c008b-4c20-4b08-a5c4-e360d04db7bf.jpg" } }), /\/api\/product-images\/628c008b-4c20-4b08-a5c4-e360d04db7bf\.jpg$/);
  assert.match(localProductImage({ primary_image: { storage_key: "628c008b-4c20-4b08-a5c4-e360d04db7bf.jpg" } }), /\/api\/product-images\/628c008b-4c20-4b08-a5c4-e360d04db7bf\.jpg$/);
  assert.equal(localProductImage({ primary_image: { url: "https://evil.example/image.jpg" } }), "/images/fallback.svg");
});
