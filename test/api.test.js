import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.FRONTEND_URL = "https://hustleboard.vercel.app";
process.env.ADMIN_KEY = "test-admin-key";
const { createApp } = await import("../src/app.js");

let server;
let base;
let authToken;

before(async () => {
  server = createApp(undefined, { verifyGoogle: async () => ({ sub: "g-test", email: "test@example.com", name: "Test", picture: "" }) }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const auth = await fetch(`${base}/api/auth/google`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential: "test" }) });
  authToken = (await auth.json()).token;
});

after(() => server.close());

test("health check responds ok", async () => {
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, "ok");
});

test("CORS allows the frontend origin", async () => {
  const res = await fetch(`${base}/api/listings`, {
    headers: { Origin: "https://hustleboard.vercel.app" },
  });
  assert.equal(res.headers.get("access-control-allow-origin"), "https://hustleboard.vercel.app");
});

test("CORS does not allow any other origin", async () => {
  const res = await fetch(`${base}/api/listings`, {
    headers: { Origin: "https://evil.example.com" },
  });
  assert.equal(res.headers.get("access-control-allow-origin"), null);
});

test("listings never expose phone numbers", async () => {
  const res = await fetch(`${base}/api/listings`);
  const { listings } = await res.json();
  for (const listing of listings) {
    assert.equal("whatsapp" in listing, false);
    assert.equal("reports" in listing, false);
    assert.equal("reportDetails" in listing, false);
  }
});

