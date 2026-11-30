# Bundled asset licensing and attribution

Inventory of every visual asset distributed with the frontend, checked on 2026-11-30 as part of
M4.5.1. The goal of this file is to establish what may legally be published, not to make the
repository look complete.

## Summary

- **No third-party photographs remain in the distributed frontend.**
- Every distributed image is a **project-created original SVG illustration** (`ORIGINAL`).
- The 13 former JPEG photographs were **removed** because their provenance and redistribution
  rights could not be verified (see *Removed assets* below).
- The unused `vite.svg` template logo was removed as well; it was not referenced by any page
  and carried an unverified attribution requirement.
- The repository's top-level MIT `LICENSE` covers the original source code and the original
  SVG artwork in this file. The backend `package.json` `ISC` field is **not** extended to the
  repository or to any asset.

## Method

- Every file under `frontend/public/` was listed, opened and checked; SVG sources are plain text
  in this repository and contain only geometric primitives authored for this project (no
  embedded raster data, no third-party paths, no external references, no scripts).
- The frontend was searched for references to every asset name (`grep` over `src`, tests, HTML and
  documentation) before and after removal.
- Historical database rows may still contain old filenames; `frontend/src/productImages.js` maps
  them to the new SVGs at render time, so no database or business record was modified.
- Status vocabulary: `ORIGINAL`, `VERIFIED`, `REQUIRES ATTRIBUTION`, `UNKNOWN`, `RESTRICTED`.

## Distributed assets

| Asset | Type / canvas | Source | License | Attribution | Status |
| --- | --- | --- | --- | --- | --- |
| `frontend/public/images/tomatoes.svg` | SVG, 1280×933 | Created for this project (geometric shapes only) | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/potato.svg` | SVG, 300×168 | Created for this project | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/onion.svg` | SVG, 225×225 | Created for this project | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/banana.svg` | SVG, 275×183 | Created for this project | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/mango.svg` | SVG, 268×188 | Created for this project | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/chilli.svg` | SVG, 225×225 | Created for this project | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/brown_rice.svg` | SVG, 300×168 | Created for this project | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/rice.svg` | SVG, 286×176 | Created for this project | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/organicfertilizer.svg` | SVG, 260×194 | Created for this project | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/npk_fertilizer.svg` | SVG, 225×225 | Created for this project | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/hoe.svg` | SVG, 221×228 | Created for this project | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/axe.svg` | SVG, 218×232 | Created for this project | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/spade.svg` | SVG, 224×225 | Created for this project | Project asset, original work | None required | **ORIGINAL** |
| `frontend/public/images/fallback.svg` | SVG, 640×400 | Created for this project (pre-existing placeholder) | Project asset, original work | None required | **ORIGINAL** |

Each SVG keeps the aspect ratio of the JPEG it replaces and uses a matching `viewBox`, so product
cards, the marketplace grid and the detail page lay out exactly as before. `alt` text on the
product pages comes from the product name; each SVG additionally carries an internal `<title>` and
`role="img"` for standalone viewing. No text is baked into the artwork.

## Removed assets

These files were deleted from `frontend/public/`; they are no longer distributed.

| Removed file | Former type / size | Evidence available | Reason removed |
| --- | --- | --- | --- |
| `axe.jpg` | JPEG, 218×232, 3.9 KB | No source, author or licence record | Rights unknown; replaced by `axe.svg` |
| `banana.jpg` | JPEG, 275×183, 6.8 KB | No source, author or licence record | Rights unknown; replaced by `banana.svg` |
| `brown_rice.jpg` | JPEG, 300×168, 17.5 KB | No source, author or licence record | Rights unknown; replaced by `brown_rice.svg` |
| `chilli.jpg` | JPEG, 225×225, 8.1 KB | No source, author or licence record | Rights unknown; replaced by `chilli.svg` |
| `hoe.jpg` | JPEG, 221×228, 3.3 KB | No source, author or licence record | Rights unknown; replaced by `hoe.svg` |
| `mango.jpg` | JPEG, 268×188, 10 KB | No source, author or licence record | Rights unknown; replaced by `mango.svg` |
| `npk_fertilizer.jpg` | JPEG, 225×225, 9 KB | No source, author or licence record | Rights unknown; replaced by `npk_fertilizer.svg` |
| `onion.jpg` | JPEG, 225×225, 5.7 KB | No source, author or licence record | Rights unknown; replaced by `onion.svg` |
| `organicfertilizer.jpg` | JPEG, 260×194, 9.2 KB | No source, author or licence record | Rights unknown; replaced by `organicfertilizer.svg` |
| `potato.jpg` | JPEG, 300×168, 11 KB | No source, author or licence record | Rights unknown; replaced by `potato.svg` |
| `rice.jpg` | JPEG, 286×176, 8.8 KB | No source, author or licence record | Rights unknown; replaced by `rice.svg` |
| `spade.jpg` | JPEG, 224×225, 3.3 KB | No source, author or licence record | Rights unknown; replaced by `spade.svg` |
| `tomatoes-320860_1280.jpg` | JPEG, 1280×933, 134 KB | No source, author or licence record. Legacy maintenance scripts referenced a Pixabay CDN URL with a similar name, but a URL in a script is **not** a licence: no creator, licence page, attribution or redistribution permission was recorded. Pixabay's terms also restrict redistributing content on a standalone basis. | Rights unknown; replaced by `tomatoes.svg` |
| `vite.svg` | SVG | Unused `create-vite` template logo; MIT attribution not verified in-repo | Not referenced by any page; replaced by nothing (no favicon reference existed) |

No database row, order record, migration or application rule was changed. `productImages.js`
translates the old filenames at render time for any historical product or order that still
contains them.

## Third-party dependencies

npm dependencies remain under their own licences (for example the backend package metadata
declares `ISC` for the package itself). Those licences cover the dependencies only and are not
extended to this repository's source code or assets.

## Source-code and original-asset licence

- The repository contains a top-level MIT `LICENSE` (Copyright (c) 2026 Sumanth N).
- The MIT licence covers the original project-authored source code **and** the original
  project-created SVG artwork listed in this file (the 14 assets marked `ORIGINAL`).
- It does not cover third-party dependencies, which retain their own licences; external
  services; user-uploaded content; or any material that belongs to other copyright holders.
  The backend package's `ISC` declaration describes that npm package only and is not an
  additional grant for this repository.

## Verdict

| Status | Count |
| --- | --- |
| ORIGINAL | 14 |
| VERIFIED | 0 |
| REQUIRES ATTRIBUTION | 0 |
| UNKNOWN | 0 |
| RESTRICTED | 0 |

**All distributed frontend imagery is project-created and carries no attribution or
redistribution restriction.** The original source code and this SVG artwork are MIT-licensed
([`LICENSE`](../LICENSE)); third-party dependencies and user-uploaded content are excluded.
