import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { escapeHtml } from "../../src/utils/html.js";

const STYLE = `body{font-family:system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1.25rem;line-height:1.5;color:#1a1a1a}
h1{font-size:1.4rem}button{font:inherit;padding:.5rem 1.1rem;margin-right:.5rem;border-radius:.4rem;border:1px solid #888;background:#fff;cursor:pointer}
button[value=approve]{background:#1a1a1a;color:#fff;border-color:#1a1a1a}.warn{border-left:4px solid #b45309;padding:.25rem .9rem;background:#fffbeb}
code{background:#f3f3f3;padding:.1rem .3rem;border-radius:.25rem}`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body>${body}</body></html>`;
}

/** Headers for pages we render ourselves: no scripts, no framing, no caching. */
export function pageHeaders(extra?: Headers): Headers {
  const headers = new Headers(extra);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  // Always our own policy, even when the OAuth library supplied one: its
  // header only forbids framing, and keeping it would leave scripts allowed.
  // Ours forbids framing too.
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  if (!headers.has("X-Frame-Options")) headers.set("X-Frame-Options", "DENY");
  return headers;
}

export function messagePage(status: number, title: string, message: string): Response {
  return new Response(page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`), {
    status,
    headers: pageHeaders(),
  });
}

/**
 * The consent page. Everything in `details` may be chosen by the client
 * (dynamic registration or a metadata document), so every value is escaped.
 */
export function consentPage(details: ConsentDescription, handle: string, loginHint: string | null): string {
  const name = escapeHtml(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? `<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>`
    : "";
  return page(
    `Authorize ${details.clientName}`,
    `<h1>Allow ${name} to use your TeamSnap MCP server?</h1>
<p>${origin} Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${loopback}
<p>It will be able to read your teams, rosters and family contact details, and to create events, change RSVPs and send messages to your team as you.</p>
<p>If you allow it, you will be asked to sign in with GitHub${loginHint ? ` as <code>${escapeHtml(loginHint)}</code>` : ""}. Only this server's one configured account is accepted.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <p><button name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button></p>
</form>`
  );
}
