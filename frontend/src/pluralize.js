// Shared count wording so customer, farmer and admin screens agree on singular/plural labels.
export function pluralizeWord(count, singular, plural = `${singular}s`) {
  return Number(count) === 1 ? singular : plural;
}

export function pluralize(count, singular, plural = `${singular}s`) {
  const number = Number(count) || 0;
  return `${number} ${pluralizeWord(number, singular, plural)}`;
}
