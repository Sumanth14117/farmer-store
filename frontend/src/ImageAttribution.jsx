import {
  attributionCreator,
  attributionFullText,
  attributionLicenceUrl,
  attributionSourceUrl,
  licenceLabel,
} from "./attributionModel.js";

function LicenceLink({ image, label }) {
  if (!label) return null;
  const url = attributionLicenceUrl(image);
  return url
    ? <a href={url} target="_blank" rel="noopener noreferrer">{label}</a>
    : <span>{label}</span>;
}

export default function ImageAttribution({ image, compact = false }) {
  if (!image) return null;
  if (image.source_type === "farmer_upload" || image.rights_status === "farmer_attested") {
    return <p className={`image-attribution${compact ? " image-attribution-compact" : ""}`}>Farmer-submitted photograph; usage permission attested by the farmer.</p>;
  }
  const creator = attributionCreator(image);
  const licence = licenceLabel(image);
  const fullText = attributionFullText(image);
  const sourceUrl = attributionSourceUrl(image);
  // CC0 and Public Domain works do not require visible attribution. Keep their
  // metadata internally, but do not clutter customer-facing cards or details.
  if (/^CC0\b/i.test(licence) || /^Public Domain/i.test(licence)) return null;
  if (!creator && !licence && !fullText) return null;
  if (compact) {
    const tooltip = [fullText, licence ? `Licence: ${licence}` : "", sourceUrl ? `Source: ${sourceUrl}` : ""]
      .filter(Boolean).join(" · ");
    return <p className="image-attribution image-attribution-compact" title={tooltip || undefined}>
      <span className="image-credit">{creator ? `Photo: ${creator}` : "Photo credit"}</span>
      {licence && <> · <LicenceLink image={image} label={licence} /></>}
    </p>;
  }
  return <div className="image-attribution image-attribution-full">
    <p>
      {creator && <span className="image-credit">Photo: {creator}</span>}
      {licence && <> · Licence: <LicenceLink image={image} label={licence} /></>}
      {sourceUrl && <> · <a href={sourceUrl} target="_blank" rel="noopener noreferrer">Original source</a></>}
    </p>
    {fullText && <p className="image-attribution-text">{sourceUrl ? <a href={sourceUrl} target="_blank" rel="noopener noreferrer">{fullText}</a> : fullText}</p>}
  </div>;
}
