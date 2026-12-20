// Self-built zero-fee checkout: Solana Pay USDC -> instant file delivery.
// Deploy: wrangler deploy (Cloudflare free tier). Bind R2 bucket FILES with product zips,
// set secret HMAC_KEY. Routes:
//   GET  /            storefront (HTML, generates per-order reference + Solana Pay link)
//   GET  /check?ref=&pid=  -> {paid, download} verifies on-chain, mints 30-min signed link
//   GET  /dl/:token   -> streams file from R2 after HMAC + expiry + single-use check (KV USED)
import { FILES_B64 } from "./files-embedded.js";
const SELLER = "4nXArTQSRp1BQFe34TnabDDnEpij6AhAes8itbaHrPKN";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const RPC = "https://api.mainnet-beta.solana.com";
const PRODUCTS = {
  "AUDIT-KIT": { title: "Solidity Audit Kit — Checklist, Report Template & Foundry PoC Starters", price: 49, file: "audit-kit.zip" },
  "MEGA-BUNDLE": { title: "AI Freelancer Mega Bundle — 300 Prompts + 50 Python Scripts + 120 SVG Icons", price: 29, file: "mega-bundle.zip" },
  "P2-PYTHON": { title: "50 Python Automation Scripts", price: 19, file: "product2-python-automation-50.zip" },
  "P3-ICONS": { title: "120 SVG Icons — UI Icon Pack", price: 12, file: "product3-svg-icon-pack-120.zip" },
  "P1-PROMPTS": { title: "300 AI Prompts for Freelancers & Small Business", price: 9, file: "product1-ai-prompt-pack-300.zip" },
};
async function rpc(method, params) {
  const r = await fetch(RPC, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json(); return j.result;
}
async function verify(ref, expected) {
  const sigs = await rpc("getSignaturesForAddress", [ref, { limit: 5 }]) || [];
  for (const s of sigs) {
    if (s.err) continue;
    const tx = await rpc("getTransaction", [s.signature, { maxSupportedTransactionVersion: 0, encoding: "jsonParsed" }]);
    if (!tx?.meta) continue;
    const post = tx.meta.postTokenBalances || [], pre = tx.meta.preTokenBalances || [];
    for (const b of post) {
      if (b.mint === USDC_MINT && b.owner === SELLER) {
        const before = (pre.find(p => p.mint === USDC_MINT && p.owner === SELLER)?.uiTokenAmount?.uiAmountString) || "0";
        if (parseFloat(b.uiTokenAmount.uiAmountString) - parseFloat(before) >= expected - 0.001) return s.signature;
      }
    }
  }
  return null;
}
async function hmac(env, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.HMAC_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map(x => x.toString(16).padStart(2, "0")).join("");
}
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/check") {
      const ref = url.searchParams.get("ref"), pid = url.searchParams.get("pid");
      const p = PRODUCTS[pid]; if (!p || !ref) return Response.json({ paid: false, error: "bad params" }, { status: 400 });
      const sig = await verify(ref, p.price);
      if (!sig) return Response.json({ paid: false });
      const exp = Date.now() + 30 * 60 * 1000;
      const token = btoa(JSON.stringify({ pid, ref, exp })) + "." + await hmac(env, pid + ref + exp);
      return Response.json({ paid: true, tx: sig, download: "/dl/" + encodeURIComponent(token) });
    }
    if (url.pathname.startsWith("/dl/")) {
      const token = decodeURIComponent(url.pathname.slice(4));
      const [payload, sig] = token.split(".");
      let data; try { data = JSON.parse(atob(payload)); } catch { return new Response("bad token", { status: 400 }); }
      if (Date.now() > data.exp) return new Response("expired", { status: 410 });
      if (sig !== await hmac(env, data.pid + data.ref + data.exp)) return new Response("bad signature", { status: 403 });
      if (await env.USED.get(data.ref)) return new Response("already redeemed", { status: 410 });
      await env.USED.put(data.ref, "1", { expirationTtl: 86400 });
      const fname = PRODUCTS[data.pid].file;
      if (env.FILES) {
        const obj = await env.FILES.get(fname);
        if (!obj) return new Response("file missing", { status: 500 });
        return new Response(obj.body, { headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${fname}"` } });
      }
      const b64 = FILES_B64[fname];
      if (!b64) return new Response("file missing", { status: 500 });
      const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
      return new Response(bytes, { headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${fname}"` } });
    }
    // storefront
    const items = Object.entries(PRODUCTS).map(([id, p]) => `
      <div class="card"><h3>${p.title}</h3><p>$${p.price} USDC (Solana)</p>
      <button onclick="buy('${id}',${p.price})">Buy with Solana Pay</button><p id="s-${id}"></p></div>`).join("");
    const html = `<!doctype html><meta charset=utf-8><title>steady-auditor-93 store</title>
    <style>body{font-family:system-ui;max-width:720px;margin:40px auto;padding:0 16px}.card{border:1px solid #ddd;border-radius:12px;padding:16px;margin:12px 0}</style>
    <h1>Digital products by steady-auditor-93</h1><p>Pay in USDC on Solana. Download unlocks automatically after payment confirms (~seconds). Services (Solidity audit $300 / Next.js $120 / Python $80): pay the same way with memo SVC-AUDIT / SVC-NEXTJS / SVC-PYTHON, then email 1031837372@qq.com with your tx signature and brief.</p>${items}
    <script>
    function refKey(){const a=new Uint8Array(32);crypto.getRandomValues(a);const A="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";let n=BigInt("0x"+[...a].map(x=>x.toString(16).padStart(2,"0")).join(""));let s="";while(n>0n){s=A[Number(n%58n)]+s;n/=58n}return s}
    async function buy(pid,price){const ref=refKey();const link="solana:${SELLER}?amount="+price+"&spl-token=${USDC_MINT}&reference="+ref+"&label=steady-auditor-93&memo="+pid;const el=document.getElementById("s-"+pid);el.innerHTML='Pay: <a href="'+link+'">'+link+'</a><br>Waiting for payment…';for(let i=0;i<60;i++){await new Promise(r=>setTimeout(r,5000));const j=await (await fetch("/check?ref="+ref+"&pid="+pid)).json();if(j.paid){el.innerHTML='Paid ✓ <a href="'+j.download+'">Download (30 min, single use)</a>';return}}el.textContent="Not seen yet — keep this page open or retry with the same link."}
    </script>`;
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
};
