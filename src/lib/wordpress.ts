// src/lib/wordpress.ts
// Headless WordPress REST client.
// Editable pages: `rolunk` (bio), `kontakt` (contact), `fohir` (home title + link).

import { after } from "next/server";
import { cache } from "react";

const DEFAULT_WORDPRESS_URL = "https://admin.galaxisok.hu";

type WpRendered = {
  rendered: string;
  protected?: boolean;
};

type WpMediaSize = {
  source_url?: string;
  width?: number;
  height?: number;
};

type WpMedia = {
  source_url: string;
  alt_text?: string;
  media_details?: {
    width?: number;
    height?: number;
    sizes?: Record<string, WpMediaSize>;
  };
};

type WpAuthor = {
  id: number;
  name: string;
  slug: string;
  avatar_urls?: Record<string, string>;
};

type WpTerm = {
  id: number;
  name: string;
  slug: string;
  taxonomy: string;
  count?: number;
};

type WpYoast = {
  title?: string;
  description?: string;
  og_image?: { url?: string }[];
};

type WpPost = {
  id: number;
  date: string;
  modified: string;
  slug: string;
  link: string;
  title: WpRendered;
  excerpt: WpRendered;
  content: WpRendered;
  featured_media: number;
  categories?: number[];
  // Approved comment count, added by the galaxisok-headless plugin.
  comment_count?: number;
  yoast_head_json?: WpYoast;
  meta?: {
    fohir_url?: string;
    helyszin?: string;
    varos?: string;
    idopont?: string;
    jegy_url?: string;
    komment?: string;
  };
  _embedded?: {
    author?: WpAuthor[];
    "wp:featuredmedia"?: WpMedia[];
    "wp:term"?: WpTerm[][];
  };
};

type WpConcert = WpPost & {
  meta?: {
    helyszin?: string;
    varos?: string;
    idopont?: string;
    jegy_url?: string;
    komment?: string;
  };
};

export type BlogAuthor = {
  id: number;
  name: string;
  slug: string;
  avatar: string | null;
};

export type BlogCategory = {
  id: number;
  name: string;
  slug: string;
  count: number;
};

export type BlogPost = {
  id: number;
  slug: string;
  title: string;
  excerpt: string;
  content: string;
  date: string;
  author: BlogAuthor | null;
  categories: BlogCategory[];
  seoTitle?: string;
  seoDescription?: string;
  // null when the WordPress plugin does not report it; see getCommentCounts.
  commentCount: number | null;
  image: {
    src: string;
    alt: string;
    width: number;
    height: number;
  } | null;
};

export type Concert = {
  id: number;
  slug: string;
  title: string;
  description: string;
  venue: string;
  city: string;
  startsAt: string | null;
  ticketUrl: string | null;
};

export type GalleryImage = {
  id: number;
  title: string;
  src: string;
  alt: string;
  width: number;
  height: number;
};

export type FeaturedNews = {
  title: string;
  href: string;
  linkLabel: string;
} | null;

export type WpEditablePage = {
  title: string;
  html: string;
  image: GalleryImage | null;
};

const WP_FETCH_ATTEMPTS = 5;
const WP_ATTEMPT_TIMEOUT_MS = 12_000;
// All attempts of one request together; a hung WordPress gives up after this.
const WP_REQUEST_BUDGET_MS = 20_000;
// A saved answer younger than this is served without asking WordPress.
const WP_FRESH_MS = 60_000;
const SNAPSHOT_TIMEOUT_MS = 2_000;
const SNAPSHOT_TTL_SECONDS = 60 * 60 * 24 * 30;
// A slower answer is not waited for when a saved one can stand in.
const SNAPSHOT_AFTER_MS = 4_000;
// After WordPress fails a call, the saved answer goes out for this long
// without asking again, so an outage slows one visitor, not every one.
const WP_RETRY_AFTER_MS = 30_000;

class WpUnavailable extends Error {
  constructor(path: string) {
    super(`WordPress did not answer ${path}`);
  }
}

type SnapshotStore = {
  url: string;
  token: string;
};

type Snapshot<Result> = {
  savedAt: number;
  value: Result;
};

