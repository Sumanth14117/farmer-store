# M16 Cart Animations and Feedback

## 1. Implementation summary

- `frontend/src/cartFeedback.js`: `validateOfferForCart` (backend revalidation), `addCartLine`, `captureAddSource`, `flyToCart`, `reducedMotion`.
- Add-to-cart image fly animation from source element to cart target; cart badge bump; quantity/removal animations; loading/disabled states.
- Animation runs only after successful backend validation.
- Reduced-motion support: global transition/animation duration reset plus cart-specific rules.
- Cart removal uses a 180 ms exit animation and accessible remove button.

## 2. Verification

- Frontend suite: 91/91 passing.
- Frontend build: success.
- Reduced-motion media query present and tested by `themeModel.test.js`.