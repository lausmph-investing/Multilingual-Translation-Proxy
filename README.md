# Multilingual Translation Proxy

**English** | [简体中文](README.zh-CN.md)

A lightweight, high-performance, open-source **LLM-powered multilingual reverse proxy**. Turn **any website** into a 25+ language, SEO-friendly multilingual site (e.g., `zh.yourdomain.com`, `ja.yourdomain.com`, `es.yourdomain.com`) without modifying a single line of your origin website's source code.

> For full documentation on HTML exclusion markers (`notranslate` / `data-no-translate`), multi-site routing, subdomain aliases, SEO, caching, and troubleshooting, see the **[Feature Documentation (docs/FEATURES.md)](docs/FEATURES.md)**.

## Key Features

- **Zero-Code Website Localization**: Subdomain-based reverse proxy that translates HTML pages on the fly while transparently passing through static assets and API traffic.
- **Multi-Site & Any Source Language**: Host one or many websites in a single container, supporting any source language (EN→ZH, ZH→EN, JA→EN, etc.), HTTP/HTTPS origins, custom upstream headers (`sourceHeaders`), and per-site subdomain aliases (e.g., `cn=zh`, `tw=zt`).
- **Any OpenAI-Compatible LLM Backend**: Works with any `/v1/chat/completions` endpoint—self-hosted **vLLM**, **Ollama**, **LM Studio**, or cloud LLM APIs—with no vendor or model lock-in.
- **SEO-Ready Out of the Box**: Automatically sets `<html lang>`, updates `canonical` and `og:url`, injects full `hreflang` alternates (`x-default` included), and preserves upstream HTTP status codes (e.g., `404`).
- **High-Performance Phrase Caching**:
  - Same-page deduplication (duplicate phrases on a page trigger only 1 LLM call)
  - In-memory phrase cache with per-language dirty-flag periodic atomic persistence
  - Startup cache loading completes before opening ports, preventing cold-start cache stampedes
  - Automatic cache hygiene via `clean_cache.js`
- **Full Reverse-Proxy Compatibility**: Rewrites internal `href`, `src`, `form[action]`, `srcset`, 30x redirects, and `Set-Cookie` domains; forwards `POST`/`PUT`/`PATCH`/`DELETE` requests; transparently handles upstream gzip/br responses.
- **Built-in Web Admin Panel (EN / 中文)**: Dedicated admin port (default `4000`) with password login, real-time SSE log viewer, icon-based language checkboxes, hot-reloading site & LLM configuration, connectivity tester, glossary overrides, and live cache inspector.
- **Ready-to-Install WordPress & Joomla Plugins**: Bundled flag icons (`16px` / `24px` / `32px`), `notranslate` protection, subdomain alias support, and client-side active language detection.

---

## Quick Start (Recommended: `deploy.sh`)

### 1. Clone and Deploy

```bash
git clone https://github.com/lausmph-investing/Multilingual-Translation-Proxy.git
cd Multilingual-Translation-Proxy
./deploy.sh
```

`deploy.sh` automatically handles:
- Verifying Docker & Docker Compose availability
- Initializing `config.json`, `translation_corrections.json`, `cache/`, and `logs/` (**never overwrites existing config or cache**)
- Interactive setup for container name (default `Multilingual-Translation-Proxy`), ports (`8080` proxy / `4000` admin), memory limit, optional external Docker network (e.g., `web-common`), and admin password (auto-generates a strong random password if left blank)
- Pulling the prebuilt multi-arch GHCR image (`ghcr.io/lausmph-investing/multilingual-translation-proxy:latest`, automatically falling back to local build if unreachable) and waiting for `/_proxy_health` to become ready

The default template contains **no hardcoded sites or default LLM models**. Once running, open `http://127.0.0.1:4000`, log in, and add your website and translation API right in the Web UI (changes hot-reload immediately with zero restarts).

### 2. Operations & Upgrade Commands

```bash
./deploy.sh status          # Show container state, resource usage, and /_proxy_health
./deploy.sh logs            # Follow live container logs (optional line count: ./deploy.sh logs 200)
./deploy.sh update          # Pull latest GHCR image (and git pull) and restart container
./deploy.sh update --build  # Force rebuild from local Dockerfile and restart
./deploy.sh reconfigure     # Re-run interactive port/memory/network setup
./deploy.sh restart         # Restart container and wait for cache load + health check
./deploy.sh stop            # Stop and remove container
./deploy.sh clean-cache     # Run clean_cache.js against ./cache
```

Non-interactive deployment (for automation / CI):