// The last answer of every call is kept in Upstash Redis, which is the only
// cache. Next's data cache is not used: Vercel evicts its entries on a quiet
// site, and its background refresh is cut off when the function freezes
// after a streamed response, so a stale entry was never replaced.
function snapshotStore(): SnapshotStore | null {
  const url = (
    process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL
  )?.trim();
  const token = (
    process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN
  )?.trim();
  if (!url || !token) {
    return null;
  }

  return { url: url.replace(/\/$/, ""), token };
}

async function redisRequest(
  store: SnapshotStore,
  path: string,
  body: unknown,
): Promise<unknown> {
  const response = await fetch(`${store.url}${path}`, {
    method: "POST",
    cache: "no-store",
    signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS),
    headers: { Authorization: `Bearer ${store.token}` },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`Snapshot store answered ${response.status}`);
  }

  return response.json();
}

async function redisCommand(
  store: SnapshotStore,
  command: string[],
): Promise<unknown> {
  const payload = (await redisRequest(store, "", command)) as { result?: unknown };
  return payload.result ?? null;
}

// Preview builds may map posts differently, so each environment keeps its own.
function snapshotPrefix(): string {
  return `galaxisok:wp:${process.env.VERCEL_ENV || "development"}`;
}

function snapshotKey(key: string, args: unknown[]): string {
  return `${snapshotPrefix()}:${key}:${JSON.stringify(args)}`;
}

// Set by the revalidate webhook; answers saved before it count as stale.
function changedAtKey(): string {
  return `${snapshotPrefix()}:changed-at`;
}

async function saveSnapshots(entries: [key: string, value: unknown][]): Promise<void> {
  const store = snapshotStore();
  if (!store || entries.length === 0) {
    return;
  }

  const savedAt = Date.now();
  const commands = entries.map(([key, value]) => [
    "SET",
    key,
    JSON.stringify({ savedAt, value }),
    "EX",
    String(SNAPSHOT_TTL_SECONDS),
  ]);

  try {
    const replies = (await redisRequest(store, "/pipeline", commands)) as {
      error?: string;
    }[];
    const failed = replies.find((reply) => reply.error);
    if (failed) {
      throw new Error(failed.error);
    }
  } catch (error) {
    const keys = entries.map(([key]) => key).join(", ");
    console.error(`Could not save the WordPress snapshots ${keys}`, error);
  }
}

// Snapshots saved before timestamps were added hold the bare value; they
// only stand in while WordPress is down or slow.
function readSnapshot<Result>(parsed: unknown): Snapshot<Result> | null {
  if (parsed === null) {
    return null;
  }
  if (
    typeof parsed === "object" &&
    "savedAt" in parsed &&
    "value" in parsed &&
    typeof parsed.savedAt === "number"
  ) {
    return parsed as Snapshot<Result>;
  }
  return { savedAt: 0, value: parsed as Result };
}

async function loadSnapshot<Result>(
  key: string,
): Promise<{ value: Result; fresh: boolean } | null> {
  const store = snapshotStore();
  if (!store) {
    return null;
  }

  try {
    const reply = await redisCommand(store, ["MGET", key, changedAtKey()]);
    const [body, changedAt] = Array.isArray(reply) ? reply : [];
    if (typeof body !== "string") {
      return null;
    }

    const snapshot = readSnapshot<Result>(JSON.parse(body));
    if (!snapshot) {
      return null;
    }
    return {
      value: snapshot.value,
      fresh:
        Date.now() - snapshot.savedAt < WP_FRESH_MS &&
        snapshot.savedAt > Number(changedAt ?? 0),
    };
  } catch (error) {
    console.error(`Could not read the WordPress snapshot ${key}`, error);
    return null;
  }
}

// Called by the revalidate webhook after a WordPress edit, so the next
// request asks WordPress instead of serving a saved answer.
export async function markWordPressChanged(): Promise<void> {
  const store = snapshotStore();
  if (store) {
    await redisCommand(store, ["SET", changedAtKey(), String(Date.now())]);
  }
}

// Keeps the function alive until the task ends, even after the response.
function finishAfterResponse(task: Promise<unknown>): void {
  try {
    after(task);
  } catch {
    // Outside a request there is no response to outlive.
  }
}

const SLOW = Symbol("slow");

