const express = require("express");
const cors = require("cors");
const { configDotenv } = require("dotenv");
const { v7: uuidv7 } = require("uuid");
const Database = require("better-sqlite3");
const { getAgeGroup, fetchDataFromAPIs } = require("./utils");
const { parseNaturalLanguage } = require("./nlp");

configDotenv();

const db = new Database("db.sqlite");

db.exec(`
  CREATE TABLE IF NOT EXISTS profiles (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE,
    gender TEXT,
    gender_probability REAL,
    age INTEGER,
    age_group TEXT,
    country_id TEXT,
    country_name TEXT,
    country_probability REAL,
    created_at TEXT
  )
`);

const app = express();
const port = process.env.PORT || 3000;

app.use(cors({ origin: "*" }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

//  Helpers 

function buildConditions(filters) {
  const conditions = [];
  const params = [];

  if (filters.gender) {
    conditions.push("LOWER(gender) = LOWER(?)");
    params.push(filters.gender);
  }
  if (filters.age_group) {
    conditions.push("LOWER(age_group) = LOWER(?)");
    params.push(filters.age_group);
  }
  if (filters.country_id) {
    conditions.push("UPPER(country_id) = UPPER(?)");
    params.push(filters.country_id);
  }
  if (filters.min_age !== undefined && filters.min_age !== "") {
    conditions.push("age >= ?");
    params.push(Number(filters.min_age));
  }
  if (filters.max_age !== undefined && filters.max_age !== "") {
    conditions.push("age <= ?");
    params.push(Number(filters.max_age));
  }
  if (filters.min_gender_probability !== undefined && filters.min_gender_probability !== "") {
    conditions.push("gender_probability >= ?");
    params.push(Number(filters.min_gender_probability));
  }
  if (filters.min_country_probability !== undefined && filters.min_country_probability !== "") {
    conditions.push("country_probability >= ?");
    params.push(Number(filters.min_country_probability));
  }

  return { conditions, params };
}

// Routes 

// GET /api/profiles/search — natural language query (must be before /:id)
app.get("/api/profiles/search", (req, res) => {
  const { q, page, limit } = req.query;

  if (!q || q.trim() === "") {
    return res.status(400).json({ status: "error", message: "Missing or empty parameter" });
  }

  const filters = parseNaturalLanguage(q.trim());
  if (!filters) {
    return res.status(200).json({ status: "error", message: "Unable to interpret query" });
  }

  const pageNum = Math.max(parseInt(page) || 1, 1);
  const limitNum = Math.min(parseInt(limit) || 10, 50);
  const offset = (pageNum - 1) * limitNum;

  const { conditions, params } = buildConditions(filters);
  const where = conditions.length ? " WHERE " + conditions.join(" AND ") : "";

  const total = db.prepare(`SELECT COUNT(*) as count FROM profiles${where}`).get(...params).count;
  const data = db.prepare(`SELECT * FROM profiles${where} LIMIT ? OFFSET ?`).all(...params, limitNum, offset);

  return res.status(200).json({ status: "success", page: pageNum, limit: limitNum, total, data });
});

// GET /api/profiles — filtering, sorting, pagination
app.get("/api/profiles", (req, res) => {
  const {
    gender, age_group, country_id,
    min_age, max_age, min_gender_probability, min_country_probability,
    sort_by, order, page, limit,
  } = req.query;

  const VALID_SORT = ["age", "created_at", "gender_probability"];
  const VALID_ORDER = ["asc", "desc"];

  if (sort_by && !VALID_SORT.includes(sort_by)) {
    return res.status(422).json({ status: "error", message: "Invalid query parameters" });
  }
  if (order && !VALID_ORDER.includes(order)) {
    return res.status(422).json({ status: "error", message: "Invalid query parameters" });
  }
  if (
    (min_age && isNaN(min_age)) || (max_age && isNaN(max_age)) ||
    (min_gender_probability && isNaN(min_gender_probability)) ||
    (min_country_probability && isNaN(min_country_probability))
  ) {
    return res.status(422).json({ status: "error", message: "Invalid query parameters" });
  }

  const { conditions, params } = buildConditions({
    gender, age_group, country_id,
    min_age, max_age, min_gender_probability, min_country_probability,
  });

  const where = conditions.length ? " WHERE " + conditions.join(" AND ") : "";
  const sortClause = sort_by ? ` ORDER BY ${sort_by} ${(order || "asc").toUpperCase()}` : "";

  const pageNum = Math.max(parseInt(page) || 1, 1);
  const limitNum = Math.min(parseInt(limit) || 10, 50);
  const offset = (pageNum - 1) * limitNum;

  const total = db.prepare(`SELECT COUNT(*) as count FROM profiles${where}`).get(...params).count;
  const data = db.prepare(`SELECT * FROM profiles${where}${sortClause} LIMIT ? OFFSET ?`).all(...params, limitNum, offset);

  return res.status(200).json({ status: "success", page: pageNum, limit: limitNum, total, data });
});

// POST /api/profiles
app.post("/api/profiles", (req, res) => {
  const { name } = req.body;

  if (name === undefined || name === null || name === "") {
    return res.status(400).json({ status: "error", message: "Name is required" });
  }
  if (typeof name !== "string") {
    return res.status(422).json({ status: "error", message: "Name must be a string" });
  }

  const trimmedName = name.trim();
  if (!trimmedName) {
    return res.status(400).json({ status: "error", message: "Name is required" });
  }

  const existing = db.prepare("SELECT * FROM profiles WHERE name = ?").get(trimmedName);
  if (existing) {
    return res.status(200).json({ status: "success", message: "Profile already exists", data: existing });
  }

  const id = uuidv7();
  const created_at = new Date().toISOString();

  fetchDataFromAPIs(trimmedName)
    .then(([genderData, ageData, countryData]) => {
      if (!genderData.gender) {
        return res.status(502).json({ status: "error", message: "Genderize returned an invalid response" });
      }
      if (ageData.age === null || ageData.age === undefined) {
        return res.status(502).json({ status: "error", message: "Agify returned an invalid response" });
      }
      if (!countryData.country || countryData.country.length === 0) {
        return res.status(502).json({ status: "error", message: "Nationalize returned an invalid response" });
      }

      const age_group = getAgeGroup(ageData.age);
      const country = countryData.country[0];

      db.prepare(
        "INSERT INTO profiles (id, name, gender, gender_probability, age, age_group, country_id, country_name, country_probability, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(id, trimmedName, genderData.gender, genderData.probability, ageData.age, age_group, country.country_id, country.country_name || "", country.probability, created_at);

      return res.status(201).json({
        status: "success",
        data: { id, name: trimmedName, gender: genderData.gender, gender_probability: genderData.probability, age: ageData.age, age_group, country_id: country.country_id, country_name: country.country_name || "", country_probability: country.probability, created_at },
      });
    })
    .catch(() => res.status(502).json({ status: "error", message: "External API request failed" }));
});

// GET /api/profiles/:id
app.get("/api/profiles/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM profiles WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ status: "error", message: "Profile not found" });
  return res.status(200).json({ status: "success", data: row });
});

// DELETE /api/profiles/:id
app.delete("/api/profiles/:id", (req, res) => {
  const result = db.prepare("DELETE FROM profiles WHERE id = ?").run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ status: "error", message: "Profile not found" });
  return res.status(204).send();
});

app.listen(port, () => console.log(`Server running on port ${port}`));
