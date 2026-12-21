/**
 * Lightweight HTML/meta/JSON-LD metadata parsing helpers for `web:links`.
 */

export interface LinkMetadata {
  title?: string;
  description?: string;
  siteName?: string;
  author?: string;
  publishedTime?: string;
  type?: string;
  image?: string;
  favicon?: string;
  canonicalUrl?: string;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '-',
  hellip: '...',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

export function cleanText(value: string | undefined, maxLen: number): string | undefined {
  if (!value) return undefined;
  const cleaned = decodeEntities(value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function resolveMaybeRelative(raw: string | undefined, baseUrl?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = decodeEntities(raw).trim();
  if (!trimmed) return undefined;
  try {
    const resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined;
    return resolved.toString();
  } catch {
    return undefined;
  }
}

function parseTagAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (const m of tag.matchAll(attrRegex)) {
    const key = m[1].toLowerCase();
    attrs[key] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

function extractJsonLdAuthor(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (!raw || typeof raw !== 'object') return undefined;
  const auth = Array.isArray(raw) ? raw[0] : raw;
  const name = auth && typeof (auth as Record<string, unknown>).name === 'string'
    ? ((auth as Record<string, unknown>).name as string)
    : undefined;
  return name;
}

function extractJsonLdImage(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (!raw || typeof raw !== 'object') return undefined;
  const url = (raw as Record<string, unknown>).url;
  return typeof url === 'string' ? url : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string') return v;
  }
  return undefined;
}

function applyJsonLdItem(out: Partial<LinkMetadata>, item: unknown): void {
  if (!item || typeof item !== 'object') return;
  const rec = item as Record<string, unknown>;
  out.title ??= firstString(rec.headline, rec.name);
  out.description ??= firstString(rec.description);
  out.publishedTime ??= firstString(rec.datePublished);
  out.type ??= firstString(rec['@type']);
  out.author ??= extractJsonLdAuthor(rec.author);
  out.image ??= extractJsonLdImage(rec.image);
}

function extractJsonLdItems(raw: string): unknown[] {
  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.['@graph'])) return parsed['@graph'];
  return [parsed];
}

/** Extracts lightweight structured fields from JSON-LD `<script type="application/ld+json">` blocks. */
export function extractJsonLdMetadata(html: string): Partial<LinkMetadata> {
  const out: Partial<LinkMetadata> = {};
  const scriptRegex = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

  for (const match of html.matchAll(scriptRegex)) {
    const raw = match[1]?.trim();
    if (!raw || raw.length > 64 * 1024) continue;
    try {
      for (const item of extractJsonLdItems(raw)) applyJsonLdItem(out, item);
    } catch {
      // Ignore invalid JSON-LD blocks
    }
  }
  return out;
}

function collectMetaMaps(html: string): {
  og: Record<string, string>;
  twitter: Record<string, string>;
  metaName: Record<string, string>;
} {
  const og: Record<string, string> = {};
  const twitter: Record<string, string> = {};
  const metaName: Record<string, string> = {};

  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseTagAttrs(m[0]);
    const content = attrs.content;
    if (!content) continue;
    const prop = (attrs.property ?? '').toLowerCase();
    const name = (attrs.name ?? '').toLowerCase();

    if (prop.startsWith('og:')) og[prop.slice(3)] ??= content;
    else if (prop.startsWith('article:')) og[prop] ??= content;

    if (name.startsWith('twitter:')) twitter[name.slice(8)] ??= content;
    else if (prop.startsWith('twitter:')) twitter[prop.slice(8)] ??= content;

    if (name) metaName[name] ??= content;
  }
  return { og, twitter, metaName };
}

function collectLinkHrefs(html: string): { canonicalRaw?: string; faviconRaw?: string } {
  let canonicalRaw: string | undefined;
  let faviconRaw: string | undefined;
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = parseTagAttrs(m[0]);
    const rel = (attrs.rel ?? '').toLowerCase();
    const href = attrs.href;
    if (!href) continue;
    if (!canonicalRaw && rel.split(/\s+/).includes('canonical')) canonicalRaw = href;
    if (!faviconRaw && (rel.includes('icon') || rel === 'shortcut icon')) faviconRaw = href;
  }
  return { canonicalRaw, faviconRaw };
}

/**
 * Extracts Open Graph, Twitter Card, standard HTML meta/title/link tags, and JSON-LD
 * from an HTML document. Resolves relative image/favicon/canonical URLs against `baseUrl`.
 */
export function parseLinkMetadata(html: string, baseUrl?: string): LinkMetadata {
  const { og, twitter, metaName } = collectMetaMaps(html);
  const { canonicalRaw, faviconRaw } = collectLinkHrefs(html);
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const jsonLd = extractJsonLdMetadata(html);

  const meta: LinkMetadata = {
    title: cleanText(og.title ?? twitter.title ?? jsonLd.title ?? titleTag, 300),
    description: cleanText(og.description ?? twitter.description ?? metaName.description ?? jsonLd.description, 600),
    siteName: cleanText(og.site_name ?? metaName['application-name'], 120),
    author: cleanText(metaName.author ?? og['article:author'] ?? jsonLd.author, 120),
    publishedTime: cleanText(og['article:published_time'] ?? jsonLd.publishedTime, 64),
    type: cleanText(og.type ?? jsonLd.type, 64),
    image: resolveMaybeRelative(og.image ?? twitter.image ?? jsonLd.image, baseUrl),
    favicon: resolveMaybeRelative(faviconRaw, baseUrl),
    canonicalUrl: resolveMaybeRelative(canonicalRaw ?? og.url, baseUrl),
  };

  const compact: LinkMetadata = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v !== undefined) (compact as Record<string, string>)[k] = v;
  }
  return compact;
}
