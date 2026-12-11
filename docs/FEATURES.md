# Feature Documentation & Reference

**English** | [简体中文](FEATURES.zh-CN.md)

This guide covers all features of **Multilingual Translation Proxy**, including HTML translation & exclusion markers, multi-site routing, subdomain aliases, SEO optimization, caching & glossary overrides, the built-in admin panel, CMS plugins, and production troubleshooting.

---

## Table of Contents

1. [HTML Translation Scope & Exclusion Markers](#1-html-translation-scope--exclusion-markers)
2. [Multi-Site Routing & Subdomain Aliases](#2-multi-site-routing--subdomain-aliases)
3. [URL Rewriting, Forms, Cookies & Origin Headers](#3-url-rewriting-forms-cookies--origin-headers)
4. [SEO & RTL Automation](#4-seo--rtl-automation)
5. [OpenAI-Compatible LLM Backends & Prompts](#5-openai-compatible-llm-backends--prompts)
6. [Phrase Caching & Manual Glossary Corrections](#6-phrase-caching--manual-glossary-corrections)
7. [Admin Panel & Real-Time Logs](#7-admin-panel--real-time-logs)
8. [WordPress & Joomla Language Switcher Modules](#8-wordpress--joomla-language-switcher-modules)
9. [Health Checks, Operations & FAQ](#9-health-checks-operations--faq)

---

## 1. HTML Translation Scope & Exclusion Markers

### 1.1 What Gets Translated

When a request targets a translated language subdomain (with a `text/html` response, non-`HEAD` method, and path not matched by `ignorePaths`), the proxy extracts and translates:

| Location | Details |
| --- | --- |
| `<title>` | Page title |
| SEO / Social `<meta>` | `content` attribute of `description`, `keywords`, `og:title`, `og:description`, `twitter:title`, `twitter:description` |
| UI attributes | `alt`, `title`, and `placeholder` on all elements |
| Button labels | `value` attribute of `input[type="submit"]` and `input[type="button"]` (text inputs are untouched) |
| Body text nodes | All text nodes inside `<body>` outside skipped tags (leading/trailing whitespace is preserved) |

### 1.2 Skipping Specific HTML Elements

Add **`class="notranslate"`** or **`data-no-translate`** to any element to exclude **both the element and all of its descendants** from:

- **Text & attribute translation**
- **Link & asset rewriting** (`href`, `src`, `action`, `srcset` remain untouched)

#### Examples

```html
<!-- 1. Keep brand names, SKUs, and person names untranslated -->
<p>Welcome to <span class="notranslate">Acme Pro X200</span>!</p>
<p>Contact <strong data-no-translate>John Doe</strong></p>

<!-- 2. Language switcher menus (prevents translating language names and rewriting subdomain links) -->
<nav class="notranslate" data-no-translate="1">
  <a href="https://www.yourdomain.com">English</a>
  <a href="https://zh.yourdomain.com">简体中文</a>
  <a href="https://ja.yourdomain.com">日本語</a>
</nav>

<!-- 3. Specific input placeholder -->
<input type="text" placeholder="SKU-10086" data-no-translate />

<!-- 4. Entire code or data block -->
<div class="notranslate">
  <pre><code>curl -H "Host: zh.yourdomain.com" http://127.0.0.1:8080/</code></pre>
</div>
```

> `.notranslate` is also recognized natively by Google Translate and major browsers.

### 1.3 Skipping by HTML Tag (`skipTags`)

Text nodes directly inside tags listed in `skipTags` are ignored:

- **Default**: `["script", "style", "noscript", "textarea", "template"]`
- **Recommended for tech docs / blogs**: `["script", "style", "noscript", "textarea", "template", "code", "pre", "svg"]`

### 1.4 Skipping by URL Path (`ignorePaths`)

URLs starting with any prefix in `ignorePaths` bypass translation and SEO injection:

```json
"ignorePaths": ["/admin", "/wp-admin", "/administrator", "/api"]
```

### 1.5 Built-in Smart Skip Heuristics

Without any manual markup, the proxy automatically skips segments that should not be translated:

1. **Numbers & symbols only**: e.g., `2026-12-10`, `100%`, `12 × 24`, `+1-555-0100`, `(1/3)`
2. **1–2 letter ASCII tokens**: e.g., `ID`, `OK`, `US` (1–2 character CJK words like `首页` are still translated)
3. **16+ character hex hashes** (no whitespace): MD5/SHA hashes or random event IDs
4. **Email addresses & full URLs**: e.g., `support@yourdomain.com`, `https://yourdomain.com/docs`

### 1.6 Dirty Translation Guard

Malformed LLM outputs are rejected before touching the page or cache:
- Outputs containing `[object Object]` or bare `undefined`
- Extreme expansion on tiny inputs (non-CJK: `original.length < 3` and `translated.length > 12`; CJK: `original.length <= 2` and `translated.length > 50`)
- Altered single punctuation characters (`,` / `)`)

---

## 2. Multi-Site Routing & Subdomain Aliases

### 2.1 Hosting Multiple Sites in One Container

A single `Multilingual-Translation-Proxy` container routes traffic by the incoming `Host` header:

- Matches `baseDomain` and `*.<baseDomain>` automatically (longest `baseDomain` wins if nested domains are configured).
- Extra hostnames or wildcards can be added via `allowedHosts` (e.g., `["*.preview.local"]`).
- Unconfigured domains receive `403 Forbidden`.

### 2.2 Any Source Language & Language Subsets

- Set `sourceLang` to your origin site's language (`en`, `zh`, `ja`, etc.). Requests matching `sourceLang` or `primaryHost` pass through without calling the LLM.
- Use `enabledLanguages` (icon checkboxes in the admin panel) to limit which target languages are active and emitted in `hreflang`. Leave unchecked / `null` to enable all languages.

### 2.3 Per-Site Subdomain Aliases (`subdomainAliases`)

If a website uses custom language subdomains (e.g., `cn.site.com` instead of `zh.site.com`, or `jp.site.com` instead of `ja.site.com`), configure `subdomainAliases` per site:

- **Admin UI input**: `cn=zh, tw=zt, jp=ja` (or `cn=zh-cn` for `hreflang="zh-CN"`)
- **JSON format**:
  ```json
  "subdomainAliases": {
    "cn": "zh-cn",
    "tw": "zt",
    "jp": "ja"
  }
  ```
- **Behavior**:
  1. **Isolated per site**: Does not affect other sites hosted in the same container.
  2. **Clean SEO**: Automatically replaces the default subdomain in `hreflang` so duplicate `hreflang` entries are never emitted.
  3. **Shared cache & glossary**: Both `cn=zh` and `cn=zh-cn` map to `lt_code: "zh"` and share `cache/zh.json` and `zh` glossary entries.

---

## 3. URL Rewriting, Forms, Cookies & Origin Headers

### 3.1 Internal Link & Asset Rewriting

- Rewrites `[href]`, `[src]`, `form[action]`, and `[srcset]` pointing to `baseDomain`, `primaryHost`, `sourceUrl`'s host, or any host in `rewriteDomains` to `//<current-host>/...`.
- Preserves external domains, other language subdomains, protocol-relative external CDN URLs (`//cdn...`), special schemes (`mailto:`, `tel:`, `javascript:`, `data:`, `blob:`, `#`), and anything inside `.notranslate` / `[data-no-translate]`.

### 3.2 Redirects, Non-GET Methods, Status Codes & Compression

- **30x Redirects**: Rewrites internal `Location` headers to `//<current-host><path>` while keeping query strings and hashes intact.
- **Forms & APIs**: Forwards `POST`, `PUT`, `PATCH`, `DELETE`, and `OPTIONS` bodies when `allowProxyMethods: true` (limit controlled by `server.maxBodySize`, default `20mb`).
- **Status Passthrough**: Preserves upstream status codes (`200`, `404`, `403`, `410`, etc.) instead of masking them as `500`.
- **Compression**: Automatically decodes upstream `gzip`/`br`/`deflate` and strips hop-by-hop / mismatched `Content-Encoding` & `Content-Length` headers.

### 3.3 Cookie Forwarding & Domain Rewriting

When `forwardCookies: true` (default):
- Forwards incoming `Cookie` headers to the origin.
- Rewrites origin `Set-Cookie` `Domain` attributes to `Domain=.<baseDomain>` so sessions, logins, and carts keep working across language subdomains.

### 3.4 Custom Origin Headers (`sourceHeaders`)

Attach or override upstream request headers per site:

```json
"sourceHeaders": {
  "Host": "www.yourdomain.com"
}
```

> **Apache 2.4.25+ `400 Bad Request` Tip**: If `sourceUrl` uses an internal Docker container name containing an underscore (e.g., `http://my_web_container`), Apache's strict RFC 7230 parser rejects `Host: my_web_container` with `400 Bad Request`. Setting `sourceHeaders` to `{"Host": "www.yourdomain.com"}` fixes this immediately.

---

## 4. SEO & RTL Automation

When `seo: true` (default) and the path is not ignored:

1. Sets `<html lang="...">` to the active language's `hreflang`.
2. Updates or inserts `<link rel="canonical">` and `<meta property="og:url">` to the current translated URL.
3. Replaces `<link rel="alternate" hreflang="...">` with `sourceLang` + `x-default` (pointing to `primaryHost`) plus all enabled target subdomains.
4. `publicProtocol` supports `"https"`, `"http"`, or `"auto"` (follows `X-Forwarded-Proto`).
5. Optional `autoRtl: true` adds `dir="rtl"` to `<html>` for Arabic (`ar`) and Hebrew (`iw`).

---

## 5. OpenAI-Compatible LLM Backends & Prompts

- Works with any OpenAI Chat Completions API (`/v1/chat/completions`), authenticated or unauthenticated (`apiKey: ""`).
- Dynamically computes `max_tokens` from input length and `contextWindow`.
- Controlled per-page concurrency (`concurrency`) and chunking (`maxCharChunk`, `maxItemsChunk`).
- Customizable `systemPrompt`, `promptTemplate` (`{{targetLanguage}}`, `{{sourceLanguage}}`, `{{text}}`), and `extraHeaders`.
- Environment variables (`TRANSLATION_API_URL`, `TRANSLATION_API_KEY`, `TRANSLATION_MODEL`) override `config.json`.

---

## 6. Phrase Caching & Manual Glossary Corrections

### 6.1 Lookup Priority & Same-Page Deduplication

1. **Manual glossary** (`translation_corrections.json`): Language-specific entry first, then `_global`. Highest priority.
2. **In-memory cache** (`cache/<lang>.json`): Instant hit, increments usage counter `c`.
3. **Same-page deduplication**: Identical normalized text across multiple DOM nodes on the same page triggers only **1** LLM request.
4. **LLM translation**: Validated translations are cached in memory (up to `maxPhraseLength`, default `3000` chars) and flagged dirty for periodic persistence.

### 6.2 Reliability & Hygiene

- **Load-before-listen startup**: Corrections and all cached languages finish loading before ports `8080` / `4000` start accepting traffic.
- **Per-file fault isolation**: A corrupted `<lang>.json` is logged and skipped without blocking other languages.
- **Atomic writes**: Both periodic persistence (`savePhraseCache`) and `clean_cache.js` write to `.tmp` first and atomically `rename` over the target file.
- **Automatic eviction**: When a language exceeds `cleanupThreshold` (default `600,000` phrases), the least-used 20% entries are evicted on save.

---

## 7. Admin Panel & Real-Time Logs

Runs on its own port (`4000`) with automatic **English / 简体中文** UI switching:

- **Security**: Disabled when `admin.password` is empty; `crypto.timingSafeEqual` password check; IP rate limiting (10 failed attempts / 15 min); `HttpOnly; SameSite=Lax` session cookie; masked API keys.
- **Modules**:
  1. **Dashboard**: Uptime, request counts, cache hit rate, memory usage, per-language cache breakdown, quick actions (Save Cache, Reload Glossary, Toggle Debug Logs).
  2. **Live Logs**: Real-time SSE terminal (`/api/logs/stream`) with 500-line history, level/keyword filters, pause/resume, and auto-scroll. When `debug: false`, both container logs and live logs only record **HTML translation requests** plus `SYS`/`ADMIN`/`CACHE`/`API`/`WARN`/`ERROR` (no static asset spam). Setting `ACCESS_LOG=false` (or `server.accessLog: false`) further silences normal `[PROXY] INFO` lines in container stdout while keeping them live in the Admin Panel.
  3. **Sites**: Visual site editor with flag-icon language checkboxes and subdomain aliases; saves and hot-reloads immediately.
  4. **Translation Server**: Live backend config editor + one-click translation test with latency reporting.
  5. **Glossary Corrections**: Table and raw JSON editor for `translation_corrections.json` (hot-reloads immediately).
  6. **Cache Inspector**: Search, edit, and delete individual cached phrases in memory and flush to disk on demand.

---

## 8. WordPress & Joomla Language Switcher Modules

Installable archives with bundled `16px / 24px / 32px` flag PNGs live in `plugins/dist/`:

| Archive | Target CMS | Placement Options |
| --- | --- | --- |
| `plugins/dist/mtp-language-switcher-wordpress.zip` | WordPress 5.0+ (PHP 7.4+) | Auto floating button, `[mtp_language_switcher]` shortcode, Classic Widget |
| `plugins/dist/mod_mtp_language_switcher-joomla.zip` | Joomla 3 / 4 / 5 | Any template module position (dropdown, flags, flags+names, floating) |
| `plugins/dist/mod_mtp_language_switcher-joomla15.zip` | Joomla 1.5 | Legacy Joomla 1.5 module |

All switchers include `class="notranslate" data-no-translate="1"`, support `subdomain_aliases`, preserve the current URI/query string, and highlight the active language client-side via `window.location.hostname`.

---

## 9. Health Checks, Operations & FAQ

### 9.1 Health Endpoint

- `GET http://<host>:8080/_proxy_health` returns `{ "status": "ok", "sites": [...], "cachedLanguages": N }`.

### 9.2 `deploy.sh` Command Summary

```bash
./deploy.sh                  # Initial interactive setup or start container
./deploy.sh --yes            # Non-interactive start (using defaults / env vars)
./deploy.sh update           # Pull latest GHCR image (and git pull) and restart
./deploy.sh update --build   # Force rebuild from local Dockerfile and restart
./deploy.sh reconfigure      # Re-run interactive .env setup
./deploy.sh status           # Container status, memory stats, and health JSON
./deploy.sh logs [N]         # Follow container logs
./deploy.sh restart          # Restart container and wait for health check
./deploy.sh stop             # Stop and remove container
./deploy.sh clean-cache      # Run clean_cache.js against ./cache
```

### 9.3 FAQ

1. **Origin Apache returns `400 Bad Request`**: Set `sourceHeaders` to `{"Host": "www.yourdomain.com"}` when `sourceUrl` is an underscored container hostname.
2. **Real-time logs lag behind Nginx**: Add `proxy_buffering off; proxy_cache off; proxy_read_timeout 3600s;` to the admin Nginx `location`.
3. **OOM with 1GB+ cache**: Run `./deploy.sh reconfigure` and set `MAX_OLD_SPACE_SIZE` to `8192`.
4. **High-traffic static assets**: Serve or cache static extensions (`.css`, `.js`, `.png`, `.jpg`, `.webp`, `.woff2`) directly at Nginx or Cloudflare so only HTML pages go through the Node proxy.
