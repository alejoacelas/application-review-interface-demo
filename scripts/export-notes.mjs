import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, "..");
const applicationsPath = path.join(rootDir, "data", "applications.json");
const notesPath = path.join(rootDir, "data", "notes.json");
const outputPath = path.join(rootDir, "data", "review-notes-upload.csv");

function csvCell(value) {
  const normalized = String(value ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return /[",\n]/.test(normalized) ? `"${normalized.replaceAll('"', '""')}"` : normalized;
}

function normalizeReviewRecord(record) {
  return {
    note: String(record?.note ?? ""),
    favorite: Boolean(record?.favorite),
    discarded: Boolean(record?.discarded),
    updatedAt: record?.updatedAt ?? ""
  };
}

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

const applications = await readJson(applicationsPath, []);
const notes = await readJson(notesPath, {});
const columns = [
  "id",
  "submitted_at",
  "first_name",
  "last_name",
  "email",
  "location",
  "hub_track",
  "hub_travel",
  "favorite",
  "discarded",
  "note",
  "updated_at"
];
const rows = [columns.join(",")];

for (const application of applications) {
  const note = normalizeReviewRecord(notes[application.id]);
  rows.push(
    columns
      .map((column) => {
        if (column === "note") return csvCell(note.note ?? "");
        if (column === "favorite") return csvCell(note.favorite ? "TRUE" : "");
        if (column === "discarded") return csvCell(note.discarded ? "TRUE" : "");
        if (column === "updated_at") return csvCell(note.updatedAt ?? "");
        return csvCell(application[column] ?? "");
      })
      .join(",")
  );
}

await writeFile(outputPath, `${rows.join("\n")}\n`, "utf8");
console.log(`Wrote ${path.relative(rootDir, outputPath)}`);