```bash
ADMIN_PASSWORD=your-strong-pass MAX_OLD_SPACE_SIZE=8192 DOCKER_NETWORK=web-common ./deploy.sh --yes
```

> **Run directly with Node.js (>= 18)**: `cp config.example.json config.json && npm install && npm start`

### Portainer One-Paste Stack (Zero SSH / Auto-Init)

Prefer deploying directly from Portainer Web Editor without SSHing in to create `config.json` first? Set `DATA_DIR=/app/data` with a single directory or named volume—`config.json`, `translation_corrections.json`, and `cache/` are initialized automatically on first boot:

```yaml
services:
  multilingual-translation-proxy:
    image: ghcr.io/lausmph-investing/multilingual-translation-proxy:latest
    container_name: Multilingual-Translation-Proxy
    ports:
      - "8080:8080"
      - "127.0.0.1:4000:4000"
    volumes:
      - mtp_data:/app/data
    environment:
      - NODE_ENV=production
      - DATA_DIR=/app/data
      - ADMIN_PASSWORD=change-me-strong-password
      - NODE_OPTIONS=--max-old-space-size=4096
    restart: always

volumes:
  mtp_data:
```

### 3. Local Verification

```bash
# Health check
curl http://localhost:8080/_proxy_health

# Simulate a translated subdomain using the Host header
curl -H "Host: zh.yourdomain.com" http://localhost:8080/
```

### 4. DNS & HTTPS Reverse Proxy Setup

1. Point wildcard DNS `*.yourdomain.com` (or individual subdomains like `zh.yourdomain.com`, `ja.yourdomain.com`) to your server.
2. Forward traffic from Nginx / Caddy / Cloudflare / NPM to port `8080`, preserving the original `Host` header:

```nginx
server {
    listen 443 ssl http2;
    server_name ~^(zh|zt|ja|ko|es|fr|de|ru|ar)\.yourdomain\.com$;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://Multilingual-Translation-Proxy:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 120s;
    }
}
```

---

## Configuration Reference (`config.json`)

### `translation` (LLM Backend)

| Field | Description | Default |
| --- | --- | --- |
| `apiUrl` | OpenAI-compatible Chat Completions endpoint URL | `""` (required) |
| `apiKey` | Bearer token (leave `""` for unauthenticated local endpoints) | `""` |
| `model` | Model identifier expected by your backend | `""` (required) |
| `timeoutMs` | Per-request translation timeout (ms) | `90000` |
| `concurrency` | Concurrent translation chunks per page | `12` |
| `maxCharChunk` | Max characters per chunk | `1000` |
| `maxItemsChunk` | Max text items per chunk | `1` |
| `contextWindow` | Model context length for dynamic `max_tokens` sizing | `4096` |
| `temperature` | Sampling temperature | `0` |
| `systemPrompt` | Optional system prompt | `""` |
| `promptTemplate` | User prompt template (`{{targetLanguage}}`, `{{sourceLanguage}}`, `{{text}}`) | See `config.example.json` |
| `extraHeaders` | Additional custom HTTP headers for API requests | `{}` |

### `sites` (Multi-Site Array)

| Field | Description | Default |
| --- | --- | --- |
| `name` | Display name in admin panel | `baseDomain` |
| `baseDomain` | Root domain (e.g., `yourdomain.com`; matches `*.yourdomain.com`) | **Required** |
| `primaryHost` | Canonical host for source language (`x-default` / `hreflang`) | `www.<baseDomain>` |
| `sourceUrl` | Origin URL (`https://...` or internal Docker URL like `http://web`) | **Required** |
| `sourceLang` | Origin language code (`en`, `zh`, `ja`, etc.) | `"en"` |
| `publicProtocol` | Protocol for SEO tags (`"https"`, `"http"`, or `"auto"`) | `"https"` |
| `rewriteDomains` | Extra origin hostnames to rewrite (`baseDomain`, `primaryHost`, and `sourceUrl` host are auto-included) | `[]` |
| `ignorePaths` | Path prefixes skipped by translation and SEO injection (e.g., `["/admin", "/api"]`) | `[]` |
| `allowedHosts` | Additional allowed hostnames or wildcards (e.g., `["*.test.local"]`) | `[]` |
| `enabledLanguages` | Allowed language subdomains (e.g., `["zh", "ja", "es"]`); `null` enables all | `null` |
| `subdomainAliases` | Per-site subdomain aliases (e.g., `{"cn": "zh", "tw": "zt", "jp": "ja"}`), replacing defaults and sharing cache | `{}` |
| `seo` | Auto-inject `canonical`, `og:url`, and `hreflang` tags | `true` |
| `autoRtl` | Automatically add `dir="rtl"` on `<html>` for RTL languages (`ar`, `iw`) | `false` |
| `forwardCookies` | Forward `Cookie` and rewrite `Set-Cookie` domain | `true` |
| `allowProxyMethods` | Forward non-GET/HEAD requests (`POST`, `PUT`, `DELETE`, etc.) | `true` |
| `sourceHeaders` | Custom headers sent to origin (e.g., `{"Host": "www.yourdomain.com"}` for Apache containers with underscores) | `{}` |
| `skipTags` | HTML tag names excluded from text translation | `["script", "style", "noscript", "textarea", "template"]` |

