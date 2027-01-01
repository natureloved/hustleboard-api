import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.FRONTEND_URL = "https://hustleboard.vercel.app";
process.env.ADMIN_KEY = "test-admin-key";
const { createApp } = await import("../src/app.js");

let server;
let base;

before(async () => {
  server = createApp().listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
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
  assert.ok(listings.length > 0);
  for (const listing of listings) {
    assert.equal("whatsapp" in listing, false);
    assert.equal("reports" in listing, false);
    assert.equal("reportDetails" in listing, false);
  }
});

test("post a gig, reveal contact, report, admin delete", async () => {
  const created = await fetch(`${base}/api/listings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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

  const contact = await fetch(`${base}/api/listings/${listing.id}/contact`);
  const contactBody = await contact.json();
  assert.equal(contactBody.demo, false);
  assert.ok(contactBody.whatsappUrl.startsWith("https://wa.me/2348031234567"));
  assert.equal(contactBody.interest, 1);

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

test("demo listing contact explains itself", async () => {
  const { listings } = await (await fetch(`${base}/api/listings`)).json();
  const demo = listings.find((l) => l.demo);
  const res = await fetch(`${base}/api/listings/${demo.id}/contact`);
  const body = await res.json();
  assert.equal(body.demo, true);
  assert.equal(body.whatsappUrl, undefined);
});

test("rejects invalid input", async () => {
  const badPhone = await fetch(`${base}/api/listings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "X", category: "Design", price: 1000,
      description: "Y", seller: "Z", whatsapp: "12345",
    }),
  });
  assert.equal(badPhone.status, 400);

  const badCategory = await fetch(`${base}/api/listings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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
