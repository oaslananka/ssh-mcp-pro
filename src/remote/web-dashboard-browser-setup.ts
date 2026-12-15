import type { ServerResponse } from "node:http";

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/gu, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return character;
    }
  });

/** Public onboarding for store users who have not connected an agent yet. */
export function serveBrowserSetupPage(res: ServerResponse, publicBaseUrl: string): void {
  const mcpUrl = escapeHtml(new URL("/mcp", publicBaseUrl).toString());
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Set up SSH MCP Pro Browser Sharing with your device agent and preferred AI assistant.">
  <title>Set up browser sharing — SSH MCP Pro</title>
  <style>
    :root{color-scheme:dark}
    *{box-sizing:border-box}
    body{margin:0;background:#0c1221;color:#eef4ff;font:16px/1.65 system-ui,-apple-system,Segoe UI,sans-serif}
    .shell{width:min(100% - 36px,800px);margin:40px auto 76px}
    .brand{font-size:13px;font-weight:700;letter-spacing:.11em;text-transform:uppercase;color:#8de0cf}
    h1{font-size:clamp(30px,5vw,45px);line-height:1.14;letter-spacing:-.035em;margin:25px 0 16px}
    h2{font-size:19px;line-height:1.3;margin:0 0 8px}
    p{color:#b8c8dd;margin:0 0 16px}
    strong{color:#f1f7ff}
    .lead{font-size:18px}
    .steps{display:grid;gap:12px;list-style:none;padding:0;margin:26px 0}
    .step{padding:18px 20px;background:#161e30;border:1px solid #30405b;border-radius:12px}
    .num{color:#83dcce;font-size:13px;font-weight:700;display:block;margin-bottom:8px}
    a{color:#92e2d4}
    a:focus-visible{outline:2px solid #83dcce;outline-offset:3px}
    .button{display:inline-block;padding:10px 17px;background:#83dcce;color:#071320;border-radius:8px;text-decoration:none;font-weight:700}
    code{display:block;overflow-wrap:anywhere;background:#101827;border:1px solid #30405b;border-radius:8px;padding:12px 14px;color:#f0f5ff}
    .note{border-left:3px solid #83dcce;padding-left:16px}
    .links{display:flex;gap:20px;flex-wrap:wrap;margin-top:20px}
    footer{margin-top:36px;border-top:1px solid #30405b;padding-top:20px;font-size:14px;color:#b8c8dd}
    @media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:none!important}}
  </style>
</head>
<body>
  <main class="shell">
    <div class="brand">SSH MCP Pro · Browser companion</div>
    <h1>Control your browser from your AI assistant.</h1>
    <p class="lead">SSH MCP Pro Browser Sharing lets ChatGPT, Claude, Gemini (where available) or another compatible MCP client read and interact with a browser tab on your own computer.</p>
    <p><strong>Installing the extension is only the first step.</strong> It works together with the SSH MCP Pro device agent and an authorized MCP connection.</p>
    <ol class="steps">
      <li class="step"><span class="num">01 · CONNECT YOUR COMPUTER</span><h2>Open SSH MCP Pro</h2>
        <p>Sign in to your workspace, add your computer, and follow its agent installation instructions. The native browser host is installed on this computer as part of the browser setup.</p>
        <a class="button" href="/dashboard">Open SSH MCP Pro dashboard</a>
      </li>
      <li class="step"><span class="num">02 · CONNECT YOUR AI</span><h2>Add the MCP server to your AI app</h2>
        <p>In a compatible ChatGPT, Claude, Gemini or other MCP client, add the SSH MCP Pro MCP server using the URL below and sign in:</p>
        <code>__MCP_URL__</code>
        <p>In the dashboard, open <strong>AI connections</strong> for platform-specific setup instructions. Available connection options depend on your AI app and account.</p>
      </li>
      <li class="step"><span class="num">03 · USE THIS EXTENSION</span><h2>Share a tab when you want AI browser control</h2>
        <p>Enable browser access for your device in SSH MCP Pro. No individual website entries are needed on updated agents; advanced restrictions remain optional. Open the tab you want to use, click the extension icon, then select <strong>Start sharing</strong>. Use <strong>Pause</strong>, <strong>Resume</strong> or <strong>Stop sharing</strong> at any time. <strong>Read only</strong> is optional.</p>
      </li>
    </ol>
    <p class="note">The extension does not grant access to all your tabs or sites. It can operate only on the tab you share, within your device policy and AI connection permissions. Closing the tab, leaving its site or disconnecting ends sharing.</p>
    <div class="links"><a href="/dashboard">Go to dashboard</a><a href="https://github.com/oaslananka/ssh-mcp-pro" rel="noopener noreferrer">Source code and technical documentation</a></div>
    <footer>SSH MCP Pro · <a href="/privacy">Privacy</a> · <a href="/support">Support</a></footer>
  </main>
</body>
</html>`.replace("__MCP_URL__", mcpUrl),
  );
}
