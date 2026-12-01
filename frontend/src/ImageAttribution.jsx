export default function ImageAttribution({ image, compact = false }) {
  if (!image) return null;
  if (image.provider === "pexels") {
    return <p className={`image-attribution${compact ? " image-attribution-compact" : ""}`}>
      {image.source_url && <>Photo <a href={image.source_url} target="_blank" rel="noopener noreferrer">by {image.creator || "photographer"}</a>{image.attribution_url && <> (<a href={image.attribution_url} target="_blank" rel="noopener noreferrer">creator profile</a>)</>} on <a href="https://www.pexels.com/" target="_blank" rel="noopener noreferrer">Pexels</a></>}
      {!image.source_url && (image.attribution_url ? <a href={image.attribution_url} target="_blank" rel="noopener noreferrer">{image.attribution_text || `Photo by ${image.creator || "photographer"} on Pexels`}</a> : image.attribution_text)}
      {image.license_url && <> · <a href={image.license_url} target="_blank" rel="noopener noreferrer">{image.license_name || "Image licence"}</a></>}
    </p>;
  }
  if (image.source_type === "farmer_upload" || image.rights_status === "farmer_attested") {
    return <p className={`image-attribution${compact ? " image-attribution-compact" : ""}`}>Farmer-submitted photograph; usage permission attested by the farmer.</p>;
  }
  if (image.attribution_text) {
    return <p className={`image-attribution${compact ? " image-attribution-compact" : ""}`}>
      {image.attribution_url ? <a href={image.attribution_url} target="_blank" rel="noopener noreferrer">{image.attribution_text}</a> : image.attribution_text}
      {image.license_url && <> · <a href={image.license_url} target="_blank" rel="noopener noreferrer">{image.license_name || "Image licence"}</a></>}
    </p>;
  }
  return null;
}
