# MultiCode website

The marketing site is plain HTML, CSS, and JavaScript.

## Production deployment

The site is published to GitHub Pages at <https://benitolinito.github.io/MultiCode/> by `.github/workflows/website.yml` whenever `website/` changes on `main`. Only `index.html`, `multicode.css`, `multicode.js`, and `assets/` are published.

## Run locally

Serve the `website` directory with any static file server. For example:

```bash
python3 -m http.server 18473 --directory website
```
