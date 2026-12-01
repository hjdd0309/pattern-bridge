import { loadConfig } from "../guardian/config.js";

// Sensitive sites (banks, hospitals, government): stored as domain + category
// only, from the moment they are collected. Classification still sees the full
// URL and title first, so the category is right; only the stored copy shrinks.
//
// The lists live in config/intervention.json → privacy and are read once.

type Rules = { domains: string[]; categories: Set<string> };
let rules: Rules | null = null;

function getRules(): Rules {
  if (!rules) {
    const p = loadConfig().privacy;
    rules = {
      domains: (p.sensitiveDomains ?? []).map((d) => d.trim().toLowerCase().replace(/^\.+/, "")).filter(Boolean),
      categories: new Set(p.sensitiveCategories ?? []),
    };
  }
  return rules;
}

/** For tests: use these lists instead of the config file. */
export function setSensitiveRules(domains: string[], categories: string[]): void {
  rules = { domains, categories: new Set(categories) };
}

export function hostOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** The host is one of the listed domains or under one ("go.kr" covers "www.hometax.go.kr"). */
export function isSensitiveHost(host: string | null | undefined): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  return getRules().domains.some((d) => h === d || h.endsWith(`.${d}`));
}

export function isSensitive(url: string | null | undefined, category: string | null | undefined): boolean {
  if (!url) return false;
  const host = hostOf(url);
  if (!host) return false; // file://, chrome:// and the like are handled elsewhere
  return isSensitiveHost(host) || (!!category && getRules().categories.has(category));
}

/** https://www.kbstar.com/quics?page=... → https://www.kbstar.com/ */
export function sensitiveUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/`;
  } catch {
    return "";
  }
}
