// Deleting an audited product archives it and the API explains what happened.
// Keep the message selection testable and independent of React state.
export function productDeleteNotice(result) {
  return result?.message || "Product deleted.";
}
