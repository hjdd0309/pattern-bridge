/**
 * Applies today's title / local-file rules to events recorded before them.
 *
 *   - window_focus: the title is removed (window titles are no longer stored,
 *     src/collector/window-monitor.ts)
 *   - browser_tab / browser_url / browser_visit with a file:// URL: the URL
 *     becomes file:///local.<ext> and the title is cleared (browser-monitor.ts)
 *   - the same events on a sensitive site (bank, hospital, government, finance
 *     category; src/collector/sensitive.ts): the URL becomes https://<domain>/
 *     and the title is cleared. Older rows that kept only the domain lose
 *     their title.
 *
 * Running it again changes nothing. Afterwards the file is VACUUMed so the old
 * text does not linger in free pages; stop the collector and guardian first.
 *
 * Usage: npm run redact-titles [-- --dry-run]
 */
import { getDb } from "../src/db/schema.js";
import { localPlaceholder } from "../src/collector/browser-monitor.js";
import { isSensitive, isSensitiveHost, sensitiveUrl } from "../src/collector/sensitive.js";

type Row = { id: number; action: string; metadata: string };

const dryRun = process.argv.includes("--dry-run");
const db = getDb();
const update = db.prepare("UPDATE user_events SET metadata = ? WHERE id = ?");
const counts = { windowTitles: 0, localFiles: 0, sensitive: 0 };

const rows = db.prepare(`
  SELECT id, action, metadata FROM user_events
  WHERE (action = 'window_focus' AND json_extract(metadata, '$.title') IS NOT NULL)
     OR (action IN ('browser_tab', 'browser_url', 'browser_visit') AND json_extract(metadata, '$.url') LIKE 'file:%')
`).all() as Row[];

// Sensitive sites: checked in code (domain list + category), not in SQL.
const browserRows = db.prepare(`
  SELECT id, action, metadata FROM user_events
  WHERE action IN ('browser_tab', 'browser_url', 'browser_visit')
    AND json_extract(metadata, '$.url') IS NOT NULL
    AND json_extract(metadata, '$.url') NOT LIKE 'file:%'
`).all() as Row[];

db.transaction(() => {
  for (const row of browserRows) {
    const m = JSON.parse(row.metadata) as Record<string, unknown>;
    const url = String(m["url"]);
    const category = typeof m["category"] === "string" ? m["category"] : null;
    // Old rows may hold a bare domain ("www.kbstar.com") instead of a URL.
    const bare = !url.includes("://");
    const sensitive = bare ? isSensitiveHost(url) || isSensitive(`https://${url}/`, category) : isSensitive(url, category);
    if (!sensitive) continue;
    const reduced = bare ? url : sensitiveUrl(url);
    if (reduced === url && !m["title"]) continue;
    m["url"] = reduced;
    if (m["title"] !== undefined) m["title"] = "";
    counts.sensitive++;
    if (!dryRun) update.run(JSON.stringify(m), row.id);
  }
})();

db.transaction(() => {
  for (const row of rows) {
    const m = JSON.parse(row.metadata) as Record<string, unknown>;
    if (row.action === "window_focus") {
      delete m["title"];
      counts.windowTitles++;
    } else {
      const url = String(m["url"]);
      const placeholder = localPlaceholder(url);
      if (url === placeholder && !m["title"]) continue;
      m["url"] = placeholder;
      m["title"] = "";
      counts.localFiles++;
    }
    if (!dryRun) update.run(JSON.stringify(m), row.id);
  }
})();

console.log(`${dryRun ? "[dry-run] would change" : "changed"}: window titles ${counts.windowTitles}, local file URLs ${counts.localFiles}, sensitive sites ${counts.sensitive}`);

if (!dryRun && counts.windowTitles + counts.localFiles + counts.sensitive > 0) {
  try {
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.exec("VACUUM");
    console.log("vacuumed");
  } catch (err) {
    console.warn(`VACUUM skipped (${err instanceof Error ? err.message : String(err)}); stop the collector and guardian, then run again`);
  }
}
