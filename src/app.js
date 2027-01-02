import express from "express";
import cors from "cors";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

/**
 * HustleBoard API: campus gigs and services for ACU students.
 *
 * CORS rule: exactly ONE browser origin may read this API, the
 * HustleBoard frontend, from the FRONTEND_URL environment variable.
 * No "*", no extra origins.
 *
 * Privacy rule: WhatsApp numbers are never in list responses. The
 * frontend calls the contact endpoint to reveal one, which also counts
 * interest, once per visitor.
 *
 * Trust rule: a completed job needs a handshake. The buyer gets a
 * 4-digit code, the seller enters it, completedJobs goes up, and only
 * then can that buyer review. HustleBoard never holds money.
 */
const FRONTEND_URL = process.env.FRONTEND_URL?.replace(/\/$/, "");

export const CATEGORIES = [
  "Design",
  "Tutoring",
  "Hair & Beauty",
  "Repairs",
  "Typing & Printing",
  "Photography",
  "Food",
  "Other",
];

function normalizePhone(raw) {
  const digits = String(raw ?? "").replace(/[\s-]/g, "");
  const match = digits.match(/^(?:\+234|234|0)([789][01]\d{8})$/);
  return match ? `234${match[1]}` : null;
}

const hash = (value) => createHash("sha256").update(String(value)).digest("hex");
const newToken = () => randomBytes(24).toString("base64url");

function publicListing(l) {
  const { whatsapp, reports, reportDetails, manageTokenHash, visitors, completedBy, matricHash, ownerSub, ...rest } = l;
  const reviews = l.reviews ?? [];
  return {
    ...rest,
    matricOnFile: Boolean(matricHash),
    identityVerified: Boolean(l.identityVerified),
    department: l.department ?? "",
    level: l.level ?? "",
    reviewCount: reviews.length,
    rating: reviews.length
      ? Math.round((reviews.reduce((s, r) => s + r.rating, 0) / reviews.length) * 10) / 10
      : null,
  };
}

function publicRequest(r) {
  const { whatsapp, manageTokenHash, visitors, ...rest } = r;
  return rest;
}

function validateListingInput(body, partial = false) {
  const { title, category, price, description, seller, whatsapp, location, department, level, matric } = body ?? {};
  const out = {};
  if (!partial || title !== undefined) {
    if (!title?.trim() || title.trim().length > 90) return { error: "title is required, 90 characters or less" };
    out.title = title.trim();
  }
  if (!partial || description !== undefined) {
    if (!description?.trim() || description.trim().length > 400) return { error: "description is required, 400 characters or less" };
    out.description = description.trim();
  }
  if (!partial || seller !== undefined) {
    if (!seller?.trim()) return { error: "seller is required" };
    out.seller = seller.trim();
  }
  if (!partial || category !== undefined) {
    if (!CATEGORIES.includes(category)) return { error: `category must be one of: ${CATEGORIES.join(", ")}` };
    out.category = category;
  }
  if (!partial || price !== undefined) {
    const priceNumber = Number(price);
    if (!Number.isInteger(priceNumber) || priceNumber <= 0 || priceNumber > 10_000_000) {
      return { error: "price must be a whole naira amount above 0" };
    }
    out.price = priceNumber;
  }
  if (!partial || whatsapp !== undefined) {
    const phone = normalizePhone(whatsapp);
    if (!phone) return { error: "whatsapp must be a valid Nigerian number, e.g. 0803 123 4567" };
    out.whatsapp = phone;
  }
  if (location !== undefined) out.location = String(location).trim().slice(0, 60);
  if (department !== undefined) out.department = String(department).trim().slice(0, 60);
  if (level !== undefined) {
    const allowed = ["", "100", "200", "300", "400", "500", "600"];
    if (!allowed.includes(String(level))) return { error: "level must be 100 to 600" };
    out.level = String(level);
  }
  // Matric is private: only its hash is stored, it is never returned.
  if (matric !== undefined && String(matric).trim()) {
    const normalized = String(matric).trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (normalized.length < 5 || normalized.length > 20) return { error: "matric number looks too short" };
    out.matricHash = hash(normalized);
  }
  return { value: out };
}