test("post a gig, reveal contact, report, admin delete", async () => {
  const created = await fetch(`${base}/api/listings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({
      title: "Website for your student brand",
      category: "Design",
      price: 25000,
      description: "One-page website with your products and WhatsApp order button.",
      seller: "Test Seller",
      whatsapp: "0803 123 4567",
      location: "Hostel area",
    }),
  });
  assert.equal(created.status, 201);
  const listing = await created.json();
  assert.equal("whatsapp" in listing, false);

  const contact = await fetch(`${base}/api/listings/${listing.id}/contact`, {
    headers: { "x-visitor-id": "visitor-a" },
  });
  const contactBody = await contact.json();
  assert.ok(contactBody.whatsappUrl.startsWith("https://wa.me/2348031234567"));
  assert.equal(contactBody.interest, 1);

  // Same visitor again: interest must not double count.
  const again = await fetch(`${base}/api/listings/${listing.id}/contact`, {
    headers: { "x-visitor-id": "visitor-a" },
  });
  assert.equal((await again.json()).interest, 1);
  const other = await fetch(`${base}/api/listings/${listing.id}/contact`, {
    headers: { "x-visitor-id": "visitor-b" },
  });
  assert.equal((await other.json()).interest, 2);

  const reported = await fetch(`${base}/api/listings/${listing.id}/report`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "Asked for payment upfront then stopped replying" }),
  });
  assert.equal((await reported.json()).reports, 1);

  const badReason = await fetch(`${base}/api/listings/${listing.id}/report`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "x" }),
  });
  assert.equal(badReason.status, 400);

  const reportsDenied = await fetch(`${base}/api/admin/reports`);
  assert.equal(reportsDenied.status, 401);

  const reportsRes = await fetch(`${base}/api/admin/reports`, {
    headers: { "x-admin-key": "test-admin-key" },
  });
  const reportsBody = await reportsRes.json();
  const mine = reportsBody.listings.find((l) => l.id === listing.id);
  assert.equal(mine.reportDetails[0].reason, "Asked for payment upfront then stopped replying");

  const denied = await fetch(`${base}/api/listings/${listing.id}`, { method: "DELETE" });
  assert.equal(denied.status, 401);

  const deleted = await fetch(`${base}/api/listings/${listing.id}`, {
    method: "DELETE",
    headers: { "x-admin-key": "test-admin-key" },
  });
  assert.equal(deleted.status, 204);
});

test("seller manages own gig with private token, handshake unlocks review", async () => {
  const created = await fetch(`${base}/api/listings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({
      title: "Braids by Tola", category: "Hair & Beauty", price: 7000,
      description: "Neat braids, hostel service.", seller: "Tola",
      whatsapp: "0803 555 0101", location: "Female hostel",
    }),
  });
  const listing = await created.json();
  assert.ok(listing.manageToken);

  const editDenied = await fetch(`${base}/api/listings/${listing.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ price: 1 }),
  });
  assert.equal(editDenied.status, 401);

  const edited = await fetch(`${base}/api/listings/${listing.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "x-manage-token": listing.manageToken },
    body: JSON.stringify({ price: 6500 }),
  });
  assert.equal((await edited.json()).price, 6500);

  // Review before handshake is refused.
  const earlyReview = await fetch(`${base}/api/listings/${listing.id}/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: "0000", rating: 5, text: "Great" }),
  });
  assert.equal(earlyReview.status, 403);

  const hs = await fetch(`${base}/api/listings/${listing.id}/handshake`, {
    method: "POST", headers: { "x-visitor-id": "buyer-a" },
  });
  const { code } = await hs.json();
  assert.match(code, /^\d{4}$/);

  // Same buyer tapping Chat again gets the same live code.
  const hsAgain = await fetch(`${base}/api/listings/${listing.id}/handshake`, {
    method: "POST", headers: { "x-visitor-id": "buyer-a" },
  });
  assert.equal((await hsAgain.json()).code, code);

  const wrong = await fetch(`${base}/api/listings/${listing.id}/handshake/confirm`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-manage-token": listing.manageToken },
    body: JSON.stringify({ code: "0000" === code ? "1111" : "0000" }),
  });
  assert.equal(wrong.status, 400);

  const faked = await fetch(`${base}/api/listings/${listing.id}/handshake/confirm`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-visitor-id": "buyer-a" },
    body: JSON.stringify({ code }),
  });
  assert.equal(faked.status, 401, "a buyer cannot confirm their own code");

  const confirmed = await fetch(`${base}/api/listings/${listing.id}/handshake/confirm`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-manage-token": listing.manageToken },
    body: JSON.stringify({ code }),
  });
  assert.equal((await confirmed.json()).completedJobs, 1);

  const reviewed = await fetch(`${base}/api/listings/${listing.id}/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-visitor-id": "buyer-a" },
    body: JSON.stringify({ code, rating: 5, text: "Neat work, finished early" }),
  });
  const reviewedBody = await reviewed.json();
  assert.equal(reviewedBody.rating, 5);
  assert.equal(reviewedBody.reviewCount, 1);
  assert.equal(reviewedBody.completedJobs, 1);

  // Same buyer, second job: confirms but does not inflate the badge.
  const hs2 = await fetch(`${base}/api/listings/${listing.id}/handshake`, {
    method: "POST", headers: { "x-visitor-id": "buyer-a" },
  });
  const code2 = (await hs2.json()).code;
  const confirmed2 = await fetch(`${base}/api/listings/${listing.id}/handshake/confirm`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-manage-token": listing.manageToken },
    body: JSON.stringify({ code: code2 }),
  });
  const confirmed2Body = await confirmed2.json();
  assert.equal(confirmed2Body.counted, false);
  assert.equal(confirmed2Body.completedJobs, 1);
});

test("I-need requests: post, contact once per visitor, delete with token", async () => {
  const created = await fetch(`${base}/api/requests`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({
      title: "Need braids by Friday", category: "Hair & Beauty",
      budget: 7000, buyer: "Ada", whatsapp: "0803 555 0202", hours: 20,
    }),
  });
  assert.equal(created.status, 201);
  const request = await created.json();
  assert.equal("whatsapp" in request, false);

  const list = await (await fetch(`${base}/api/requests`)).json();
  assert.ok(list.requests.some((r) => r.id === request.id));

  const contact = await fetch(`${base}/api/requests/${request.id}/contact`, {
    headers: { "x-visitor-id": "seller-a" },
  });
  assert.equal((await contact.json()).responses, 1);
  const again = await fetch(`${base}/api/requests/${request.id}/contact`, {
    headers: { "x-visitor-id": "seller-a" },
  });
  assert.equal((await again.json()).responses, 1);

  const deleted = await fetch(`${base}/api/requests/${request.id}`, {
    method: "DELETE",
    headers: { "x-manage-token": request.manageToken },
  });
  assert.equal(deleted.status, 204);
});