function slowAfter(ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<typeof SLOW>((resolve) => {
    timer = setTimeout(() => resolve(SLOW), ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

// Per saved answer: when this instance may ask WordPress for it again.
const retryAt = new Map<string, number>();

// Serves WordPress answers from the snapshot store. A saved answer younger
// than WP_FRESH_MS goes out as is; an older one is asked from WordPress
// first. When WordPress is down or slower than SNAPSHOT_AFTER_MS, the saved
// answer stands in, and `offline` covers a call that has never succeeded.
// Calls are shared within one request, so metadata and page ask only once.
function cacheWp<Args extends unknown[], Result>(
  key: string,
  fn: (...args: Args) => Promise<Result>,
  offline?: (...args: NoInfer<Args>) => NoInfer<Result> | Promise<NoInfer<Result>>,
) {
  const refresh = async (...args: Args): Promise<Result> => {
    const result = await fn(...args);
    await saveSnapshots([[snapshotKey(key, args), result]]);
    return result;
  };

  return cache(async (...args: Args): Promise<Result> => {
    const savedKey = snapshotKey(key, args);
    const saved = await loadSnapshot<Result>(savedKey);
    if (saved && (saved.fresh || Date.now() < (retryAt.get(savedKey) ?? 0))) {
      return saved.value;
    }

    const attempt = refresh(...args);
    // The attempt may outlive the response; its failure must not go unhandled.
    attempt.then(
      () => retryAt.delete(savedKey),
      (error) => {
        if (saved && error instanceof WpUnavailable) {
          retryAt.set(savedKey, Date.now() + WP_RETRY_AFTER_MS);
        }
      },
    );

    try {
      if (!saved) {
        return await attempt;
      }

      const timer = slowAfter(SNAPSHOT_AFTER_MS);
      const first = await Promise.race([attempt, timer.promise]).finally(
        timer.cancel,
      );
      if (first !== SLOW) {
        return first;
      }

      // The attempt still saves its answer for the next visitor.
      finishAfterResponse(attempt);
      console.warn(`WordPress is slow; serving the saved ${key}`);
      return saved.value;
    } catch (error) {
      if (!(error instanceof WpUnavailable)) {
        throw error;
      }
      if (saved) {
        console.warn(`WordPress is unavailable; serving the saved ${key}`);
        return saved.value;
      }
      if (offline) {
        return offline(...args);
      }
      throw error;
    }
  });
}

function wordpressUrl(): string {
  // An empty value is set in production, and ?? would keep it.
  const raw = process.env.WORDPRESS_URL?.trim();
  return (raw || DEFAULT_WORDPRESS_URL).replace(/\/$/, "");
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function decodeEntities(value: string): string {
  const character = (code: number) =>
    code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";

  return value
    .replace(/&#(\d+);/g, (_, code: string) => character(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) =>
      character(Number.parseInt(code, 16)),
    )
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

export function stripHtml(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

export function sanitizeWpHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
}

function mapImage(media: WpMedia | undefined, fallbackAlt: string) {
  if (!media?.source_url) {
    return null;
  }

  // The original upload can be a multi-megabyte PNG. The hero only needs the large rendition.
  const sizes = media.media_details?.sizes;
  const sized =
    sizes?.large?.source_url && (sizes.large.width ?? 0) >= 800
      ? sizes.large
      : sizes?.medium_large?.source_url
        ? sizes.medium_large
        : null;

  return {
    src: sized?.source_url || media.source_url,
    alt: media.alt_text || fallbackAlt,
    width: sized?.width || media.media_details?.width || 1600,
    height: sized?.height || media.media_details?.height || 900,
  };
}

function mapAuthor(author: WpAuthor | undefined): BlogAuthor | null {
  if (!author) {
    return null;
  }

  const avatar =
    author.avatar_urls?.["96"] ??
    author.avatar_urls?.["48"] ??
    Object.values(author.avatar_urls ?? {})[0] ??
    null;

  return {
    id: author.id,
    name: author.name,
    slug: author.slug,
    avatar,
  };
}

function mapCategories(post: WpPost): BlogCategory[] {
  const groups = post._embedded?.["wp:term"] ?? [];
  return groups
    .flat()
    .filter((term) => term.taxonomy === "category" && term.slug !== "uncategorized")
    .map((term) => ({
      id: term.id,
      name: decodeEntities(term.name),
      slug: term.slug,
      count: term.count ?? 0,
    }));
}

// Blog list lead: the first non-empty paragraph, with a plain-text fallback.
function firstParagraphText(html: string): string {
  const pattern = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;

  for (const match of html.matchAll(pattern)) {
    const text = stripHtml(match[1] ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (text) {
      return text;
    }
  }

  return "";
}

function listingLead(post: WpPost): string {
  return (
    firstParagraphText(post.content?.rendered ?? "") ||
    firstParagraphText(post.excerpt?.rendered ?? "") ||
    stripHtml(post.excerpt?.rendered ?? "")
  );
}

function mapPost(post: WpPost): BlogPost {
  const title = decodeEntities(stripHtml(post.title.rendered));
  const media = post._embedded?.["wp:featuredmedia"]?.[0];

  return {
    id: post.id,
    slug: post.slug,
    title,
    excerpt: listingLead(post),
    content: sanitizeWpHtml(post.content.rendered),
    date: post.date,
    author: mapAuthor(post._embedded?.author?.[0]),
    categories: mapCategories(post),
    seoTitle: post.yoast_head_json?.title
      ? decodeEntities(stripHtml(post.yoast_head_json.title))
      : undefined,
    seoDescription: post.yoast_head_json?.description
      ? decodeEntities(stripHtml(post.yoast_head_json.description))
      : undefined,
    commentCount:
      typeof post.comment_count === "number" ? post.comment_count : null,
    image: mapImage(media, title),
  };
}

// Throws WpUnavailable when no attempt gets an answer within the budget, so a
// dead WordPress is not mistaken for an empty list.
async function wpRequest(path: string): Promise<Response> {
  const url = `${wordpressUrl()}${path}`;
  const slugLookup = /[?&]slug=/.test(path);
  const emptyRetries = slugLookup ? 2 : WP_FETCH_ATTEMPTS - 1;
  const deadline = Date.now() + WP_REQUEST_BUDGET_MS;

  for (let attempt = 0; attempt < WP_FETCH_ATTEMPTS; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }

    try {
      const response = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.timeout(Math.min(WP_ATTEMPT_TIMEOUT_MS, remaining)),
        headers: {
          Accept: "application/json",
          "User-Agent": "Galaxisok/1.0",
        },
      });

      if (response.ok) {
        const payload = await response
          .clone()
          .json()
          .catch(() => null);
        const emptyList = Array.isArray(payload) && payload.length === 0;
        // Cold WordPress can answer 200 [] on the first hit, even for a real slug.
        if (emptyList && attempt < emptyRetries) {
          await sleep(450 * (attempt + 1));
          continue;
        }
        return response;
      }
    } catch {
      // The first WordPress hit is often cold; retry instead of caching empty.
    }

    if (attempt < WP_FETCH_ATTEMPTS - 1) {
      await sleep(450 * (attempt + 1));
    }
  }

  throw new WpUnavailable(path);
}

async function wpFetch<T>(path: string): Promise<T> {
  const response = await wpRequest(path);
  return (await response.json()) as T;
}

async function getCategoriesFresh(): Promise<BlogCategory[]> {
  const terms = await wpFetch<WpTerm[]>(
    "/wp-json/wp/v2/categories?per_page=50&hide_empty=true",
  );

  return terms
    .filter((term) => term.slug !== "uncategorized")
    .map((term) => ({
      id: term.id,
      name: decodeEntities(term.name),
      slug: term.slug,
      count: term.count ?? 0,
    }));
}

export const getCategories = cacheWp("wp-categories", getCategoriesFresh, () => []);

export const BLOG_PAGE_SIZE = 20;

export type BlogPostPage = {
  posts: BlogPost[];
  page: number;
  total: number;
  totalPages: number;
};

async function categoryQuery(categorySlug?: string): Promise<string | null> {
  if (!categorySlug) {
    return "";
  }

  const categories = await getCategories();
  const match = categories.find((category) => category.slug === categorySlug);
  if (!match) {
    return null;
  }

  return `&categories=${match.id}`;
}

const POST_CACHE_KEY = "wp-post-slug-v2";

// Every post a list brings is also saved under its own slug, so a post nobody
// has opened yet still has a snapshot when WordPress goes down.
function savePostSnapshots(posts: BlogPost[]): Promise<void> {
  return saveSnapshots(
    posts.map((post) => [snapshotKey(POST_CACHE_KEY, [post.slug]), post]),
  );
}

async function getPostsFresh(categorySlug?: string): Promise<BlogPost[]> {
  const extra = await categoryQuery(categorySlug);
  if (extra === null) {
    return [];
  }

  const rows = await wpFetch<WpPost[]>(
    `/wp-json/wp/v2/posts?_embed=1&per_page=100&status=publish${extra}`,
  );

  const posts = rows.map(mapPost);
  await savePostSnapshots(posts);
  return posts;
}

export const getPosts = cacheWp("wp-posts", getPostsFresh, () => []);

async function getPostsPageFresh(
  categorySlug?: string,
  page = 1,
): Promise<BlogPostPage> {
  const extra = await categoryQuery(categorySlug);
  const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;

  if (extra === null) {
    return { posts: [], page: 1, total: 0, totalPages: 0 };
  }

  const response = await wpRequest(
    `/wp-json/wp/v2/posts?_embed=1&per_page=${BLOG_PAGE_SIZE}&page=${safePage}&status=publish${extra}`,
  );

  const rows = (await response.json()) as WpPost[];
  const total = Number(response.headers.get("X-WP-Total") ?? rows.length);
  const totalPages = Number(
    response.headers.get("X-WP-TotalPages") ??
      Math.max(1, Math.ceil(total / BLOG_PAGE_SIZE)),
  );
  const posts = rows.map(mapPost);
  await savePostSnapshots(posts);

  return {
    posts,
    page: safePage,
    total,
    totalPages,
  };
}

export const getPostsPage = cacheWp("wp-posts-page", getPostsPageFresh, () => ({
  posts: [],
  page: 1,
  total: 0,
  totalPages: 0,
}));

async function getPostBySlugFresh(slug: string): Promise<BlogPost | null> {
  const posts = await wpFetch<WpPost[]>(
    `/wp-json/wp/v2/posts?_embed=1&slug=${encodeURIComponent(slug)}&status=publish`,
  );

  if (posts[0]) {
    return mapPost(posts[0]);
  }

  // Cold WordPress can answer [] for a real slug; the full list may still have it.
  const listed = await getPosts();
  return listed.find((post) => post.slug === slug) ?? null;
}

// Offline, the post can still come from the saved blog list. Without it the
// blog error page offers a retry instead of a 404.
export const getPostBySlug = cacheWp(
  POST_CACHE_KEY,
  getPostBySlugFresh,
  async (slug) => {
    const match = (await getPosts()).find((post) => post.slug === slug);
    if (!match) {
      throw new WpUnavailable(`/blog/${slug}`);
    }
    return match;
  },
);

function firstHref(html: string): string | null {
  const tagged = html.match(/href=["']([^"']+)["']/i);
  if (tagged?.[1]) {
    return decodeEntities(tagged[1]).trim();
  }

  const plain = stripHtml(html).match(/https?:\/\/[^\s<>"']+/i);
  if (plain?.[0]) {
    return plain[0].replace(/[).,;]+$/, "");
  }

  const relative = stripHtml(html).match(/^\/[^\s]+/);
  return relative?.[0] ?? null;
}

function firstLink(html: string): { href: string; label: string } | null {
  const tagged = html.match(
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i,
  );
  if (tagged?.[1]) {
    return {
      href: decodeEntities(tagged[1]).trim(),
      label: stripHtml(tagged[2]).trim(),
    };
  }

  const href = firstHref(html);
  if (!href) {
    return null;
  }

  return { href, label: "" };
}

async function getPageBySlugFresh(slug: string): Promise<WpEditablePage | null> {
  const pages = await wpFetch<WpPost[]>(
    `/wp-json/wp/v2/pages?slug=${encodeURIComponent(slug)}&_embed=1&status=publish`,
  );
  const page = pages[0];
  if (!page) {
    return null;
  }

  const title = decodeEntities(stripHtml(page.title.rendered));
  const mapped = mapImage(page._embedded?.["wp:featuredmedia"]?.[0], title);

  return {
    title,
    html: sanitizeWpHtml(page.content.rendered || ""),
    image: mapped
      ? {
          id: page.id,
          title,
          ...mapped,
        }
      : null,
  };
}

export const getPageBySlug = cacheWp("wp-page-slug", getPageBySlugFresh, () => null);

function clipHeadline(text: string, max = 200): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= max) {
    return compact;
  }
  return `${compact.slice(0, max - 1).replace(/\s+\S*$/, "")}…`;
}

function firstSentences(text: string, count = 2): string {
  const parts: string[] = [];
  let rest = text.trim();
  for (let i = 0; i < count && rest; i += 1) {
    const match = rest.match(/^[^.!?]+[.!?]?/);
    if (!match) {
      break;
    }
    parts.push(match[0].trim());
    rest = rest.slice(match[0].length).trim();
  }
  return parts.join(" ");
}

function featuredNewsFromHomePage(page: WpPost): FeaturedNews {
  const overlay = stripHtml(page.content.rendered || "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!overlay || overlay.toLowerCase() === "főhír") {
    return null;
  }

  const href =
    page.meta?.fohir_url?.trim() ||
    firstLink(page.content.rendered)?.href ||
    firstLink(page.excerpt.rendered)?.href;
  if (!href) {
    return null;
  }

  return {
    title: clipHeadline(overlay, 280),
    href,
    linkLabel: "Lejátszás",
  };
}

function featuredNewsFrom(
  post: WpPost,
  fallbackHref: string | null,
): FeaturedNews {
  const title = decodeEntities(stripHtml(post.title.rendered));
  if (!title) {
    return null;
  }

  const link =
    firstLink(post.content.rendered) ?? firstLink(post.excerpt.rendered);
  const href = link?.href || fallbackHref;
  if (!href) {
    return null;
  }

  const excerpt = stripHtml(post.excerpt.rendered || "").replace(/\s+/g, " ").trim();
  const content = stripHtml(post.content.rendered || "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const extra = [excerpt, content].sort((a, b) => b.length - a.length)[0] ?? "";
  const rest = extra.startsWith(title)
    ? extra.slice(title.length).replace(/^[.\s—–-]+/, "")
    : extra;
  const headline =
    rest && rest !== title && rest.length >= 12
      ? `${title}. ${firstSentences(rest, 2)}`
      : title;

  return {
    title: clipHeadline(headline),
    href,
    linkLabel: link?.label || "Lejátszás",
  };
}

async function getFeaturedNewsFresh(): Promise<FeaturedNews> {
  const pages = await wpFetch<WpPost[]>(
    "/wp-json/wp/v2/pages?slug=fohir&status=publish",
  );
  if (pages[0]) {
    return featuredNewsFromHomePage(pages[0]);
  }

  const named = await wpFetch<WpPost[]>(
    "/wp-json/wp/v2/posts?slug=fohir&status=publish",
  );
  if (named[0]) {
    return featuredNewsFrom(named[0], `/blog/${named[0].slug}`);
  }

  return null;
}

export const getFeaturedNews = cacheWp(
  "wp-featured-news-v4",
  getFeaturedNewsFresh,
  () => null,
);

function splitVenueCity(
  helyszin: string,
  cityMeta?: string,
): { venue: string; city: string } {
  const city = cityMeta?.trim() ?? "";
  const raw = helyszin.trim();
  if (city) {
    return { venue: raw, city };
  }

  const comma = raw.lastIndexOf(",");
  if (comma > 0) {
    return {
      venue: raw.slice(0, comma).trim(),
      city: raw.slice(comma + 1).trim(),
    };
  }

  return { venue: raw, city: "" };
}

async function getConcertsFresh(): Promise<Concert[]> {
  const rows = await wpFetch<WpConcert[]>(
    "/wp-json/wp/v2/koncertek?per_page=50&status=publish",
  );

  return rows
    .map((row) => {
      const startsAt = row.meta?.idopont?.trim() || null;
      const title = decodeEntities(stripHtml(row.title.rendered));
      const { venue, city } = splitVenueCity(
        row.meta?.helyszin?.trim() || title,
        row.meta?.varos,
      );
      const comment =
        row.meta?.komment?.trim() ||
        stripHtml(row.content.rendered || row.excerpt.rendered);

      return {
        id: row.id,
        slug: row.slug,
        title,
        description: comment,
        venue: venue || title,
        city,
        startsAt,
        ticketUrl: row.meta?.jegy_url?.trim() || null,
      };
    })
    .sort((a, b) => {
      const aTime = a.startsAt ? new Date(a.startsAt).getTime() : Number.MAX_SAFE_INTEGER;
      const bTime = b.startsAt ? new Date(b.startsAt).getTime() : Number.MAX_SAFE_INTEGER;
      return aTime - bTime;
    });
}

export const getConcerts = cacheWp("wp-concerts", getConcertsFresh, () => []);

function mapGalleryRow(row: WpPost): GalleryImage[] {
  const title = decodeEntities(stripHtml(row.title.rendered));
  const image = mapImage(row._embedded?.["wp:featuredmedia"]?.[0], title);
  if (!image) {
    return [];
  }

  return [
    {
      id: row.id,
      title,
      ...image,
    },
  ];
}

function mapGalleryMedia(media: WpMedia & { id?: number; title?: WpRendered }): GalleryImage[] {
  const title = media.title?.rendered
    ? decodeEntities(stripHtml(media.title.rendered))
    : "Galaxisok";
  const image = mapImage(media, title);
  if (!image || (image.width > 0 && image.width < 400)) {
    return [];
  }

  return [
    {
      id: media.id ?? 0,
      title,
      ...image,
    },
  ];
}

async function getGalleryImagesFresh(): Promise<GalleryImage[]> {
  const rows = await wpFetch<WpPost[]>(
    "/wp-json/wp/v2/galeria?_embed=1&per_page=40&status=publish",
  );
  const fromCpt = rows.flatMap(mapGalleryRow);

  if (fromCpt.length > 0) {
    return fromCpt;
  }

  const media = await wpFetch<(WpMedia & { id?: number; title?: WpRendered })[]>(
    "/wp-json/wp/v2/media?per_page=40&media_type=image",
  );

  return media.flatMap(mapGalleryMedia);
}

export const getGalleryImages = cacheWp("wp-gallery", getGalleryImagesFresh, () => []);

export function formatHuDate(isoDate: string): string {
  return new Intl.DateTimeFormat("hu-HU", {
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(new Date(isoDate));
}

export function formatHuNumericDate(isoDate: string): string {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) {
    return isoDate;
  }

  return new Intl.DateTimeFormat("hu-HU", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "Europe/Budapest",
  }).format(date);
}

const HU_MONTHS = [
  "január",
  "február",
  "március",
  "április",
  "május",
  "június",
  "július",
  "augusztus",
  "szeptember",
  "október",
  "november",
  "december",
] as const;

export function formatTourDate(value: string): string | null {
  const naive = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (naive) {
    const [, year, month, day] = naive;
    const monthName = HU_MONTHS[Number(month) - 1];
    if (!monthName) {
      return null;
    }
    return `${year}. ${monthName} ${Number(day)}.`;
  }

  const parts = formatHuDateTimeParts(value);
  if (!parts) {
    return null;
  }

  return `${parts.year} ${parts.day}`.replace(/\s+/g, " ").trim();
}

export type HuDateTimeParts = {
  year: string;
  day: string;
  time: string;
};

export function formatHuDateTimeParts(value: string): HuDateTimeParts | null {
  const naive = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (naive) {
    const [, year, month, day, hour, minute] = naive;
    const monthName = HU_MONTHS[Number(month) - 1];
    if (!monthName) {
      return null;
    }
    return {
      year: `${year}.`,
      day: `${monthName} ${Number(day)}.`,
      time: `${hour}:${minute}`,
    };
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const monthIndex = Number(
    new Intl.DateTimeFormat("en-US", {
      month: "numeric",
      timeZone: "Europe/Budapest",
    }).format(date),
  );
  const monthName = HU_MONTHS[monthIndex - 1];
  if (!monthName) {
    return null;
  }

  const day = new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    timeZone: "Europe/Budapest",
  }).format(date);
  const time = new Intl.DateTimeFormat("hu-HU", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Europe/Budapest",
  }).format(date);

  return {
    year: `${new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      timeZone: "Europe/Budapest",
    }).format(date)}.`,
    day: `${monthName} ${day}.`,
    time,
  };
}

export function formatHuDateTime(value: string): string {
  const parts = formatHuDateTimeParts(value);
  if (parts) {
    return `${parts.year} ${parts.day} ${parts.time}`;
  }
  return value.replace("T", " ");
}
