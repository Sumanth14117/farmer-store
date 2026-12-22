"use strict";

function replacePlaceholders(sql) {
  let output = "";
  let inSingle = false;
  let inDouble = false;
  let parameterNumber = 1;
  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];
    if (inSingle) {
      output += char;
      if (char === "'" && sql[i + 1] === "'") {
        output += sql[i + 1];
        i += 1;
      } else if (char === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      output += char;
      if (char === '"' && sql[i + 1] === '"') {
        output += sql[i + 1];
        i += 1;
      } else if (char === '"') {
        inDouble = false;
      }
      continue;
    }
    if (char === "'") {
      inSingle = true;
      output += char;
      continue;
    }
    if (char === '"') {
      inDouble = true;
      output += char;
      continue;
    }
    if (char === "?") {
      output += `$${parameterNumber}`;
      parameterNumber += 1;
      continue;
    }
    output += char;
  }
  return output;
}

function translateSqliteSqlToPostgres(sql) {
  if (typeof sql !== "string") return sql;
  const wasInsertOrIgnore = /INSERT\s+OR\s+IGNORE\b/i.test(sql);
  let translated = sql;
  translated = translated.replace(/INSERT\s+OR\s+IGNORE\s+INTO/gi, "INSERT INTO");
  translated = translated.replace(/\s+COLLATE\s+NOCASE/gi, "");
  for (const column of ["available", "auto_sold_out", "email_verified", "is_admin", "directory_consent", "pickup_enabled", "active", "is_demo"]) {
    translated = translated.replace(new RegExp(`\\b${column}\\s*=\\s*1\\b`, "gi"), `${column} = TRUE`);
    translated = translated.replace(new RegExp(`\\b${column}\\s*=\\s*0\\b`, "gi"), `${column} = FALSE`);
    translated = translated.replace(new RegExp(`\\b${column}\\s*<>\\s*1\\b`, "gi"), `${column} <> TRUE`);
    translated = translated.replace(new RegExp(`\\b${column}\\s*<>\\s*0\\b`, "gi"), `${column} <> FALSE`);
  }
  translated = translated.replace(/\bIFNULL\s*\(/gi, "COALESCE(");
  translated = translated.replace(/printf\('\/%d\/',/gi, "format('/%s/',");
  translated = translated.replace(/\binstr\s*\(/gi, "strpos(");
  translated = translated.replace(/datetime\s*\(\s*'now'\s*\)/gi, "to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD HH24:MI:SS')");
  translated = translated.replace(/date\s*\(\s*'now'\s*\)/gi, "CURRENT_DATE");
  translated = translated.replace(/\bNOT\s+LIKE\b/gi, "NOT ILIKE");
  translated = translated.replace(/\bLIKE\b/gi, "ILIKE");
  translated = replacePlaceholders(translated);
  if (wasInsertOrIgnore) {
    translated = translated.replace(/;?\s*$/, (match) => {
      return (match.includes(";") ? " ON CONFLICT DO NOTHING;" : " ON CONFLICT DO NOTHING");
    });
  }
  return translated;
}

module.exports = { translateSqliteSqlToPostgres, replacePlaceholders };