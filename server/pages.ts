/** Public pages: login/paywall gate and post-checkout welcome (key reveal). */

const SHELL = (title: string, body: string) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title} — Syzygy Research Preview</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
         background: #020617; color: #e2e8f0; min-height: 100vh;
         display: flex; align-items: center; justify-content: center; padding: 24px; }
  .card { width: 100%; max-width: 440px; background: #0f172a; border: 1px solid #1e293b;
          border-radius: 16px; padding: 36px 32px; box-shadow: 0 25px 50px -12px rgba(0,0,0,.6); }
  .brand { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; }
  .orb { width: 40px; height: 40px; border-radius: 50%;
         background: radial-gradient(circle at 35% 35%, #67e8f9, #0ea5e9 55%, #1e1b4b);
         box-shadow: 0 0 24px rgba(34,211,238,.45); }
  h1 { font-size: 22px; font-weight: 700; letter-spacing: -.01em; }
  .sub { color: #94a3b8; font-size: 13.5px; margin: 10px 0 24px; line-height: 1.55; }
  label { display: block; font-size: 12px; font-weight: 600; color: #94a3b8;
          text-transform: uppercase; letter-spacing: .06em; margin: 14px 0 6px; }
  input { width: 100%; padding: 11px 13px; border-radius: 10px; border: 1px solid #334155;
          background: #020617; color: #f1f5f9; font-size: 14px; font-family: ui-monospace, monospace; }
  input:focus { outline: none; border-color: #0ea5e9; box-shadow: 0 0 0 3px rgba(14,165,233,.18); }
  .btn { width: 100%; margin-top: 20px; padding: 12px; border: none; border-radius: 10px;
         font-size: 15px; font-weight: 700; cursor: pointer; transition: filter .15s; }
  .btn-primary { background: linear-gradient(135deg, #0ea5e9, #6366f1); color: #fff; }
  .btn-primary:hover { filter: brightness(1.12); }
  .btn-ghost { background: transparent; color: #7dd3fc; border: 1px solid #1e40af; margin-top: 10px; }
  .btn-ghost:hover { background: rgba(14,165,233,.08); }
  .err { display: none; margin-top: 14px; padding: 10px 12px; border-radius: 8px;
         background: rgba(239,68,68,.1); border: 1px solid rgba(239,68,68,.35);
         color: #fca5a5; font-size: 13px; }
  .divider { display: flex; align-items: center; gap: 12px; margin: 22px 0 4px; color: #475569; font-size: 12px; }
  .divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: #1e293b; }
  .price { text-align: center; color: #94a3b8; font-size: 13px; margin-top: 14px; }
  .price strong { color: #f1f5f9; font-size: 20px; }
  .keybox { margin-top: 16px; padding: 14px; border-radius: 10px; background: #020617;
            border: 1px dashed #0ea5e9; font-family: ui-monospace, monospace; font-size: 12.5px;
            word-break: break-all; color: #7dd3fc; user-select: all; }
  .warn { margin-top: 14px; font-size: 12.5px; color: #fbbf24; line-height: 1.5; }
  .note { margin-top: 18px; font-size: 12px; color: #64748b; line-height: 1.6; text-align: center; }
  a { color: #7dd3fc; }
</style>
</head>
<body>
<div class="card">
  ${body}
</div>
<script>
  async function postJSON(url, data) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }
</script>
</body>
</html>`;

export function loginPage(cancelled: boolean): string {
  return SHELL('Access', `
    <div class="brand"><div class="orb"></div><h1>Syzygy Research Preview</h1></div>
    <p class="sub">Planetary Manifold Telemetry workbench (HRM 4.0). Subscriber access only —
    use the engine in your browser. No code leaves this server.</p>
    ${cancelled ? `<div class="err" style="display:block">Checkout was cancelled. No charge was made.</div>` : ``}
    <div class="err" id="err"></div>
    <form id="f">
      <label for="email">Email</label>
      <input id="email" type="email" autocomplete="email" placeholder="you@lab.org" required />
      <label for="key">Subscriber key</label>
      <input id="key" type="password" autocomplete="current-password" placeholder="syz_…" required />
      <button class="btn btn-primary" type="submit">Enter workbench</button>
    </form>
    <div class="divider">new here?</div>
    <button class="btn btn-ghost" id="sub">Subscribe — $99/mo</button>
    <p class="price"><strong>$99</strong> / month · cancel anytime</p>
    <p class="note">Your subscriber key is provisioned automatically after checkout.</p>
    <script>
      document.getElementById('f').addEventListener('submit', async (e) => {
        e.preventDefault();
        const err = document.getElementById('err'); err.style.display = 'none';
        const email = document.getElementById('email').value.trim();
        const key = document.getElementById('key').value.trim();
        const { status, body } = await postJSON('/api/auth/login', { email, key });
        if (status === 200 && body.ok) { location.href = '/'; return; }
        err.textContent = body.error || 'Login failed. Check your email and subscriber key.';
        err.style.display = 'block';
      });
      document.getElementById('sub').addEventListener('click', async () => {
        const btn = document.getElementById('sub'); btn.disabled = true; btn.textContent = '…';
        const { status, body } = await postJSON('/api/checkout', {});
        if (status === 200 && body.url) { location.href = body.url; return; }
        btn.disabled = false; btn.textContent = 'Subscribe — $99/mo';
        const err = document.getElementById('err');
        err.textContent = body.error || 'Could not start checkout. Try again.';
        err.style.display = 'block';
      });
    </script>`);
}

export function welcomePage(email: string, key: string | null): string {
  const keyBlock = key
    ? `<div class="keybox">${key}</div>
       <p class="warn">Save this key now — it is shown once. You'll use it with your email to sign in.</p>`
    : `<div class="err" style="display:block">We couldn't locate a provisioned key for ${email}.
       Your subscription is active; contact support with your checkout email and we'll issue your key.</div>`;
  return SHELL('Welcome', `
    <div class="brand"><div class="orb"></div><h1>You're in, researcher.</h1></div>
    <p class="sub">Subscription active for <strong style="color:#f1f5f9">${email}</strong>.
    Here is your subscriber key:</p>
    ${keyBlock}
    <a href="/login"><button class="btn btn-primary" style="margin-top:22px">Go to sign in</button></a>
    <p class="note">Use-only access: the workbench runs on our servers. Keys are personal — don't share yours.</p>`);
}
