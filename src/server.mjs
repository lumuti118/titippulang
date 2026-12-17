#!/usr/bin/env node
// TitipPulang demo server. No framework, no database, no login, no cookies.
//
// Every run mints a fresh testnet cast with Friendbot and does the real thing
// on Stellar testnet, streaming each ledger verdict to the page as NDJSON.
// Secret keys live only in this process's memory and are never sent to the
// browser. That is a demo shortcut, stated plainly in the README: a real
// product keeps the recipient's key on her own phone and this server only
// sponsors reserves and fee-bumps.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  accountBalances, claimWithFeeBump, createRemittance, explorerAccount,
  normalizeAmount, onboardRecipient, reclaimBySender, setupCast,
  waitForLedgerTime,
} from "./stellar.mjs";

const PORT = Number(process.env.PORT ?? 4173);
const sessions = new Map(); // id -> cast (testnet keys, memory only)

function streamer(res) {
  res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
  return (event) => res.write(JSON.stringify(event) + "\n");
}

async function runMain(emit, amount) {
  emit({ type: "step", id: "cast", state: "running",
    text: "Creating fresh testnet accounts (Friendbot). Ibu Lastri gets a key — and nothing else." });
  const cast = await setupCast();
  const id = randomUUID();
  sessions.set(id, cast);
  const recipientExisted = (await accountBalances(cast.recipient.publicKey())) !== null;
  emit({ type: "cast", session: id, recipientExisted,
    sender: cast.sender.publicKey(), recipient: cast.recipient.publicKey(),
    relayer: cast.relayer.publicKey(), issuer: cast.asset.getIssuer(),
    recipientExplorer: explorerAccount(cast.recipient.publicKey()) });
  emit({ type: "step", id: "cast", state: "done",
    text: "Sari has demo wages. Her mother's account does not exist on the ledger yet." });

  emit({ type: "step", id: "send", state: "running",
    text: `Sari locks ${amount} dUSDC in a claimable balance — mother may claim for 7 days, then only Sari can take it back.` });
  const remittance = await createRemittance(cast, { amount });
  emit({ type: "step", id: "send", state: "done", tx: remittance.tx,
    balanceId: remittance.balanceId, receiptHash: remittance.receiptHash,
    deadlineUnix: remittance.deadlineUnix,
    text: "Money is waiting on the ledger. No custodian, no account needed yet." });

  emit({ type: "step", id: "onboard", state: "running",
    text: "Relayer sponsors her account and trustline reserves — starting balance 0 XLM." });
  const onboarding = await onboardRecipient(cast);
  const balances = await accountBalances(cast.recipient.publicKey());
  emit({ type: "step", id: "onboard", state: "done", tx: onboarding, balances,
    text: "Account exists. XLM balance: 0. She bought nothing." });

  emit({ type: "step", id: "claim", state: "running",
    text: "One click. She signs the claim; the relayer fee-bumps it and pays the network fee." });
  const claim = await claimWithFeeBump(cast, remittance.balanceId);
  if (!claim.ok) throw new Error(`claim refused: ${JSON.stringify(claim.resultCodes)}`);
  emit({ type: "step", id: "claim", state: "done", tx: claim,
    balances: await accountBalances(cast.recipient.publicKey()),
    text: `${amount} dUSDC received. Still 0 XLM. She paid no gas.` });

  emit({ type: "step", id: "double", state: "running",
    text: "Now click it again — or let a thief replay it." });
  const double = await claimWithFeeBump(cast, remittance.balanceId);
  emit({ type: "step", id: "double", state: double.ok ? "done" : "refused", tx: double,
    text: double.ok ? "Unexpectedly accepted!" : "The ledger refuses. The money moved once, and only once." });
  emit({ type: "done", session: id });
}

async function runExpiry(emit, cast) {
  const WINDOW = 180;
  emit({ type: "step", id: "forgotten", state: "running",
    text: `A second remittance nobody claims. ${WINDOW}-second window standing in for 7 days — same predicates.` });
  const forgotten = await createRemittance(cast, { amount: "25", windowSeconds: WINDOW });
  emit({ type: "step", id: "forgotten", state: "done", tx: forgotten.tx,
    balanceId: forgotten.balanceId, deadlineUnix: forgotten.deadlineUnix,
    text: "25 dUSDC waiting. The clock is the ledger's, not ours." });

  emit({ type: "step", id: "early", state: "running", text: "Sari tries to grab it back early." });
  const early = await reclaimBySender(cast, forgotten.balanceId);
  emit({ type: "step", id: "early", state: early.ok ? "done" : "refused", tx: early,
    text: early.ok ? "Unexpectedly accepted!" : "Refused. Until the deadline, the money is her mother's alone." });

  emit({ type: "step", id: "wait", state: "running", text: "Waiting for the ledger to close past the deadline…" });
  await waitForLedgerTime(forgotten.deadlineUnix,
    { onTick: ({ remaining }) => emit({ type: "tick", remaining }) });
  emit({ type: "step", id: "wait", state: "done", text: "Deadline passed." });

  emit({ type: "step", id: "late", state: "running", text: "Mother tries to claim too late." });
  const late = await claimWithFeeBump(cast, forgotten.balanceId);
  emit({ type: "step", id: "late", state: late.ok ? "done" : "refused", tx: late,
    text: late.ok ? "Unexpectedly accepted!" : "Refused by the time predicate — no server decided this." });

  emit({ type: "step", id: "reclaim", state: "running", text: "Sari takes her unclaimed money home." });
  const reclaim = await reclaimBySender(cast, forgotten.balanceId);
  emit({ type: "step", id: "reclaim", state: reclaim.ok ? "done" : "refused", tx: reclaim,
    balances: await accountBalances(cast.sender.publicKey()),
    text: reclaim.ok ? "25 dUSDC back with Sari. Nothing was lost, nobody had to be trusted." : "Reclaim refused?!" });
  emit({ type: "done" });
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "GET" && (req.url === "/" || req.url.startsWith("/?"))) {
      const html = await readFile(new URL("../public/index.html", import.meta.url));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    if (req.method === "GET" && req.url === "/proof.json") {
      try {
        const proof = await readFile(new URL("../PROOF.json", import.meta.url));
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(proof);
      } catch { res.writeHead(404); return res.end("{}"); }
    }
    if (req.method === "POST" && (req.url === "/api/run" || req.url === "/api/expire")) {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      const emit = streamer(res);
      try {
        if (req.url === "/api/run") {
          const amount = normalizeAmount(body.amount ?? "150").replace(/\.?0+$/, "");
          if (Number(amount) > 500) throw new Error("demo wages are 1000 dUSDC — keep it under 500");
          await runMain(emit, amount);
        } else {
          const cast = sessions.get(body.session);
          if (!cast) throw new Error("run the remittance first — sessions live only in server memory");
          await runExpiry(emit, cast);
        }
      } catch (e) { emit({ type: "error", message: String(e.message ?? e) }); }
      return res.end();
    }
    res.writeHead(404); res.end("not found");
  } catch (e) {
    if (!res.headersSent) res.writeHead(500);
    res.end(String(e.message ?? e));
  }
});

server.listen(PORT, () => console.log(`TitipPulang demo → http://localhost:${PORT}  (Stellar testnet, no login)`));
