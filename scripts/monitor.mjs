import { connect } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { isEntryPoint } from "./is-entry-point.mjs";

const origin = "https://multicode.party";
const relay = "https://multicode-relay.blin97198.workers.dev/health";

async function read(url) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(12_000) });
  if (response.status !== 200) throw new Error(url + " returned HTTP " + response.status);
  return response;
}

export function checkLifetime(validTo, now = Date.now()) {
  const expires = Date.parse(validTo);
  if (!Number.isFinite(expires) || expires - now < 14 * 86_400_000) {
    throw new Error("Certificate expires in under 14 days or is invalid: " + validTo);
  }
}

function checkCertificate(host) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port: 443, servername: host, rejectUnauthorized: true });
    socket.setTimeout(12_000, () => socket.destroy(new Error("TLS timeout for " + host)));
    socket.once("error", reject);
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      socket.end();
      console.log(host, "valid until", cert.valid_to);
      try {
        checkLifetime(cert.valid_to);
        resolve();
      } catch (error) { reject(error); }
    });
  });
}

const checks = {
  async site() {
    for (const [route, marker] of [["/", "MultiCode"], ["/watch/", "viewer.js"], ["/watch/viewer.js", "multicode/watch/v1/"], ["/demo/", "sample.js"]]) {
      const body = await (await read(origin + route)).text();
      if (!body.includes(marker)) throw new Error("Unexpected response at " + route);
    }
  },
  async tls() {
    for (const name of ["multicode.party", "www.multicode.party"]) await checkCertificate(name);
  },
  async relay() {
    const health = await (await read(relay)).json();
    // A newer protocol is fine; an older one means a stale or rolled-back deploy.
    if (health.ok !== true || !Number.isInteger(health.protocol) || health.protocol < 3) throw new Error("Unexpected relay health or protocol");
    console.log("Protocol", health.protocol, "build", health.build ?? "unknown");
  },
};

if (isEntryPoint(import.meta.url)) {
  const name = process.argv[2];
  if (!Object.hasOwn(checks, name)) throw new Error("Choose site, tls or relay.");
  try {
    await checks[name]();
  } catch (error) {
    console.warn(error.message, "Retrying in 10 seconds.");
    await delay(10_000);
    await checks[name]();
  }
  console.log(name, "passed");
}
