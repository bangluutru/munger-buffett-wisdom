#!/usr/bin/env node
/**
 * CLI helper to inspect or unban IPs in web/data/bans.json (Admin Unban Parity).
 * Usage:
 *   node scripts/unban_ip.mjs --list
 *   node scripts/unban_ip.mjs --ip 127.0.0.1
 *   node scripts/unban_ip.mjs --hash <ipHash>
 *   node scripts/unban_ip.mjs --all
 */

import { loadConfig } from "../server/config.mjs";
import { BanStore } from "../server/security.mjs";

const args = process.argv.slice(2);
const config = loadConfig();
const store = new BanStore(config.bansFile, config.adminSecret || "mb-local-salt");

if (args.includes("--list") || args.length === 0) {
  const bans = store.list();
  if (!bans.length) {
    console.log("No active IP bans.");
  } else {
    console.table(bans);
  }
  process.exit(0);
}

if (args.includes("--all")) {
  const n = store.unban({ all: true });
  console.log(`Unbanned all (${n}) entries.`);
  process.exit(0);
}

const ipIdx = args.indexOf("--ip");
if (ipIdx >= 0 && args[ipIdx + 1]) {
  const n = store.unban({ ip: args[ipIdx + 1] });
  console.log(n ? `Unbanned IP ${args[ipIdx + 1]}.` : `No ban found for IP ${args[ipIdx + 1]}.`);
  process.exit(0);
}

const hashIdx = args.indexOf("--hash");
if (hashIdx >= 0 && args[hashIdx + 1]) {
  const n = store.unban({ ipHash: args[hashIdx + 1] });
  console.log(n ? `Unbanned hash ${args[hashIdx + 1]}.` : `No ban found for hash ${args[hashIdx + 1]}.`);
  process.exit(0);
}

console.error("Usage: node scripts/unban_ip.mjs [--list | --ip <addr> | --hash <hash> | --all]");
process.exit(1);
