# Erfan Digital Studio

A dependency-free static website for Erfan Digital Studio.

## Local development

Requirements: Node.js 18 or newer.

```bash
npm start
```

Open `http://127.0.0.1:3000`.

Use `npm run dev` as an alias for the local server.

To use a different address or port:

```bash
HOST=127.0.0.1 PORT=8080 npm start
```

## Project structure

- `index.html` — canonical site entry point
- `server.js` — dependency-free local HTTP server
- `package.json` — local development commands

The additional numbered HTML files are retained as separate website variants.
