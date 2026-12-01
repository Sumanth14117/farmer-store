const sqlite = require("sqlite3").verbose();
const path = require("path");
const db = new sqlite.Database("./db.sqlite");

const updates = [
  { id: 1, file: "tomatoes.svg" },
  { id: 2, file: "tomatoes.svg" },
  { id: 3, file: "chilli.svg" },
  { id: 4, file: "mango.svg" },
  { id: 5, file: "banana.svg" },
  { id: 6, file: "onion.svg" },
  { id: 7, file: "potato.svg" },
  { id: 8, file: "rice.svg" },
  { id: 9, file: "brown_rice.svg" },
  { id: 10, file: "spade.svg" },
  { id: 11, file: "axe.svg" },
  { id: 12, file: "npk_fertilizer.svg" },
  { id: 13, file: "organicfertilizer.svg" },
  { id: 14, file: "hoe.svg" }
];

updates.forEach((u) => {
  const localPath = `/images/${u.file}`;
  db.run(
    `UPDATE products SET image=? WHERE id=?`,
    [localPath, u.id],
    (err) => {
      if (err) {
        console.log("❌ Error updating id:", u.id, err);
      } else {
        console.log(`✅ Updated id=${u.id} -> ${localPath}`);
      }
    }
  );
});

db.close();
