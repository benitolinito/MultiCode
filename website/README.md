# MultiCode website

The marketing site is plain HTML, CSS, and JavaScript.

## Production deployment

The site is published to GitHub Pages at <https://benitolinito.github.io/MultiCode/> by `.github/workflows/website.yml` whenever `website/` changes on `main`. Only `index.html`, `multicode.css`, `multicode.js`, and `assets/` are published.

The self-hosted Docker deployment in the main README also serves the site: nginx serves it and forwards the relay's `/v3/*`, `/health`, and legacy `/host` and `/rooms/*` routes (`nginx.conf`).

## Run without Docker

Serve the `website` directory with any static file server. For example:

```bash
python3 -m http.server 18473 --directory website
```
