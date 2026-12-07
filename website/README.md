# MultiCode website

The marketing site is plain HTML, CSS, and JavaScript.

Test change verified September 1, 2026.

## Production deployment

The website is served from the same hostname as the relay, by either deployment in the main README:

- **Cloudflare:** the relay Worker in `apps/relay-worker` serves this directory as static assets. `_headers` sets the response headers and `.assetsignore` keeps the deployment files private.
- **Docker:** nginx serves the site and forwards the relay's `/v3/*`, `/health`, and legacy `/host` and `/rooms/*` routes (`nginx.conf`).

## Run without Docker

Serve the `website` directory with any static file server. For example:

```bash
python3 -m http.server 18473 --directory website
```