export function createApp(store = { initial: null, save: async () => {} }, options = {}) {
  const app = express();
  app.set("trust proxy", 1); // Render sits behind one proxy hop
  // Per IP, and a whole campus can share one Wi-Fi address: keep these generous.
  const ipHits = new Map();
  const rateLimit = (bucket, max, windowMs) => (req, res, next) => {
    const key = `${bucket}:${req.ip}`;
    const now = Date.now();
    const hits = (ipHits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (hits.length >= max) return res.status(429).json({ error: "too many requests, try again shortly" });
    hits.push(now); ipHits.set(key, hits);
    return next();
  };

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true);
        return callback(null, origin === FRONTEND_URL);
      },
      methods: ["GET", "POST", "PATCH", "DELETE"],
    }),
  );
  app.use(express.json({ limit: "100kb" }));

  // Board state, restored from Postgres when available. No demo seeds:
  // the board shows real gigs only, honest empty state until students post.
  const revive = (items) => (items ?? []).map((l) => ({
    ...l,
    visitors: new Set(l.visitors ?? []),
    completedBy: new Set(l.completedBy ?? []),
  }));
  let listings = revive(store.initial?.listings);
  let requests = revive(store.initial?.requests);
  const handshakes = new Map(Object.entries(store.initial?.handshakes ?? {}));
  const users = new Map(Object.entries(store.initial?.users ?? {})); // google sub -> profile

  const snapshot = () => ({
    listings: listings.map((l) => ({ ...l, visitors: [...l.visitors], completedBy: [...l.completedBy] })),
    requests: requests.map((r) => ({ ...r, visitors: [...(r.visitors ?? [])], completedBy: undefined })),
    handshakes: Object.fromEntries(handshakes),
    users: Object.fromEntries(users),
  });
  // Write through after every successful mutation.
  app.use((req, res, next) => {
    if (req.method !== "GET") {
      res.on("finish", () => {
        if (res.statusCode < 400) store.save(snapshot());
      });
    }
    next();
  });

  const isAdmin = (req) => {
    const adminKey = process.env.ADMIN_KEY;
    return Boolean(adminKey) && req.get("x-admin-key") === adminKey;
  };
  // Seller sessions: Google verifies identity, we issue a 30-day HMAC
  // session token. No passwords are ever stored.
  const sessionSecret = process.env.SESSION_SECRET || process.env.ADMIN_KEY || "dev-only-secret";
  const signSession = (sub) => {
    const payload = Buffer.from(JSON.stringify({ sub, exp: Date.now() + 30 * 24 * 3600_000 })).toString("base64url");
    const sig = createHmac("sha256", sessionSecret).update(payload).digest("base64url");
    return `${payload}.${sig}`;
  };
  const currentUser = (req) => {
    const token = (req.get("authorization") ?? "").replace(/^Bearer /, "");
    const [payload, sig] = token.split(".");
    if (!payload || !sig) return null;
    const expected = createHmac("sha256", sessionSecret).update(payload).digest("base64url");
    if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, "base64url").toString());
      if (data.exp < Date.now()) return null;
      return users.get(data.sub) ?? null;
    } catch { return null; }
  };
  const ownsListing = (req, listing) => {
    const user = currentUser(req);
    if (user && listing.ownerSub === user.sub) return true;
    return Boolean(req.get("x-manage-token")) &&
      listing.manageTokenHash === hash(req.get("x-manage-token"));
  };

  const verifyGoogle = options.verifyGoogle ?? (async (credential) => {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    if (!clientId) throw new Error("sign-in is not configured yet");
    const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
    if (!res.ok) throw new Error("invalid Google credential");
    const info = await res.json();
    if (info.aud !== clientId || info.email_verified !== "true") throw new Error("invalid Google credential");
    return { sub: info.sub, email: info.email, name: info.name ?? "", picture: info.picture ?? "" };
  });

  app.post("/api/auth/google", async (req, res) => {
    try {
      const profile = await verifyGoogle(String(req.body?.credential ?? ""));
      const user = { ...profile, createdAt: users.get(profile.sub)?.createdAt ?? new Date().toISOString() };
      users.set(profile.sub, user);
      store.save(snapshot());
      return res.json({ token: signSession(profile.sub), user: { email: user.email, name: user.name, picture: user.picture } });
    } catch (err) {
      return res.status(401).json({ error: err.message });
    }
  });

  app.get("/api/auth/me", (req, res) => {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: "not signed in" });
    return res.json({
      user: { email: user.email, name: user.name, picture: user.picture },
      myListings: listings.filter((l) => l.ownerSub === user.sub).map((l) => l.id),
    });
  });

  // Attach an existing gig to your account. Needs the private edit token,
  // so only the real seller can claim it.
  app.post("/api/listings/:id/claim", (req, res) => {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: "sign in first" });
    const listing = listings.find((l) => l.id === req.params.id);
    if (!listing) return res.status(404).json({ error: "listing not found" });
    if (!ownsListing(req, listing)) return res.status(401).json({ error: "manage token required" });
    listing.ownerSub = user.sub;
    return res.json(publicListing(listing));
  });

  app.get("/", (_req, res) => {
    res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HustleBoard API</title>
<style>
  body { font-family: system-ui, sans-serif; background: #f7f5ee; color: #14201a;
         max-width: 640px; margin: 48px auto; padding: 0 20px; line-height: 1.6; }
  h1 span { color: #0f7a3d; }
  a { color: #0f7a3d; font-weight: 700; }
  code { background: #fff; border: 1px solid #e2ded0; border-radius: 6px; padding: 2px 7px; }
  li { margin: 8px 0; }
</style></head><body>
<h1>Hustle<span>Board</span> API</h1>
<p>This is the backend for HustleBoard, running in Docker on Render.
CORS allows only the frontend origin.</p>
<p><a href="https://hustleboard-web.vercel.app">Open the HustleBoard app</a></p>
<ul>
  <li><code>GET /api/health</code> service status</li>
  <li><code>GET /api/listings</code> gigs on the board</li>
  <li><code>GET /api/requests</code> I-need board</li>
  <li><code>GET /api/categories</code> categories</li>
</ul>
</body></html>`);
  });

  app.get(["/health", "/api/health"], (_req, res) => {
    res.json({ status: "ok", service: "hustleboard-api", time: new Date().toISOString() });
  });

  app.get("/api/categories", (_req, res) => {
    res.json({ categories: CATEGORIES });
  });

  app.get("/api/listings", (req, res) => {
    const { search = "", category = "", sort = "new", maxPrice = "" } = req.query;
    const q = String(search).toLowerCase();
    const cap = Number(maxPrice) > 0 ? Number(maxPrice) : null;
    let result = listings.filter((l) => {
      if (category && l.category !== category) return false;
      if (cap && l.price > cap) return false;
      if (q && !`${l.title} ${l.description} ${l.seller} ${l.category}`.toLowerCase().includes(q)) return false;
      return true;
    });
    if (sort === "price-asc") result = [...result].sort((a, b) => a.price - b.price);
    else if (sort === "price-desc") result = [...result].sort((a, b) => b.price - a.price);
    else result = [...result].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json({ count: result.length, listings: result.map(publicListing) });
  });

  const postHits = new Map();
  app.post("/api/listings", (req, res) => {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: "sign in with Google to post a gig" });
    const now = Date.now();
    const hits = (postHits.get(user.sub) ?? []).filter((t) => now - t < 3600_000);
    if (hits.length >= 10) return res.status(429).json({ error: "too many gigs this hour, try again later" });
    hits.push(now); postHits.set(user.sub, hits);
    const { value, error } = validateListingInput(req.body);
    if (error) return res.status(400).json({ error });
    const manageToken = newToken();
    const listing = {
      id: randomUUID(),
      ...value,
      location: value.location ?? "",
      department: value.department ?? "",
      level: value.level ?? "",
      identityVerified: false,
      ownerSub: currentUser(req)?.sub ?? null,
      interest: 0,
      visitors: new Set(),
      reports: 0,
      reportDetails: [],
      completedJobs: 0,
      completedBy: new Set(),
      reviews: [],
      manageTokenHash: hash(manageToken),
      createdAt: new Date().toISOString(),
    };
    listings = [listing, ...listings];
    // The manage token is shown once. The seller's browser keeps it;
    // it is the private edit link for this gig.
    return res.status(201).json({ ...publicListing(listing), manageToken });
  });

  app.patch("/api/listings/:id", (req, res) => {
    const listing = listings.find((l) => l.id === req.params.id);
    if (!listing) return res.status(404).json({ error: "listing not found" });
    if (!ownsListing(req, listing) && !isAdmin(req)) {
      return res.status(401).json({ error: "manage token required" });
    }
    const { value, error } = validateListingInput(req.body, true);
    if (error) return res.status(400).json({ error });
    const identityChanged =
      (value.seller !== undefined && value.seller !== listing.seller) ||
      (value.whatsapp !== undefined && value.whatsapp !== listing.whatsapp);
    Object.assign(listing, value);
    if (identityChanged) listing.identityVerified = false;
    return res.json(publicListing(listing));
  });

  app.get("/api/listings/:id/contact", (req, res) => {
    const listing = listings.find((l) => l.id === req.params.id);
    if (!listing) return res.status(404).json({ error: "listing not found" });
    const visitor = String(req.get("x-visitor-id") ?? "").slice(0, 80);
    if (visitor && !listing.visitors.has(visitor)) {
      listing.visitors.add(visitor);
      listing.interest += 1;
      store.save(snapshot()); // this route is a GET, so the write-through above skips it
    } else if (!visitor) {
      listing.interest += 1;
    }
    const text = encodeURIComponent(`Hi ${listing.seller}, I saw your HustleBoard listing: "${listing.title}". Is it available?`);
    return res.json({
      whatsappUrl: `https://wa.me/${listing.whatsapp}?text=${text}`,
      interest: listing.interest,
    });
  });

  // Handshake: buyer creates a code, seller confirms it, buyer reviews.
  app.post("/api/listings/:id/handshake", rateLimit("handshake", 300, 3600_000), (req, res) => {
    const listing = listings.find((l) => l.id === req.params.id);
    if (!listing) return res.status(404).json({ error: "listing not found" });
    const visitor = String(req.get("x-visitor-id") ?? "").slice(0, 80);
    // One live code per buyer per gig: tapping Chat again returns the
    // same code instead of minting a new one.
    const now = Date.now();
    for (const [code, entry] of handshakes) {
      const expired = entry.expiresAt && entry.expiresAt < now;
      if (expired || entry.status === "reviewed") { handshakes.delete(code); continue; }
      if (entry.listingId === listing.id && entry.visitor === visitor && entry.status === "pending") {
        return res.json({ code, status: entry.status });
      }
    }
    let code = null;
    for (let attempt = 0; attempt < 200 && !code; attempt += 1) {
      const candidate = String(Math.floor(1000 + Math.random() * 9000));
      if (!handshakes.has(candidate)) code = candidate;
    }
    if (!code) return res.status(503).json({ error: "too many open codes right now, try again shortly" });
    handshakes.set(code, {
      listingId: listing.id, visitor, status: "pending",
      createdAt: Date.now(), expiresAt: Date.now() + 7 * 24 * 3600_000,
    });
    return res.status(201).json({ code, status: "pending" });
  });

  app.get("/api/handshake/:code", (req, res) => {
    const entry = handshakes.get(req.params.code);
    if (!entry) return res.status(404).json({ error: "code not found" });
    return res.json({ status: entry.status, listingId: entry.listingId });
  });

  app.post("/api/listings/:id/handshake/confirm", (req, res) => {
    const listing = listings.find((l) => l.id === req.params.id);
    if (!listing) return res.status(404).json({ error: "listing not found" });
    // Only the seller may confirm. Without this, a buyer could confirm their
    // own code and fake both badges and reviews.
    if (!ownsListing(req, listing)) {
      return res.status(401).json({ error: "only the seller of this gig can confirm a code" });
    }
    const entry = handshakes.get(String(req.body?.code ?? ""));
    if (!entry || entry.listingId !== listing.id) {
      return res.status(400).json({ error: "that code does not match this gig" });
    }
    if (entry.status !== "pending") {
      return res.status(400).json({ error: "that code was already used" });
    }
    if (entry.expiresAt && entry.expiresAt < Date.now()) {
      return res.status(400).json({ error: "that code expired, ask the buyer for a fresh one" });
    }
    entry.status = "confirmed";
    // One badge per buyer per seller: repeat jobs from the same buyer
    // still confirm and can be reviewed, but do not inflate the badge.
    const counted = !entry.visitor || !listing.completedBy.has(entry.visitor);
    if (counted) {
      listing.completedJobs += 1;
      if (entry.visitor) listing.completedBy.add(entry.visitor);
    }
    return res.json({ confirmed: true, counted, completedJobs: listing.completedJobs });
  });

  app.post("/api/listings/:id/reviews", (req, res) => {
    const listing = listings.find((l) => l.id === req.params.id);
    if (!listing) return res.status(404).json({ error: "listing not found" });
    const entry = handshakes.get(String(req.body?.code ?? ""));
    const visitor = String(req.get("x-visitor-id") ?? "").slice(0, 80);
    if (!entry || entry.listingId !== listing.id || entry.status !== "confirmed" || !visitor || entry.visitor !== visitor) {
      return res.status(403).json({ error: "only the buyer who holds this code can review" });
    }
    const rating = Number(req.body?.rating);
    const text = String(req.body?.text ?? "").trim();
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: "rating must be 1 to 5" });
    }
    if (text.length > 280) return res.status(400).json({ error: "review must be 280 characters or less" });
    entry.status = "reviewed";
    listing.reviews.unshift({ rating, text, at: new Date().toISOString() });
    return res.status(201).json(publicListing(listing));
  });

  app.get("/api/sellers/:key/profile", (req, res) => {
    const key = decodeURIComponent(req.params.key);
    const mine = listings.filter((l) => (l.ownerSub && l.ownerSub === key) || l.seller === key);
    if (!mine.length) return res.status(404).json({ error: "seller not found" });
    const reviews = mine.flatMap((l) => l.reviews.map((r) => ({ ...r, gig: l.title })));
    return res.json({
      seller: mine[0].seller,
      department: mine.find((l) => l.department)?.department ?? "",
      level: mine.find((l) => l.level)?.level ?? "",
      identityVerified: mine.some((l) => l.identityVerified),
      gigs: mine.map(publicListing),
      completedJobs: mine.reduce((sum, l) => sum + l.completedJobs, 0),
      reviewCount: reviews.length,
      rating: reviews.length ? Math.round((reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length) * 10) / 10 : null,
      reviews: reviews.slice(0, 10),
    });
  });

  app.post("/api/listings/:id/report", (req, res) => {
    const listing = listings.find((l) => l.id === req.params.id);
    if (!listing) return res.status(404).json({ error: "listing not found" });
    const reason = String(req.body?.reason ?? "").trim();
    if (reason && (reason.length < 3 || reason.length > 300)) {
      return res.status(400).json({ error: "reason must be between 3 and 300 characters" });
    }
    listing.reports += 1;
    listing.reportDetails.push({ reason: reason || "No details given", at: new Date().toISOString() });
    return res.json({ reported: true, reports: listing.reports });
  });

  // Admin marks a seller identity-checked after seeing their student ID
  // privately. The matric number itself is never displayed anywhere.
  app.post("/api/admin/listings/:id/verify", (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ error: "admin key required" });
    const listing = listings.find((l) => l.id === req.params.id);
    if (!listing) return res.status(404).json({ error: "listing not found" });
    listing.identityVerified = req.body?.verified !== false;
    return res.json(publicListing(listing));
  });

  app.get("/api/admin/reports", (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ error: "admin key required" });
    const reported = listings
      .filter((l) => l.reports > 0)
      .map((l) => ({
        id: l.id, title: l.title, seller: l.seller,
        reports: l.reports, reportDetails: l.reportDetails,
      }));
    return res.json({ count: reported.length, listings: reported });
  });

  app.delete("/api/listings/:id", (req, res) => {
    const listing = listings.find((l) => l.id === req.params.id);
    if (!listing) return res.status(404).json({ error: "listing not found" });
    if (!ownsListing(req, listing) && !isAdmin(req)) {
      return res.status(401).json({ error: "manage token or admin key required" });
    }
    listings = listings.filter((l) => l.id !== listing.id);
    return res.status(204).send();
  });

  // "I need..." board: buyers post a need with a budget and deadline,
  // sellers tap to chat. Urgent means the deadline is within 24 hours.
  app.get("/api/requests", (_req, res) => {
    const now = Date.now();
    const live = requests
      .filter((r) => new Date(r.deadline).getTime() > now)
      .sort((a, b) => a.deadline.localeCompare(b.deadline));
    res.json({ count: live.length, requests: live.map(publicRequest) });
  });

  app.post("/api/requests", rateLimit("requests", 40, 3600_000), (req, res) => {
    const { title, category, budget, buyer, whatsapp, hours = 48 } = req.body ?? {};
    if (!title?.trim() || title.trim().length > 90) {
      return res.status(400).json({ error: "title is required, 90 characters or less" });
    }
    if (!buyer?.trim()) return res.status(400).json({ error: "your name is required" });
    if (!CATEGORIES.includes(category)) {
      return res.status(400).json({ error: `category must be one of: ${CATEGORIES.join(", ")}` });
    }
    const budgetNumber = Number(budget);
    if (!Number.isInteger(budgetNumber) || budgetNumber <= 0 || budgetNumber > 10_000_000) {
      return res.status(400).json({ error: "budget must be a whole naira amount above 0" });
    }
    const phone = normalizePhone(whatsapp);
    if (!phone) return res.status(400).json({ error: "whatsapp must be a valid Nigerian number" });
    const hoursNumber = Math.min(24 * 14, Math.max(1, Number(hours) || 48));
    const manageToken = newToken();
    const request = {
      id: randomUUID(),
      title: title.trim(),
      category,
      budget: budgetNumber,
      buyer: buyer.trim(),
      whatsapp: phone,
      deadline: new Date(Date.now() + hoursNumber * 3600_000).toISOString(),
      responses: 0,
      visitors: new Set(),
      manageTokenHash: hash(manageToken),
      createdAt: new Date().toISOString(),
    };
    requests = [request, ...requests];
    return res.status(201).json({ ...publicRequest(request), manageToken });
  });

  app.get("/api/requests/:id/contact", (req, res) => {
    const request = requests.find((r) => r.id === req.params.id);
    if (!request) return res.status(404).json({ error: "request not found" });
    const visitor = String(req.get("x-visitor-id") ?? "").slice(0, 80);
    if (visitor && !request.visitors.has(visitor)) {
      request.visitors.add(visitor);
      request.responses += 1;
      store.save(snapshot()); // this route is a GET, so the write-through above skips it
    } else if (!visitor) {
      request.responses += 1;
    }
    const text = encodeURIComponent(`Hi ${request.buyer}, I saw your HustleBoard request: "${request.title}". I can do it.`);
    return res.json({
      whatsappUrl: `https://wa.me/${request.whatsapp}?text=${text}`,
      responses: request.responses,
    });
  });

  app.delete("/api/requests/:id", (req, res) => {
    const request = requests.find((r) => r.id === req.params.id);
    if (!request) return res.status(404).json({ error: "request not found" });
    const token = req.get("x-manage-token");
    if (!((token && request.manageTokenHash === hash(token)) || isAdmin(req))) {
      return res.status(401).json({ error: "manage token or admin key required" });
    }
    requests = requests.filter((r) => r.id !== request.id);
    return res.status(204).send();
  });

  app.use((_req, res) => res.status(404).json({ error: "route not found" }));

  return app;
}
