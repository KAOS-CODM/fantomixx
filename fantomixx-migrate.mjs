import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

const SOURCE = "http://127.0.0.1:8091";
const DEST = "https://fantomixx-production-82j7w6.db.enzonic.com";

const SKIP = new Set([
  "_superusers",
  "_pb_users_auth_",
  "_authOrigins",
  "_externalAuths",
  "_mfas",
  "_otps",
  "_collections",
  "_params",
  "_operations",
  "_messages",
  "_logs",
  "password_reset_tokens"
]);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function ask(question) {
  const rl = createInterface({ input: stdin, output: stdout });
  const answer = await rl.question(question);
  rl.close();
  return answer.trim();
}

async function hidden(question) {
  stdout.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");

  return new Promise((resolve, reject) => {
    let value = "";

    function cleanup() {
      stdin.removeListener("data", onData);
      stdin.setRawMode(false);
      stdout.write("\n");
    }

    function onData(char) {
      if (char === "\u0003") {
        cleanup();
        reject(new Error("Cancelled."));
        return;
      }

      if (char === "\r" || char === "\n") {
        cleanup();
        resolve(value);
        return;
      }

      if (char === "\u007f" || char === "\b") {
        value = value.slice(0, -1);
        return;
      }

      value += char;
      stdout.write("*");
    }

    stdin.on("data", onData);
  });
}

async function request(base, path, token, options = {}) {
  const headers = new Headers(options.headers || {});
  if (token) headers.set("Authorization", token);

  const response = await fetch(base + path, {
    ...options,
    headers,
    signal: AbortSignal.timeout(180000)
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`${response.status} ${response.statusText}: ${body}`);
  }

  const type = response.headers.get("content-type") || "";
  return type.includes("application/json")
    ? response.json()
    : response;
}

async function authenticate(base, label) {
  console.log(`\n${label}`);
  const identity = await ask("Superuser email: ");
  const password = await hidden("Superuser password: ");

  const result = await request(
    base,
    "/api/collections/_superusers/auth-with-password",
    null,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identity, password })
    }
  );

  console.log("Authentication successful.");
  return result.token;
}

async function getCollections(base, token) {
  const result = await request(
    base,
    "/api/collections?page=1&perPage=200",
    token
  );
  return result.items || [];
}

async function getRecords(base, token, name) {
  const records = [];
  let page = 1;

  while (true) {
    const result = await request(
      base,
      `/api/collections/${encodeURIComponent(name)}/records?page=${page}&perPage=200`,
      token
    );

    records.push(...result.items);

    if (page >= result.totalPages || !result.items.length) break;
    page++;
  }

  return records;
}

async function downloadFile(token, collection, record, filename) {
  const path =
    `/api/files/${encodeURIComponent(collection.id)}` +
    `/${encodeURIComponent(record.id)}` +
    `/${encodeURIComponent(filename)}`;

  const response = await request(SOURCE, path, token);
  return await response.blob();
}

function appendValue(form, key, value) {
  if (value === undefined) return;
  if (value === null) {
    form.append(key, "null");
  } else if (typeof value === "object") {
    form.append(key, JSON.stringify(value));
  } else {
    form.append(key, String(value));
  }
}

async function migrateRecord(sourceToken, destinationToken, collection, record) {
  const form = new FormData();
  form.append("id", record.id);

  const fileFields = (collection.fields || [])
    .filter(field => field.type === "file")
    .map(field => field.name);

  const ignored = new Set([
    "id", "collectionId", "collectionName", "expand",
    "created", "updated", "password", "tokenKey",
    ...fileFields
  ]);

  for (const [key, value] of Object.entries(record)) {
    if (!ignored.has(key)) appendValue(form, key, value);
  }

  if (collection.type === "auth") {
    const temporaryPassword = randomBytes(32).toString("base64url");
    form.append("password", temporaryPassword);
    form.append("passwordConfirm", temporaryPassword);
  }

  for (const field of fileFields) {
    const filenames = record[field];
    if (!filenames) continue;

    for (const filename of (Array.isArray(filenames) ? filenames : [filenames])) {
      if (!filename) continue;

      const blob = await downloadFile(
        sourceToken, collection, record, filename
      );

      form.append(field, blob, filename);
    }
  }

  await request(
    DEST,
    `/api/collections/${encodeURIComponent(collection.name)}/records`,
    destinationToken,
    { method: "POST", body: form }
  );
}

