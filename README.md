# 우리집 앨범 (family-photos)

A small private photo album for one family, running on Cloudflare Workers.

- **One shared password.** No accounts, no email sign-in. Everyone in the family uses the same password.
- **Only real images are stored.** The file's bytes decide the format (JPEG, PNG, GIF, WebP, HEIC, AVIF); anything else — including an HTML or SVG file renamed to `.jpg` — is refused, and images are only ever served back as an image type.
- **Upload from a phone or computer.** Pick several photos at once from the camera roll, or drag and drop on desktop.
- **Sorted by year automatically.** The year comes from the photo's EXIF `DateTimeOriginal`. When a photo has no date (scans, messenger downloads, screenshots), a Workers AI vision model estimates the year, and the photo is marked **추정** (estimated). Anyone can correct the year in the lightbox.
- **Year-by-year gallery**, newest first, with a lightbox (swipe or arrow keys). The header shows how many photos and how much storage they use. A tight, modern photo grid with a sticky header and year filter; built for a 360px phone screen first.
- The UI is in Korean and deliberately plain: white surfaces, thin hairlines, one ink-black accent, and Pretendard with system-font fallback.

## How it works

| Piece | What it does |
| --- | --- |
| `src/worker.js` | Router, password gate, sessions, upload/list/update/delete API, image serving, AI year estimate |
| `src/exif.js` | Tiny EXIF date reader. Finds the `Exif\0\0` TIFF block in JPEG or HEIC files |
| `src/image-type.js` | Magic-byte check: the uploaded bytes, not the browser's claimed type, decide the format |
| `src/login.html`, `src/app.html`, `src/style.css`, `src/client.js` | Pages, styles and browser code, bundled as text modules |
| `schema.sql` | D1 table for photo metadata. The Worker also creates it on first use |
| `scripts/build-api-deploy.mjs` | Optional: builds a REST-API upload snippet for deploying without wrangler |

Storage:
- **Metadata** (year, how it was decided, dates, filename) goes in a D1 database (binding `DB`).
- **Image bytes** (the original plus a ~1280px JPEG preview made in the browser) go in R2 when a bucket is bound as `PHOTOS`. Without one they go in a KV namespace (binding `IMAGES_KV`, max 25 MB per file).
- **AI** (binding `AI`) uses `@cf/meta/llama-4-scout-17b-16e-instruct`. It only runs for photos without an EXIF date.

### The password gate

- The password is the Worker secret `FAMILY_PASSWORD`. It is never stored in this repo.
- When the right password is posted to `/login`, the Worker sets the cookie `fp_session=v1.<expiry>.<HMAC-SHA256>`, which is `HttpOnly; Secure; SameSite=Lax` and lasts 60 days.
- The HMAC key is `SESSION_SECRET + FAMILY_PASSWORD`, so **changing the password logs every device out**.
- Without a valid cookie, `/` redirects to `/login`, and everything else (`/api/*`, `/img/*`, `/app.js`) returns `401`. Only `/login`, `/style.css` and `/favicon.svg` are public.
- Requests that change data must come from the same origin, so a cross-site `Origin` header gets `403`.
- A wrong password is answered after a delay that grows with each miss (0.8 s → 5 s) and resets on success.

## Setup and deploy

```bash
npm install
npx wrangler login

npx wrangler d1 create family-photos            # put the id into wrangler.toml
npx wrangler kv namespace create IMAGES_KV      # put the id into wrangler.toml
# Optional, preferred when R2 is enabled on the account:
#   npx wrangler r2 bucket create family-photos
#   then uncomment the [[r2_buckets]] block in wrangler.toml

npx wrangler d1 execute family-photos --remote --file=schema.sql   # optional; the Worker also creates the table

npx wrangler secret put FAMILY_PASSWORD   # the family password, e.g. three words plus digits
npx wrangler secret put SESSION_SECRET    # any long random string, e.g. `openssl rand -base64 48`

npx wrangler deploy
```

Local development: copy `.dev.vars.example` to `.dev.vars` and run `npm run dev`.

Tests: `npm test` runs the Worker routes in Node against in-memory D1/KV stubs (wrong password, cross-site POST, renamed HTML upload, JPEG upload, list totals, image serving, logout, year fix, delete). No network or Cloudflare account needed.

To change the password, run `wrangler secret put FAMILY_PASSWORD` again. Everyone gets logged out and needs the new password.

## Notes and limits

- EXIF is read on the server from the original file, for JPEG and most HEIC. Photos sent through messengers often lose EXIF and fall back to the AI estimate.
- HEIC previews are only made in browsers that can decode HEIC, such as Safari. Elsewhere the original file is shown as is.
- The AI estimate is a rough guess. The lightbox shows the model's confidence, and anyone can fix the year.
- No secrets, account IDs or resource IDs are committed. `wrangler.toml` has placeholders.
