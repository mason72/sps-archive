import { NextResponse } from "next/server";

/**
 * How long a photo outlives its link being turned off, or its gallery being
 * locked: a minute at the CDN, five in a browser that already has it. Private,
 * so no proxy in between keeps a copy.
 */
export function pictureResponse(bytes: Buffer, contentType = "image/jpeg") {
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": "inline",
      "Cache-Control": "private, max-age=300",
      "Vercel-CDN-Cache-Control": "max-age=60",
      "X-Robots-Tag": "noindex",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export const noPicture = (status: 404 | 429 | 500) =>
  new NextResponse(null, { status, headers: { "Cache-Control": "no-store" } });
