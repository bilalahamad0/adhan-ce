# Release workflow — one-time setup

Releases are triggered by **prefixed** tags (a bare `v*` is retired):
`chrome-v<version>` → Chrome Web Store, `firefox-v<version>` → Firefox/AMO,
`edge-v<version>` → Microsoft Edge Add-ons. See
[RELEASING.md](../RELEASING.md) for the full flow.

The [`Release (Chrome)` workflow](workflows/release.yml) packs a signed `.crx`
and attaches it to a draft GitHub Release whenever a `chrome-v*.*.*` tag is
pushed. It needs one repo secret to do that. (Firefox/AMO setup is a separate
section at the bottom of this file.)

## 1. Encode the private key

Locally, with `adhan-caster-private.pem` accessible:

```bash
# macOS — copies the base64 string to your clipboard
base64 -i adhan-caster-private.pem | pbcopy

# Linux
base64 -w 0 adhan-caster-private.pem
```

The output is a single long base64 string. Anything in it can recreate the
private key, so treat it like the key itself.

## 2. Add it as a repo secret

1. **Settings → Secrets and variables → Actions → New repository secret**
2. **Name:** `CRX_PRIVATE_KEY_B64`
3. **Secret:** paste the base64 string from step 1
4. **Add secret**

That's it for setup. The workflow now has what it needs.

## 3. Smoke-test the workflow without cutting a release

**Actions → Release → Run workflow** (you can leave `ref` blank to use the
current branch). The workflow runs end-to-end but skips the release step, and
uploads the resulting `.crx` as a workflow artifact under the run page. Download
it, try installing it in Chrome unpacked-mode, and confirm it loads cleanly.

If the run fails at "Decode private key" with `does not look like a PEM file`,
the secret was probably pasted with surrounding whitespace or with line wraps.
Re-encode with `base64 -i ... | pbcopy` (macOS) or `base64 -w 0` (Linux) so the
output is one contiguous line, and update the secret.

## 4. Cut a release

```bash
# bump manifest.json AND package.json + lockfile to the new version,
# commit, merge to main, then:
git tag v1.6.4 <merge-commit-sha>
git push origin v1.6.4
```

The workflow fires on the tag push. When it finishes:

