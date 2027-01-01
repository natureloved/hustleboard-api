import express from "express";
import cors from "cors";
import { randomUUID } from "node:crypto";

/**
 * HustleBoard API: campus gigs and services for ACU students.
 *
 * CORS rule for this assignment: exactly ONE browser origin may read this
 * API, the HustleBoard frontend, from the FRONTEND_URL environment
 * variable (http://localhost:5173 locally, the Vercel URL in production).
 * No "*", no extra origins.
 *
 * Privacy rule: sellers' WhatsApp numbers are never in list responses.
 * The frontend must call GET /api/listings/:id/contact to reveal one,
 * which also counts interest in the listing.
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
  // Nigerian numbers: 0803..., +234803..., or 234803...
  const match = digits.match(/^(?:\+234|234|0)([789][01]\d{8})$/);
  return match ? `234${match[1]}` : null;
}

function publicListing({ whatsapp, reports, reportDetails, ...rest }) {
  return rest;
}

export function createApp() {
  const app = express();

  app.use(
    cors({
      origin(origin, callback) {
        // Non-browser clients (curl, Render's health check) send no Origin.
        // CORS is a browser rule, so they pass, but get no CORS header back.
        if (!origin) return callback(null, true);
        return callback(null, origin === FRONTEND_URL);
      },
      methods: ["GET", "POST", "DELETE"],
    }),
  );
  app.use(express.json({ limit: "100kb" }));

  // In-memory store, seeded with clearly marked demo listings (no real
  // phone numbers) so the board is alive on first load. Data resets when
  // the Render instance restarts; a database is roadmap step 1.
  const seed = (fields) => ({
    id: randomUUID(),
    interest: 0,
    reports: 0,
    reportDetails: [],
    demo: true,
    whatsapp: null,
    createdAt: new Date().toISOString(),
    ...fields,
  });
  let listings = [
    seed({
      title: "Logo and flyer design for student brands",
      category: "Design",
      price: 5000,
      description: "Clean logo, flyer or social media designs. First draft in 48 hours, two revisions included.",
      seller: "Demo listing",
      location: "Hostel area",
      interest: 14,
    }),
    seed({
      title: "Maths and physics tutoring, 100-200 level",
      category: "Tutoring",
      price: 3000,
      description: "One-on-one sessions before tests and exams. Past questions worked through step by step.",
      seller: "Demo listing",
      location: "Library side",
      interest: 9,
    }),
    seed({
      title: "Braids, twists and wig revamp",
      category: "Hair & Beauty",
      price: 8000,
      description: "Neat braiding with your own attachment. Home service inside campus hostels on weekends.",
      seller: "Demo listing",
      location: "Female hostel",
      interest: 21,
    }),
    seed({
      title: "Phone screen and charging port repair",
      category: "Repairs",
      price: 12000,
      description: "Same-day screen replacement for most Android phones. Free check before you commit.",
      seller: "Demo listing",
      location: "School gate",
      interest: 7,
    }),
    seed({
      title: "Project typing, printing and binding",
      category: "Typing & Printing",
      price: 500,
      description: "Per page, spiral and hardcover binding available. Send your file, collect the same day.",
      seller: "Demo listing",
      location: "Business centre",
      interest: 18,
    }),
    seed({
      title: "Small chops and birthday cakes to order",
      category: "Food",
      price: 15000,
      description: "Fresh small chops packs and simple birthday cakes. Order at least one day ahead.",
      seller: "Demo listing",
      location: "Hostel area",
      interest: 11,
    }),
  ];

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", service: "hustleboard-api", time: new Date().toISOString() });
  });

  app.get("/api/categories", (_req, res) => {
    res.json({ categories: CATEGORIES });
  });

  app.get("/api/listings", (req, res) => {
    const { search = "", category = "", sort = "new" } = req.query;
    const q = String(search).toLowerCase();
    let result = listings.filter((l) => {
      if (category && l.category !== category) return false;
      if (q && !`${l.title} ${l.description} ${l.seller} ${l.category}`.toLowerCase().includes(q)) return false;
      return true;
    });
    if (sort === "price-asc") result = [...result].sort((a, b) => a.price - b.price);
    else if (sort === "price-desc") result = [...result].sort((a, b) => b.price - a.price);
    else result = [...result].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json({ count: result.length, listings: result.map(publicListing) });
  });

  app.post("/api/listings", (req, res) => {
    const { title, category, price, description, seller, whatsapp, location = "" } = req.body ?? {};
    if (!title?.trim() || !description?.trim() || !seller?.trim()) {
      return res.status(400).json({ error: "title, description and seller are required" });
    }
    if (title.trim().length > 90 || description.trim().length > 400) {
      return res.status(400).json({ error: "title must be 90 characters or less, description 400 or less" });
    }
    if (!CATEGORIES.includes(category)) {
      return res.status(400).json({ error: `category must be one of: ${CATEGORIES.join(", ")}` });
    }
    const priceNumber = Number(price);
    if (!Number.isInteger(priceNumber) || priceNumber <= 0 || priceNumber > 10_000_000) {
      return res.status(400).json({ error: "price must be a whole naira amount above 0" });
    }
    const phone = normalizePhone(whatsapp);
    if (!phone) {
      return res.status(400).json({ error: "whatsapp must be a valid Nigerian number, e.g. 0803 123 4567" });
    }
    const listing = {
      id: randomUUID(),
      title: title.trim(),
      category,
      price: priceNumber,
      description: description.trim(),
      seller: seller.trim(),
      whatsapp: phone,
      location: String(location).trim(),
      interest: 0,
      reports: 0,
      reportDetails: [],
      demo: false,
      createdAt: new Date().toISOString(),
    };
    listings = [listing, ...listings];
    return res.status(201).json(publicListing(listing));
  });

  app.get("/api/listings/:id/contact", (req, res) => {
    const listing = listings.find((l) => l.id === req.params.id);
    if (!listing) return res.status(404).json({ error: "listing not found" });
    listing.interest += 1;
    if (listing.demo || !listing.whatsapp) {
      return res.json({
        demo: true,
        message: "This is a demo listing, so there is no seller to chat with yet. Post your own gig and students will reach you here.",
        interest: listing.interest,
      });
    }
    const text = encodeURIComponent(`Hi ${listing.seller}, I saw your HustleBoard listing: "${listing.title}". Is it available?`);
    return res.json({
      demo: false,
      whatsappUrl: `https://wa.me/${listing.whatsapp}?text=${text}`,
      interest: listing.interest,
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
    listing.reportDetails.push({
      reason: reason || "No details given",
      at: new Date().toISOString(),
    });
    return res.json({ reported: true, reports: listing.reports });
  });

  // Admin only: see what each report actually says, so the offense is clear
  // before deciding whether to remove a listing.
  app.get("/api/admin/reports", (req, res) => {
    const adminKey = process.env.ADMIN_KEY;
    if (!adminKey || req.get("x-admin-key") !== adminKey) {
      return res.status(401).json({ error: "admin key required" });
    }
    const reported = listings
      .filter((l) => l.reports > 0)
      .map((l) => ({
        id: l.id, title: l.title, seller: l.seller,
        reports: l.reports, reportDetails: l.reportDetails,
      }));
    return res.json({ count: reported.length, listings: reported });
  });

  app.delete("/api/listings/:id", (req, res) => {
    const adminKey = process.env.ADMIN_KEY;
    if (!adminKey || req.get("x-admin-key") !== adminKey) {
      return res.status(401).json({ error: "admin key required" });
    }
    const before = listings.length;
    listings = listings.filter((l) => l.id !== req.params.id);
    if (listings.length === before) {
      return res.status(404).json({ error: "listing not found" });
    }
    return res.status(204).send();
  });

  app.use((_req, res) => res.status(404).json({ error: "route not found" }));

  return app;
}
