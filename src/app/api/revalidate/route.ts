// src/app/api/revalidate/route.ts
// WordPress webhook target. A matching secret refreshes the cached blog.

import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";

import { markWordPressChanged } from "@/lib/wordpress";

function isAuthorized(request: Request): boolean {
  const secret = process.env.WORDPRESS_REVALIDATE_SECRET;

  if (!secret) {
    return false;
  }

  const header = request.headers.get("x-revalidate-secret");
  const url = new URL(request.url);
  const querySecret = url.searchParams.get("secret");

  return header === secret || querySecret === secret;
}

export async function POST(request: Request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  await markWordPressChanged();
  revalidatePath("/");
  revalidatePath("/blog");
  revalidatePath("/blog/[slug]", "page");
  revalidatePath("/koncertek");
  revalidatePath("/rolunk");
  revalidatePath("/kontakt");

  return NextResponse.json({ ok: true, revalidated: true });
}

export async function GET(request: Request) {
  return POST(request);
}