async function main() {
  console.log("FANTOMIXX POCKETBASE MIGRATION");
  console.log("Source:      " + SOURCE);
  console.log("Destination: " + DEST);

  const sourceToken = await authenticate(SOURCE, "SOURCE: local backup");
  const destinationToken = await authenticate(DEST, "DESTINATION: Enzonic");

  console.log("\nReading collection schemas...");
  const sourceCollections = await getCollections(SOURCE, sourceToken);
  const destinationCollections = await getCollections(DEST, destinationToken);

  const destinationNames = new Set(destinationCollections.map(c => c.name));

  const collections = sourceCollections.filter(collection =>
    !SKIP.has(collection.name) &&
    !collection.name.startsWith("_") &&
    destinationNames.has(collection.name) &&
    ["base", "auth"].includes(collection.type)
  );

  const missing = sourceCollections.filter(collection =>
    !SKIP.has(collection.name) &&
    !collection.name.startsWith("_") &&
    ["base", "auth"].includes(collection.type) &&
    !destinationNames.has(collection.name)
  );

  if (missing.length) {
    console.log("\nCollections missing at destination:");
    for (const c of missing) console.log("  - " + c.name);
  }

  // Parent records first, so common relations have their targets available.
  const priority = ["users", "admins", "comics", "chapters"];
  collections.sort((a, b) => {
    const ai = priority.indexOf(a.name);
    const bi = priority.indexOf(b.name);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });

  console.log("\nCollections selected:");
  for (const collection of collections) {
    const records = await getRecords(SOURCE, sourceToken, collection.name);
    collection.sourceRecords = records;
    console.log(`  ${collection.name}: ${records.length} source records`);
  }

  const total = collections.reduce(
    (sum, collection) => sum + collection.sourceRecords.length, 0
  );

  console.log(`\nTotal source records: ${total}`);
  console.log("Existing destination records will be skipped.");
  console.log("Auth accounts will receive random temporary passwords.");
  console.log("Password-reset tokens and PocketBase internal collections are excluded.");

  const confirmation = await ask(
    "\nType MIGRATE to begin transferring records and files: "
  );

  if (confirmation !== "MIGRATE") {
    console.log("Cancelled. No destination records were changed.");
    return;
  }

  let copied = 0;
  let skipped = 0;
  let failed = 0;

  for (const collection of collections) {
    console.log(`\n--- ${collection.name} ---`);

    let existing;
    try {
      existing = await getRecords(DEST, destinationToken, collection.name);
    } catch (error) {
      console.error(`Could not read destination collection: ${error.message}`);
      failed += collection.sourceRecords.length;
      continue;
    }

    const existingIds = new Set(existing.map(record => record.id));

    for (let i = 0; i < collection.sourceRecords.length; i++) {
      const record = collection.sourceRecords[i];

      if (existingIds.has(record.id)) {
        skipped++;
        console.log(`[${i + 1}/${collection.sourceRecords.length}] SKIP ${record.id}`);
        continue;
      }

      try {
        await migrateRecord(
          sourceToken, destinationToken, collection, record
        );
        copied++;
        console.log(`[${i + 1}/${collection.sourceRecords.length}] COPIED ${record.id}`);
      } catch (error) {
        failed++;
        console.error(
          `[${i + 1}/${collection.sourceRecords.length}] FAILED ${record.id}: ${error.message}`
        );
      }

      await sleep(80);
    }
  }

  console.log("\n========== MIGRATION SUMMARY ==========");
  console.log("Copied:  ", copied);
  console.log("Skipped: ", skipped);
  console.log("Failed:  ", failed);
  console.log("=======================================");

  if (failed) {
    console.log("Some records failed. Keep this report for the next repair pass.");
  } else {
    console.log("Migration run completed without reported errors.");
  }

  console.log(
    "\nRemember: migrated users/admins need password resets before signing in."
  );
}

main().catch(error => {
  console.error("\nMIGRATION STOPPED:", error.message);
  process.exitCode = 1;
});
