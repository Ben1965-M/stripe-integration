import Stripe from "stripe";
import fetch from "node-fetch";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: "2024-06-20" });

export const config = { api: { bodyParser: false } };

async function rawBody(req) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).send("Method Not Allowed");

  let buf;
  try { buf = await rawBody(req); }
  catch (e) { console.error("Raw body error:", e); return res.status(400).send("Invalid body"); }

  const sig = req.headers["stripe-signature"];
  let event;
  try {
    event = stripe.webhooks.constructEvent(buf, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error("Signature verification failed:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === "checkout.session.completed") {
    const s = event.data.object;
    const email = s.customer_details?.email || s.customer_email || null;
    const name = s.customer_details?.name || null;
    const productTier = s?.metadata?.productTier || null;

    if (!email) return res.status(200).json({ ok: true, skipped: "missing_email" });

    try {
      await upsertBrevo({ email, name, listId: process.env.BREVO_LIST_ID, productTier });
      await callWix({ email, name, roleId: "YOUR_WIX_PAIDMEMBER_ROLE_ID" });
      return res.status(200).json({ ok: true });
    } catch (e) {
      console.error("Post-processing error:", e);
      return res.status(200).json({ ok: false, error: String(e) });
    }
  }

  return res.status(200).json({ ok: true, ignored: event.type });
}

async function upsertBrevo({ email, name, listId, productTier }) {
  const [first, ...rest] = (name || "").split(" ");
  const last = rest.join(" ");
  const headers = { "Content-Type": "application/json", "api-key": process.env.BREVO_API_KEY };

  const create = await fetch("https://api.brevo.com/v3/contacts", {
    method: "POST",
    headers,
    body: JSON.stringify({
      email,
      listIds: listId ? [Number(listId)] : [],
      updateEnabled: true,
      attributes: { FIRSTNAME: first || undefined, LASTNAME: last || undefined, PRODUCT_TIER: productTier || undefined }
    })
  });

  if (create.ok || create.status === 204) return;

  const detail = await create.json().catch(() => ({}));
  if (create.status === 400 && String(detail?.message || "").includes("exists")) {
    const upd = await fetch(`https://api.brevo.com/v3/contacts/${encodeURIComponent(email)}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        listIds: listId ? [Number(listId)] : [],
        attributes: { FIRSTNAME: first || undefined, LASTNAME: last || undefined, PRODUCT_TIER: productTier || undefined }
      })
    });
    if (!upd.ok) throw new Error(`Brevo update failed: ${upd.status} ${await upd.text()}`);
  } else {
    throw new Error(`Brevo create failed: ${create.status} ${JSON.stringify(detail)}`);
  }
}

async function callWix({ email, name, roleId }) {
  const resp = await fetch(process.env.WIX_ENDPOINT_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-shared-secret": process.env.WIX_SHARED_SECRET },
    body: JSON.stringify({ email, name, roleId })
  });
  if (!resp.ok) throw new Error(`Wix endpoint failed: ${resp.status} ${await resp.text()}`);
}
