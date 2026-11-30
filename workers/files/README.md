# files.pixeltrunk.com

A Cloudflare Worker that serves gallery downloads (ZIPs and single originals) from our
own domain. It exists because corporate web filters (Zscaler, seen 2026-11-30) block
`*.r2.cloudflarestorage.com` as "FileHost", so a presigned R2 link never reaches a guest
on a work network. Background and design: `docs/TECHNICAL.md`, "Download links come
from our own domain".

- Entry: `index.ts` (a wrapper). Logic: `src/lib/r2/file-server.ts`. Link format:
  `src/lib/r2/file-link.ts`, shared with the app's signer.
- Bucket: R2 binding `BUCKET` → `sps-prism`. Serves only keys under `zips/` and `events/`.
- Route: custom domain `files.pixeltrunk.com` (DNS is on Cloudflare; wrangler creates
  the record). `workers_dev` is off, so there is no `*.workers.dev` address.
- Plan: Workers Free (100k requests/day). Each download is one request; streaming the
  body uses almost no CPU, so size does not matter.

## Deploy

Run from the repo root. Wrangler needs a Cloudflare login on the machine
(`npx wrangler@4 login`, one browser click; `npx wrangler@4 whoami` to check).

```bash
npx wrangler@4 deploy --config workers/files/wrangler.toml
```

Then prove it, cheapest first:

```bash
curl -sS https://files.pixeltrunk.com/healthz
```

```bash
npx tsx scripts/triage/files-link-probe.ts secret-file
```

The probe signs a link for a real ZIP with the production secret, then checks a full
GET, Range requests (including past the end), HEAD, a tampered link (403), an expired
link (410) and a wrong-secret control (403).

## The signing secret

`FILES_SIGNING_SECRET` must be identical in two places: the Worker secret and Vercel
(Production), next to `FILES_BASE_URL=https://files.pixeltrunk.com`. Never pass it on a
command line; pipe it from a mode-600 file written with no trailing newline (both sides
trim, but do not rely on it):

```bash
(umask 077; openssl rand -base64 48 | tr -d '\n' > secret-file)
```

Neither side can read the value back (Vercel stores it as Sensitive), so there is no
copy to probe with later: to run the probe, rotate to a fresh value first.

```bash
npx wrangler@4 secret put FILES_SIGNING_SECRET --config workers/files/wrangler.toml < secret-file
```

```bash
vercel env add FILES_SIGNING_SECRET production --sensitive < secret-file
```

To rotate: set the new value in both places, then redeploy the app (a changed Vercel
variable does nothing until the next deployment). Links already handed out stop
working at once; they live at most an hour, so rotate when nobody is mid-download.

To switch the feature off: remove `FILES_BASE_URL` from Vercel and redeploy. Downloads
fall back to presigned R2 links.
