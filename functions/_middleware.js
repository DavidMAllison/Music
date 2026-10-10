// Gates the entire site (static pages + API) behind a single password, matching
// the user's choice to protect all personal listening data, not just admin actions.
import { isAuthenticated } from "./_shared.js";

// Cloudflare Pages auto-redirects /login.html -> /login (strips .html), so both
// forms need to be public or the redirect loops back through the auth gate.
const PUBLIC_PATHS = new Set(["/login.html", "/login", "/api/login", "/style.css"]);

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);

  if (PUBLIC_PATHS.has(url.pathname)) return next();

  if (await isAuthenticated(request, env)) return next();

  if (url.pathname.startsWith("/api/")) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  return Response.redirect(`${url.origin}/login`, 302);
}
