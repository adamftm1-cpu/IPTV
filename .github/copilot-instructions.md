# Signal Desktop

- This workspace is an Electron + React + TypeScript desktop app.
- Run `npm run dev` for local development and `npm run build` for type checks and production builds.
- Keep Electron main-process access behind the preload bridge; do not enable renderer Node.js integration.
- Treat provider credentials as secrets and avoid logging them.
- Xtream Codes catalog, catch-up, and recording support must follow the connected provider's documented capabilities.