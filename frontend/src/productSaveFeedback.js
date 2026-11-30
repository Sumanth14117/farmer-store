const MESSAGES = {
  pending: "Saved. Product is awaiting admin review.",
  rejected: "Saved. This listing is still rejected and stays unpublished until you resubmit it for review.",
  approved: "Product saved."
};
export function applyProductSaveFeedback({ reset, setNotice, approvalStatus }) {
  const message = MESSAGES[approvalStatus] || "Product saved.";
  reset();
  setNotice(message);
  return message;
}
