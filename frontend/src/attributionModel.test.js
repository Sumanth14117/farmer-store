import test from "node:test";
import assert from "node:assert/strict";
import {
  attributionCreator,
  attributionFullText,
  attributionLicenceUrl,
  attributionSourceUrl,
  licenceLabel,
} from "./attributionModel.js";

test("keeps the Fæ credit for the Honey photograph", () => {
  const image = { attribution_text: "Fæ", license_name: "BY-SA 3.0", license_url: "https://creativecommons.org/licenses/by-sa/3.0/" };
  assert.equal(attributionCreator(image), "Fæ");
  assert.equal(licenceLabel(image), "CC BY-SA 3.0");
  assert.equal(attributionLicenceUrl(image), "https://creativecommons.org/licenses/by-sa/3.0/");
});

test("reads creator from a filename-style Wikimedia credit without rewriting it", () => {
  const image = {
    attribution_text: "HaJunkiyada, Liat Portal for Foodie Disorder - Chickpeas.jpg, CC BY-SA 4.0, Wikimedia Commons",
    license_name: "BY-SA 4.0",
    attribution_url: "https://commons.wikimedia.org/wiki/File:Chickpeas.jpg",
  };
  assert.equal(attributionCreator(image), "HaJunkiyada");
  assert.equal(licenceLabel(image), "CC BY-SA 4.0");
  assert.equal(attributionSourceUrl(image), "https://commons.wikimedia.org/wiki/File:Chickpeas.jpg");
});

test("reads creator and version from a CC BY sentence", () => {
  const image = { attribution_text: '"Turmeric Powder" by formulatehealth is licensed under CC BY 2.0. To view a copy of this license, visit https://creativecommons.org/licenses/by/2.0/.' };
  assert.equal(attributionCreator(image), "formulatehealth");
  assert.equal(licenceLabel(image), "CC BY 2.0", "license_version is kept and no public-domain claim is invented");
});

test("reports a Public Domain Mark as such, never as CC BY", () => {
  const image = { attribution_text: '"SC 374822" by Signal Corps Archive is marked with Public Domain Mark 1.0. To view the terms, visit https://creativecommons.org/publicdomain/mark/1.0/.' };
  assert.equal(attributionCreator(image), "Signal Corps Archive");
  assert.match(licenceLabel(image), /Public Domain Mark 1.0/);
  assert.doesNotMatch(licenceLabel(image), /CC BY/);
});

test("reads gallery rows that expose rights_* columns", () => {
  const row = {
    source_type: "legacy",
    storage_key: "1bd680e3-4624-421d-9ecb-74052d4fd10a.jpg",
    rights_status: "admin_verified",
    rights_attribution_text: "Ivar Leidus, Coconuts - single and cracked open.jpg, CC BY-SA 4.0, Wikimedia Commons",
    rights_attribution_url: "https://commons.wikimedia.org/wiki/User:Iifar",
    rights_license_name: "BY-SA 4.0",
    rights_license_url: "https://creativecommons.org/licenses/by-sa/4.0/",
  };
  assert.equal(attributionCreator(row), "Ivar Leidus");
  assert.equal(licenceLabel(row), "CC BY-SA 4.0");
  assert.equal(attributionSourceUrl(row), "https://commons.wikimedia.org/wiki/User:Iifar");
  assert.equal(attributionLicenceUrl(row), "https://creativecommons.org/licenses/by-sa/4.0/");
  assert.match(attributionFullText(row), /^Ivar Leidus, Coconuts/);
});

test("falls back to stored creator and full text", () => {
  const pexels = { provider: "pexels", creator: "Ada Lens", license_name: "Pexels licence" };
  assert.equal(attributionCreator(pexels), "Ada Lens");
  assert.equal(licenceLabel(pexels), "Pexels licence");
  assert.equal(attributionFullText({ attribution_text: "Photo by Someone, CC0 1.0" }), "Photo by Someone, CC0 1.0");
  assert.equal(attributionCreator({}), "");
  assert.equal(licenceLabel({}), "");
});
