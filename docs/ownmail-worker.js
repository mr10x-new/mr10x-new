// Cloudflare Email Worker for «إيميل Mr10x».
// Paste this into Cloudflare → Workers → (new worker) and add two variables in its settings:
//   MR10X_SECRET  the same value as OWN_MAIL_SECRET in Railway (Encrypted / Secret)
//   MR10X_URL     https://mr10x.co/api/ownmail/inbound   (optional, this is the default)
// Then in Email → Email Routing → Routing rules, set the Catch-all address to "Send to a Worker"
// and pick this worker. No secret value is written in this file.
export default {
  async email(message, env) {
    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
    const body = raw.slice(0, 120_000);
    const res = await fetch(env.MR10X_URL || 'https://mr10x.co/api/ownmail/inbound', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + env.MR10X_SECRET,
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Mail-To': message.to,
      },
      body,
    });
    if (!res.ok) console.log('mr10x inbound failed', res.status);
  },
};