### Environment Variable Overrides

Environment variables take precedence over `config.json`:

- `DATA_DIR`: Single persistent data directory (e.g. `/app/data`); automatically initializes `config.json`, `translation_corrections.json`, and `cache/` on first start
- `CONFIG_PATH`: Path to `config.json` (default `$DATA_DIR/config.json` or `./config.json`)
- `PORT`: Proxy listening port (default `8080`)
- `DEBUG`: `true` / `1` to enable verbose logging (including static assets & redirects)
- `ACCESS_LOG`: `false` / `0` to suppress normal `[PROXY] INFO` lines in container stdout while keeping them visible in Admin Live Logs (reduces disk I/O under high traffic)
- `TRANSLATION_API_URL`, `TRANSLATION_API_KEY` (or `TRANSLATION_API_TOKEN`), `TRANSLATION_MODEL`
- `CACHE_DIR`, `CORRECTIONS_FILE`
- `ADMIN_ENABLED` (`true` / `false`), `ADMIN_PORT` (default `4000`), `ADMIN_HOST` (default `0.0.0.0`), `ADMIN_PASSWORD`

---

## Admin Panel (Default Port `4000`)

The built-in single-page admin panel runs on an isolated port (`4000`) with automatic **English / 简体中文** language detection and a one-click switcher:

1. Set `admin.password` in `config.json` (or `ADMIN_PASSWORD` env var). **If left empty, the admin panel stays disabled by default.**
2. Access via `http://127.0.0.1:4000`, or expose securely behind HTTPS Nginx/NPM:

```nginx
server {
    listen 443 ssl http2;
    server_name proxy-admin.yourdomain.com;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://Multilingual-Translation-Proxy:4000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Real-IP $remote_addr;
        # Disable buffering for real-time SSE logs
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```

---

## Skipping Translation in HTML

Add `class="notranslate"` or `data-no-translate` to any element to skip translation and link rewriting for that element and all of its descendants:

```html
<div class="notranslate" data-no-translate="1">
  <a href="https://www.yourdomain.com">English</a>
  <a href="https://zh.yourdomain.com">简体中文</a>
  <a href="https://ja.yourdomain.com">日本語</a>
</div>
```

See [docs/FEATURES.md](docs/FEATURES.md#1-html-translation-scope--exclusion-markers) for `skipTags`, `ignorePaths`, built-in smart skip heuristics, and dirty-output guards.

---

## Bundled WordPress & Joomla Switcher Plugins

Ready-to-upload packages with bundled `16px / 24px / 32px` flag icons (also attached to every [GitHub Release](https://github.com/lausmph-investing/Multilingual-Translation-Proxy/releases/latest)):

- **WordPress** (Floating button, `[mtp_language_switcher]` shortcode, and Classic Widget): [Download `mtp-language-switcher-wordpress.zip`](https://github.com/lausmph-investing/Multilingual-Translation-Proxy/raw/main/plugins/dist/mtp-language-switcher-wordpress.zip)
- **Joomla 3 / 4 / 5**: [Download `mod_mtp_language_switcher-joomla.zip`](https://github.com/lausmph-investing/Multilingual-Translation-Proxy/raw/main/plugins/dist/mod_mtp_language_switcher-joomla.zip)
- **Joomla 1.5 (Legacy)**: [Download `mod_mtp_language_switcher-joomla15.zip`](https://github.com/lausmph-investing/Multilingual-Translation-Proxy/raw/main/plugins/dist/mod_mtp_language_switcher-joomla15.zip)

---

## Manual Glossary Corrections (`translation_corrections.json`)

Override specific brand names or domain terms per target language (case-insensitive, highest priority):

```json
{
  "zh": {
    "my brand": "我的品牌"
  },
  "ja": {
    "my brand": "マイブランド"
  }
}
```

## License

MIT