test("rejects invalid input", async () => {
  const badPhone = await fetch(`${base}/api/listings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({
      title: "X", category: "Design", price: 1000,
      description: "Y", seller: "Z", whatsapp: "12345",
    }),
  });
  assert.equal(badPhone.status, 400);

  const badCategory = await fetch(`${base}/api/listings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({
      title: "X", category: "Spaceships", price: 1000,
      description: "Y", seller: "Z", whatsapp: "08031234567",
    }),
  });
  assert.equal(badCategory.status, 400);
});

test("search, category filter and price sort work", async () => {
  const { listings } = await (await fetch(`${base}/api/listings?category=Food`)).json();
  assert.ok(listings.every((l) => l.category === "Food"));

  const sorted = await (await fetch(`${base}/api/listings?sort=price-asc`)).json();
  const prices = sorted.listings.map((l) => l.price);
  assert.deepEqual(prices, [...prices].sort((a, b) => a - b));
});

test("department and level are public, matric is private and hashed", async () => {
  const created = await fetch(`${base}/api/listings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({
      title: "Data analysis help", category: "Tutoring", price: 5000,
      description: "SPSS and Excel help for final year projects.",
      seller: "Tobi", whatsapp: "0803 555 1234", location: "Library",
      department: "Computer Science", level: "300", matric: "ACU/2023/1234",
    }),
  });
  const body = await created.json();
  assert.equal(created.status, 201);
  assert.equal(body.department, "Computer Science");
  assert.equal(body.level, "300");
  assert.equal(body.matricOnFile, true);
  assert.equal(body.identityVerified, false);
  assert.equal(JSON.stringify(body).includes("ACU"), false);
  assert.equal("matricHash" in body, false);

  const verifyNoKey = await fetch(`${base}/api/admin/listings/${body.id}/verify`, { method: "POST" });
  assert.equal(verifyNoKey.status, 401);
});

test("google seller sign-in owns gigs without manage token", async () => {
  const app = createApp(
    { initial: null, save: async () => {} },
    { verifyGoogle: async () => ({ sub: "g-123", email: "ade@example.com", name: "Ade", picture: "" }) },
  );
  const srv = app.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  try {
    const auth = await fetch(`${b}/api/auth/google`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credential: "fake" }),
    });
    const { token, user } = await auth.json();
    assert.equal(user.email, "ade@example.com");

    const created = await fetch(`${b}/api/listings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        title: "Logo design", category: "Design", price: 10000,
        description: "Clean logo in 48 hours.", seller: "Ade",
        whatsapp: "0803 123 4567", location: "ACU campus",
      }),
    });
    const listing = await created.json();
    assert.equal("ownerSub" in listing, false);

    // Signed-in owner can confirm and edit with no manage token.
    const hs = await fetch(`${b}/api/listings/${listing.id}/handshake`, {
      method: "POST", headers: { "x-visitor-id": "buyer-1" },
    });
    const { code } = await hs.json();
    const confirmed = await fetch(`${b}/api/listings/${listing.id}/handshake/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ code }),
    });
    assert.equal((await confirmed.json()).completedJobs, 1);

    const me = await fetch(`${b}/api/auth/me`, { headers: { authorization: `Bearer ${token}` } });
    assert.deepEqual((await me.json()).myListings, [listing.id]);
  } finally {
    srv.close();
  }
});

test("a whole class on one Wi-Fi can use the board", async () => {
  const srv = createApp({ initial: null, save: async () => {} }).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const hit = (path) => fetch(`${b}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  try {
    for (let i = 0; i < 100; i++) assert.notEqual((await hit("/api/listings/x/handshake")).status, 429);
    for (let i = 0; i < 40; i++) assert.notEqual((await hit("/api/requests")).status, 429);
    assert.equal((await hit("/api/requests")).status, 429);
  } finally {
    srv.close();
  }
});
