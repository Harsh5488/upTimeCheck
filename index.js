/**
 * Up Time Checker – pings a URL at a fixed interval.
 * Requires env: PING_URL, WAIT_TIME_MS (interval in milliseconds).
 */

const http = require("http");
const https = require("https");

require("dotenv").config();

const PING_URL = process.env.PING_URL;
const WAIT_TIME_MS = process.env.WAIT_TIME_MS;

if (!PING_URL) {
  console.error("PING_URL environment variable is required.");
  process.exit(1);
}

if (!WAIT_TIME_MS) {
  console.error("WAIT_TIME_MS environment variable is required.");
  process.exit(1);
}

let parsedUrl;
try {
  parsedUrl = new URL(PING_URL);
} catch(error) {
  console.error("Error parsing PING_URL:", error);
  console.error("PING_URL is not a valid URL.");
  process.exit(1);
}

const waitMs = Number(WAIT_TIME_MS);
if (Number.isNaN(waitMs) || waitMs <= 0) {
  console.error("WAIT_TIME_MS must be a positive number (milliseconds).");
  process.exit(1);
}

function ping() {
  const client = parsedUrl.protocol === "https:" ? https : http;

  const req = client.request(
    PING_URL,
    { method: "GET", timeout: 10000 },
    (res) => {
      console.log(
        `[${new Date().toISOString()}] ${PING_URL} – ${res.statusCode}`
      );
    }
  );

  req.on("error", (err) => {
    console.error(`[${new Date().toISOString()}] ${PING_URL} – error:`, err.message);
  });

  req.on("timeout", () => {
    req.destroy();
    console.error(`[${new Date().toISOString()}] ${PING_URL} – timeout`);
  });

  req.end();
}

console.log(`Pinging ${PING_URL} every ${waitMs}ms`);
ping();
setInterval(ping, waitMs);
