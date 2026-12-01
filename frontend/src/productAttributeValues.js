export function attributeControlId(field) {
  return `product-attribute-${field.key}`;
}

export function attributeFieldLabel(field) {
  return `${field.label}${field.required ? " *" : ""}${field.unit ? ` (${field.unit})` : ""}`;
}

export function attributeValueFromEvent(field, event) {
  if (field.type === "boolean") return event.target.checked;
  if (field.type === "multiselect") {
    return Array.from(event.target.selectedOptions, option => option.value);
  }
  if (field.type === "number") {
    return event.target.value === "" ? "" : Number(event.target.value);
  }
  return event.target.value;
}
