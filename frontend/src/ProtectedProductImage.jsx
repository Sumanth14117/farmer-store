import { useEffect, useState } from "react";
import { getProductImageBlob } from "./api";

const fallbackImage = "/images/fallback.svg";

export default function ProtectedProductImage({ image, ...props }) {
  const storageKey = image?.storage_key;
  const providerUrl = image?.provider === "pexels" || image?.source_type === "provider"
    ? image.image_url || image.url
    : null;
  const [loadedImage, setLoadedImage] = useState(null);

  useEffect(() => {
    let active = true;
    let objectUrl;
    if (providerUrl || !storageKey) return () => { active = false; };
    getProductImageBlob(storageKey).then(blob => {
      if (!active) return;
      objectUrl = URL.createObjectURL(blob);
      setLoadedImage({ storageKey, src: objectUrl });
    }).catch(() => {
      if (active) setLoadedImage({ storageKey, src: fallbackImage });
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [providerUrl, storageKey]);

  const src = providerUrl || (loadedImage?.storageKey === storageKey ? loadedImage.src : fallbackImage);
  return <img {...props} src={src} />;
}
