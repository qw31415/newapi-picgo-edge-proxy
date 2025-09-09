NewAPI → PicGo Uploader Downstream (Edge Proxy)

Purpose
- Acts as a NewAPI downstream (OpenAI-compatible proxy).
- Scans chat request payloads for base64 images and uploads them to PicGo (`https://www.picgo.net/api/1/upload`).
- Rewrites payload to reference the hosted image URL and optionally inserts a Markdown image tag.
- Forwards the modified request to your actual model provider (OpenAI or any OpenAI-compatible base URL).

Supported platforms
- Cloudflare Workers (edge)
- Vercel Edge Functions
- Deno Deploy
- Render (Node/Edge – uses standard Web Fetch APIs)

Environment variables
- `PICGO_API` (required): PicGo API endpoint. Example: `https://www.picgo.net/api/1/upload`
- `PICGO_KEY` (required): PicGo API token (Chevereto v1 style key), e.g. `chv_...`
- `UPSTREAM_BASE_URL` (required): Upstream OpenAI-compatible base URL (no trailing slash). Example: `https://api.openai.com`
- `UPSTREAM_API_KEY` (optional): If set, used as upstream Authorization Bearer token. If not set, the incoming `Authorization` header is forwarded.
- `INSERT_MARKDOWN` (optional): `true|false` (default `true`). If true, also inserts a `![alt](url)` text part for UIs that render markdown.
- `MIN_B64_BYTES` (optional): Minimum base64 decoded size to upload (default `1280`), to skip tiny inline icons.
- `TIMEOUT_MS` (optional): Upload timeout (default `30000`).

What gets rewritten
- Legacy string content: `messages[].content` as a string will be scanned for `data:image/...;base64,...` and each will be replaced with a Markdown image link to the uploaded URL.
- New OpenAI content-parts array: `messages[].content` as an array will be traversed:
  - `type: "image_url"` with `data:` URLs → replaced with HTTP URL; if `INSERT_MARKDOWN=true`, also adds a neighbor `type:"text"` with a markdown `![...]()`.
  - `type: "input_image"` (Responses API style) with `b64` or `image_url` that is `data:` → uploaded and rewritten similarly.

Endpoints proxied
- `POST /v1/chat/completions`
- `POST /v1/responses`
- All other paths are transparently proxied without modification.

Security
- No logging of image bytes or tokens.
- Only uses `PICGO_KEY` for PicGo uploads. Upstream `Authorization` is either forwarded or replaced by `UPSTREAM_API_KEY` if provided.

Deploy Files Location
- All deployment-related files are placed under `deploy/`:
  - `deploy/wrangler.toml` (Cloudflare Workers)
  - `deploy/vercel.json` and `deploy/api/index.ts` (Vercel Edge)
  - `deploy/server.js` (Node wrapper for Render/Node)

Deploy: Cloudflare Workers
1) Create a Worker, set variables:
   - `PICGO_API=https://www.picgo.net/api/1/upload`
   - `PICGO_KEY=chv_...`
   - `UPSTREAM_BASE_URL=https://api.openai.com`
   - (optional) `UPSTREAM_API_KEY=sk-...`
   - (optional) `INSERT_MARKDOWN=true`
2) Use `deploy/wrangler.toml` as your Wrangler config or copy its contents to your root `wrangler.toml` if required by your setup.
3) Upload `src/edge-proxy.ts` as the worker script (module syntax).

Deploy: Vercel Edge
1) Copy `deploy/vercel.json` to project root if Vercel requires it at root.
2) Place `deploy/api/index.ts` under the project’s `api/` directory or adjust `vercel.json` accordingly.
3) Deploy and set the env vars above.

Deploy: Deno Deploy
- Create a new project and point it to `src/edge-proxy.ts`. Add environment variables in project settings.

Deploy: Render
- Preferred: Render Edge Runtime pointing at `src/edge-proxy.ts`.
- Node Web Service: Use `deploy/server.js` (requires Node 18+). If using TypeScript-only environments, transpile or run with a TS-capable runtime (bun/tsx) or adjust to import compiled JS.

NewAPI configuration
- In NewAPI, set the downstream base URL to your deployed proxy URL.
- Keep your provider key in NewAPI or set `UPSTREAM_API_KEY` here (the proxy) if you want to centralize secrets.

Limitations
- Only rewrites common OpenAI-compatible payload shapes. If your client uses non-standard fields, extend `rewritePayload()` accordingly.
- Assumes PicGo (Chevereto v1 API): `POST multipart/form-data` with fields `key`, `source`, `format=json`.

Local testing (optional)
- You can run this on Miniflare or any Fetch-compatible runtime. Post a `chat.completions` payload with a `data:image/...;base64,...` and confirm the forwarded payload references the PicGo URL.