- **Releases** tab → a draft release named `v1.6.4` with `adhan-caster-1.6.4.crx` attached.
- Review the auto-generated notes, edit if needed, click **Publish**.
- Upload the same `.crx` to the [Chrome Web Store dashboard](https://chrome.google.com/webstore/devconsole) → Adhan Caster → Package → Upload new package → Submit for review.

## Rotating the secret

If the private key is rotated (see "Key rotation" in [RELEASING.md](../RELEASING.md)):

1. Re-encode the new key (step 1)
2. Edit the existing `CRX_PRIVATE_KEY_B64` secret with the new value
3. No workflow changes needed

## Automating CWS submission (Chrome)

> **Status: configured.** The secrets below are set on this repo, so a
> `chrome-v*` tag submits to the Chrome Web Store on its own. The steps below are
> kept for rotating the credentials, or re-creating them on a fork.

The workflow **uploads the CRX to the Chrome Web Store and submits it for review
automatically** on every tag push. (Verified CRX uploads is fully compatible with
the API: the upload must be the signed CRX, which is exactly what this pipeline
produces.)

Were these secrets absent, the step would **no-op** instead — the
build/sign/release still runs and you submit manually from the draft release.

`scripts/submit-cws.mjs` uses the [Chrome Web Store API v2](https://developer.chrome.com/docs/webstore/api).
(v1.1 is unsupported after 2026-10-15.) Each run:

1. **Checks the item's status** (read-only `fetchStatus`). It stops before uploading
   if the publisher ID is wrong, a previous submission is still in review or
   staged, or `manifest.json` isn't above the published version.
2. **Uploads the signed CRX.** If the store processes it asynchronously, the
   script waits up to 5 minutes for it to finish.
3. **Submits it for review.** If the store refuses the submission (for example,
   the Privacy practices tab is incomplete), the package stays uploaded as a
   draft. The step then emits a warning, not a failure, and you click
   **Submit for review** in the dashboard.

v2 addresses items as `publishers/<publisher-id>/items/<item-id>`. The publisher
ID is built into the script: it is the UUID in the Developer Dashboard URL
(`chrome.google.com/webstore/devconsole/<publisher-id>/…`), also shown in the
dashboard's publisher settings. It isn't secret. To point at a different publisher,
set a repo **variable** (not a secret) `CWS_PUBLISHER_ID` under
**Settings → Secrets and variables → Actions → Variables**. If it's wrong, step 1
fails with `PERMISSION_DENIED` and nothing is uploaded.

### One-time OAuth setup

You need an OAuth2 client and a long-lived refresh token scoped to the Chrome
Web Store API, generated while signed in as the developer-account owner.

1. **Enable the API.** In the [Google Cloud Console](https://console.cloud.google.com/),
   create (or pick) a project → **APIs & Services → Library** → enable
   **Chrome Web Store API**.
2. **Configure the consent screen.** **APIs & Services → OAuth consent screen** →
   External → fill the minimum fields → add your Google account as a **Test user**
   (a test-mode app is fine; tokens for test users don't expire as quickly and
   this is a personal tool).
3. **Create the client.** **Credentials → Create credentials → OAuth client ID** →
   **Web application**. Under **Authorized redirect URIs** add
   `https://developers.google.com/oauthplayground`. Save the **client ID** and
   **client secret**.
4. **Mint a refresh token.** Open the
   [OAuth 2.0 Playground](https://developers.google.com/oauthplayground/) →
   gear icon (top right) → check **Use your own OAuth credentials** → paste the
   client ID + secret. In the left scope box enter
   `https://www.googleapis.com/auth/chromewebstore` → **Authorize APIs** → sign
   in as the developer account → **Exchange authorization code for tokens**.
   Copy the **refresh token**.

### Add the secrets

**Settings → Secrets and variables → Actions → New repository secret**, three
required + one optional:

| Secret | Value |
| --- | --- |
| `CWS_CLIENT_ID` | OAuth client ID from step 3 |
| `CWS_CLIENT_SECRET` | OAuth client secret from step 3 |
| `CWS_REFRESH_TOKEN` | Refresh token from step 4 |
| `CWS_EXTENSION_ID` | _(optional)_ item ID — defaults to the published Adhan Focus ID |

The same OAuth client and refresh token work for API v2; it uses the same
`chromewebstore` scope. v2 can also authenticate as a
[service account](https://developer.chrome.com/docs/webstore/service-accounts)
linked in the dashboard, but this script uses the refresh token.

### Test it without cutting a release

Locally, copy `.env.example` → `.env`, fill in the same values, then:

```bash
npm run submit:cws -- adhan-focus-<version>.crx --dry-run   # validate, no network
npm run submit:cws -- adhan-focus-<version>.crx --no-publish # status check + upload, you submit in the dashboard
npm run submit:cws -- adhan-focus-<version>.crx              # status check + upload + submit for review
```

`.env` is gitignored. A refresh token is as sensitive as a password — anyone
with it can publish to your listing.

### If the refresh token stops working

Refresh tokens can be revoked or (for a test-mode consent screen) expire. The
script fails with `OAuth token refresh failed (HTTP 401)`. Regenerate it
(step 4) and update the `CWS_REFRESH_TOKEN` secret. No code change needed.

### Keeping Google Cloud & OAuth credentials active (Heartbeat)

Google Cloud projects and OAuth 2.0 refresh tokens risk becoming dormant or revoked if left unused:
- Inactive Google OAuth refresh tokens expire after 6 months of non-use.
- Testing-mode OAuth consent screens have short-lived tokens (7 days).
- Free-tier or unbilled Google Cloud projects with zero API traffic over extended periods can trigger inactivity notices.

The [`CWS Heartbeat` workflow](workflows/cws-heartbeat.yml) runs automatically **twice a week**:
- **Primary ping**: Every **Monday at 09:00 UTC** (`0 9 * * 1`)
- **Fallback ping**: Every **Thursday at 09:00 UTC** (`0 9 * * 4`)

The primary ping performs the weekly scheduled refresh and generates API metrics on Google Cloud. The mid-week fallback ping provides redundancy to safeguard against runner delays, network interruptions, or transient errors so the project and refresh token never risk lapsing into inactivity.

It can also be triggered manually via GitHub Actions **workflow_dispatch** (selecting `primary`, `fallback`, or `manual` mode).

You can also run the heartbeat locally:
```bash
npm run heartbeat:cws -- --dry-run                 # validate config offline (no network)
npm run heartbeat:cws                              # primary ping (live credentials)
npm run heartbeat:cws -- --fallback                # fallback ping
```

## Automating AMO submission (Firefox)

> **Status: configured.** `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` are set on this
> repo, so a `firefox-v*` tag submits to AMO on its own. The steps below are kept
> for rotating the credentials, or re-creating them on a fork.

The [`Release (Firefox)` workflow](workflows/release-firefox.yml) fires on a
`firefox-v*.*.*` tag: it lints + builds the XPI, attaches it to a draft GitHub
Release, and **AMO-signs and submits it for review** via `web-ext sign`. Were the
two secrets below ever unset, the sign step **no-ops** instead and the XPI on the
GitHub Release is there for a manual upload.

> **The listing exists — every version from here is tag-driven.** AMO won't create
> a *listed* add-on from the API, so v2.0.3 was uploaded by hand on 2026-08-13 to
> create it; that locked in the add-on id `adhan-caster@bilalahamad.com` and the
> slug [`adhan-caster-prayer-times`](https://addons.mozilla.org/en-US/firefox/addon/adhan-caster-prayer-times/).
> No manual upload is needed again. See [`RELEASING.md`](../RELEASING.md) →
> "6. Firefox / AMO release" for the one-time recipe, kept for a fork or re-create.

### One-time AMO API credentials

1. Sign in at [addons.mozilla.org/developers](https://addons.mozilla.org/developers/)
   as the add-on owner.
2. **Manage API Keys** (under your account/tools) → **Generate new credentials**.
3. Copy the **JWT issuer** (looks like `user:12345:67`) and the **JWT secret**
   (a long hex string — shown only once).

### Add the secrets

**Settings → Secrets and variables → Actions → New repository secret:**

| Secret | Value |
| --- | --- |
| `AMO_JWT_ISSUER` | JWT issuer from step 3 (web-ext reads it as `--api-key`) |
| `AMO_JWT_SECRET` | JWT secret from step 3 (web-ext reads it as `--api-secret`) |

The workflow passes these to `web-ext sign` via `WEB_EXT_API_KEY` /
`WEB_EXT_API_SECRET`, so they never appear on a command line. The extension ships
unminified, so AMO needs no separate source-code upload. A JWT secret is as
sensitive as a password — anyone with it can publish to your AMO listing.

### Test it without cutting a release

**Actions → Release (Firefox) → Run workflow** (leave `ref` blank). It builds and
lints the XPI and uploads it as an artifact — no release, no AMO submission.

## Automating Edge submission (Microsoft Edge Add-ons)

> **Status: configured.** `EDGE_PRODUCT_ID`, `EDGE_CLIENT_ID`, and
> `EDGE_API_KEY` are set on this repo, so an `edge-v*` tag uploads and submits
> to Edge Add-ons on its own. Partner Center API keys expire periodically: if `submit-edge.mjs` fails with `HTTP 401`, renew the key under
> **Partner Center → Edge → Publish API** and update `EDGE_API_KEY` in GitHub
> secrets. Were any of the three secrets unset, the submit step would no-op
> instead and leave the ZIP on the draft GitHub Release for manual upload.

The [`Release (Edge)` workflow](workflows/release-edge.yml) fires on an
`edge-v*.*.*` tag: it builds the ZIP (`scripts/pack-edge.mjs`), attaches it to a
draft GitHub Release, and **uploads it to Edge Add-ons and submits it for
review** via `scripts/submit-edge.mjs`.

> **First submission is manual.** Like AMO, Edge won't create a new product from
> the API. Register at
> [Partner Center](https://partner.microsoft.com/dashboard/microsoftedge/) —
> free, no developer fee — and upload one ZIP by hand to create the product. That
> also gives you the product ID the API needs.

### One-time API credentials

1. Register for the Microsoft Edge program at
   [Partner Center](https://partner.microsoft.com/dashboard/microsoftedge/) with
   a Microsoft account. There is **no registration fee**.
2. Create the product by uploading a ZIP once (see above).
3. On the extension's **Overview** page, copy the **product ID** — a GUID. This
   is not the storefront URL slug.
4. **Publish API** (in the extension's left nav) → create credentials. Copy the
   **client ID** and the **API key**; the key is shown once.

### Add the secrets

**Settings → Secrets and variables → Actions → New repository secret:**

| Secret | Value |
| --- | --- |
| `EDGE_PRODUCT_ID` | Product ID (GUID) from step 3 |
| `EDGE_CLIENT_ID` | Client ID from step 4 |
| `EDGE_API_KEY` | API key from step 4 |

The workflow passes these as env vars, never on a command line. An API key is as
sensitive as a password — anyone with it can publish to your listing.

This uses the Edge Add-ons REST API **v1.1**, which authenticates with the API
key directly. (v1 used Azure AD access tokens and was retired at the end of 2024;
there is no token to refresh or expire mid-release.)

### Test it without cutting a release

Locally, copy `.env.example` → `.env`, fill in the three values, then:

```bash
npm run pack:edge                                                    # build the ZIP
npm run submit:edge -- --dry-run                                     # validate, no network
npm run submit:edge -- --no-publish                                  # upload only, you submit in Partner Center
npm run submit:edge                                                  # upload + submit for review
```

`--dry-run` needs no credentials at all, so it is safe in any environment.

## What the workflows do NOT do

- **They do not publish the GitHub Release.** Releases are created as drafts
  so the auto-generated notes can be reviewed first.
- **They do not bump versions.** Version bumps still happen in a PR before
  the tag is pushed. The workflows only verify that the tag matches the
  manifest/package/lock version and fail fast if they disagree.
- **Store submission is live for Chrome, Firefox, and Edge.** The CWS OAuth
  secrets, `AMO_JWT_*` secrets, and `EDGE_*` secrets are configured, so a
  `chrome-v*`, `firefox-v*`, or `edge-v*` tag uploads to the live store and
  submits it for review. Tag deliberately. Were any of those secrets removed (or
  the Edge API key expired), the workflow falls back to leaving the signed CRX /
  built XPI / ZIP on the GitHub Release for a manual upload. Opera (`opera-v*`)
  has no upload API and always produces a ZIP on the GitHub Release for manual
  upload in the Opera Developer Portal.
- **A bare `v*` tag does nothing** except fail the
  [tag guard](workflows/release-tag-guard.yml). Use `chrome-v*` or `firefox-v*`.
