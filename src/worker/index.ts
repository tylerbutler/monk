import { issueCode } from "./auth";
export { MatchAuthority } from "./match-authority";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if (url.protocol !== "https:" && !local) {
        return Response.json({ error: "HTTPS is required for private match sessions." }, { status: 426 });
      }
      const socketRoute = /^\/api\/matches\/([A-Z2-9]{8})\/socket\/websocket$/.exec(url.pathname);
      if ((!socketRoute && url.search) || (request.headers.has("origin") && request.headers.get("origin") !== url.origin)) {
        return Response.json({ error: "Same-origin requests without URL credentials are required." }, { status: 403 });
      }
      if (socketRoute) {
        const keys = [...url.searchParams.keys()];
        if (keys.some(key => key !== "vsn") || keys.length > 1 || request.headers.get("origin") !== url.origin) {
          return Response.json({ error: "Same-origin WebSocket without URL credentials required." }, { status: 403 });
        }
        if (url.searchParams.get("vsn") !== "2.0.0") {
          return Response.json({ error: "Phoenix version 2.0.0 required." }, { status: 400 });
        }
        if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return Response.json({ error: "WebSocket upgrade required." }, { status: 426 });
        }
      }
      try {
        const route = /^\/api\/matches\/([A-Z2-9]{8})\/join$/.exec(url.pathname);
        const limiter = request.method !== "POST" ? null : url.pathname === "/api/matches" ? env.CREATE_LIMIT : route ? env.JOIN_LIMIT : null;
        // Cloudflare sets the client IP. Local development has no limit, so that test runs can create many rooms.
        const ip = request.headers.get("cf-connecting-ip");
        if (limiter && ip && !local && !(await limiter.limit({ key: ip })).success) {
          return Response.json({ error: "Too many requests from this network. Wait a minute and try again." }, { status: 429 });
        }
        if (url.pathname === "/api/matches" && request.method === "POST") {
          // Read the body once: a request body can be used only once, and a collision retries the create.
          const body = await request.text();
          for (let attempt = 0; attempt < 5; attempt++) {
            const code = issueCode();
            const response = await env.MATCHES.get(env.MATCHES.idFromName(code)).fetch(
              new Request(new URL(`/api/matches/${code}/create`, url), { method: "POST", headers: request.headers, body }));
            if (response.status !== 409) return response;
          }
          return Response.json({ error: "Cannot allocate a private match. Try again." }, { status: 503 });
        }
        if (socketRoute || route && request.method === "POST") {
          return await env.MATCHES.get(env.MATCHES.idFromName((socketRoute ?? route)![1])).fetch(request);
        }
        return Response.json({ error: "Unknown API route." }, { status: 404 });
      } catch {
        console.error("monk", "request_failed");
        return Response.json({ error: "Match service failed. Try again." }, { status: 500 });
      }
    }
    if (!["/", "/index.html"].includes(url.pathname) || !["GET", "HEAD"].includes(request.method)) {
      return env.ASSETS.fetch(request);
    }
    const assetRequest = new Request(request);
    assetRequest.headers.delete("if-none-match");
    assetRequest.headers.delete("if-modified-since");
    const response = await env.ASSETS.fetch(assetRequest);
    if (response.status !== 200 || !response.headers.get("content-type")?.includes("text/html")) return response;

    const code = url.searchParams.get("room")?.trim().toUpperCase() ?? "";
    const invited = /^[A-Z2-9]{8}$/.test(code);
    const shareUrl = new URL("/", url);
    if (invited) shareUrl.searchParams.set("room", code);
    const image = new URL(`/brand/samples/${invited ? "invite-1080.png" : "social-1200x630.png"}`, url).href;
    const metadata: Record<string, string> = {
      "og:url": shareUrl.href, "og:image": image, "twitter:image": image,
    };
    if (invited) {
      const title = `Join Monk room ${code}`;
      const description = `You are invited to room ${code}. Join your friends for outdoor play. Change sides. Keep playing.`;
      const alt = "Monk. Your friends. New sides. Change sides. Keep playing.";
      Object.assign(metadata, {
        "og:title": title, "twitter:title": title,
        description, "og:description": description, "twitter:description": description,
        "og:image:width": "1080", "og:image:height": "1080",
        "og:image:alt": alt, "twitter:image:alt": alt, "twitter:card": "summary",
      });
    }
    const preview = new HTMLRewriter().on("head meta", {
      element(element) {
        const key = element.getAttribute("property") ?? element.getAttribute("name");
        if (key && metadata[key] !== undefined) element.setAttribute("content", metadata[key]);
      },
    }).transform(response);
    preview.headers.set("cache-control", "no-store");
    preview.headers.set("content-security-policy",
      "default-src 'self'; base-uri 'none'; object-src 'none'; form-action 'self'; frame-ancestors 'none'");
    preview.headers.delete("etag");
    preview.headers.delete("last-modified");
    return preview;
  },
};
