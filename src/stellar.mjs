// TitipPulang — one-click remittance claims on Stellar.
//
// Three classic Stellar primitives, composed into one flow for the family of
// an Indonesian migrant worker (TKI):
//
//   1. Claimable balance   — the sender locks the money to the recipient's
//      address before that account even exists. A time predicate gives the
//      recipient 7 days to claim; after that, only the sender can take it
//      back. No custodian holds the funds in between — the ledger does.
//   2. Sponsored reserves  — the recipient's account and asset trustline are
//      created with a starting balance of exactly 0 XLM. The relayer
//      sponsors the reserves, so she never has to buy crypto to receive it.
//   3. Fee-bump            — the recipient signs the claim herself, but the
//      relayer wraps it in a fee-bump transaction and pays the network fee.
//      An account holding 0 XLM can still move money.
//
// Testnet only. The asset is `dUSDC`, a demo dollar issued by a throwaway
// testnet issuer created for each run — it is NOT real USDC and has no value.
// On mainnet the identical flow uses Circle's USDC issuer; nothing else in
// this file changes.

import { createHash, randomBytes } from "node:crypto";
import {
  Asset, BASE_FEE, Claimant, Horizon, Keypair, Memo, Networks, Operation,
  TransactionBuilder, getClaimableBalanceIdFromResult, xdr,
} from "@stellar/stellar-sdk";

export const HORIZON_URL = "https://horizon-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";
export const NETWORK = Networks.TESTNET;
export const ASSET_CODE = "dUSDC"; // demo dollar, testnet only — never "USDC"
export const CLAIM_WINDOW_SECONDS = 7 * 24 * 60 * 60;

export const server = new Horizon.Server(HORIZON_URL);
export const explorerTx = (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const explorerAccount = (id) => `https://stellar.expert/explorer/testnet/account/${id}`;

/* ---------------- pure logic (unit-tested, no network) ---------------- */

/** Absolute unix deadline for a claim window that starts at `startUnix`. */
export function claimDeadline(startUnix, windowSeconds = CLAIM_WINDOW_SECONDS) {
  if (!Number.isFinite(startUnix) || startUnix <= 0) throw new Error("startUnix must be a positive unix time");
  if (!Number.isInteger(windowSeconds) || windowSeconds <= 0) throw new Error("windowSeconds must be a positive integer");
  return Math.floor(startUnix) + windowSeconds;
}

/**
 * The two claimants that make a remittance safe:
 *  - recipient: can claim only BEFORE the deadline
 *  - sender:    can claim only NOT-before the deadline (i.e. from then on)
 * Exactly one of them can ever claim at any ledger close time, and the
 * ledger — not our server — enforces it.
 */
export function remittanceClaimants({ recipient, sender, deadlineUnix }) {
  const before = Claimant.predicateBeforeAbsoluteTime(String(deadlineUnix));
  return [
    new Claimant(recipient, before),
    new Claimant(sender, Claimant.predicateNot(before)),
  ];
}

/** Who may claim at a given ledger close time. Mirrors the predicates above. */
export function whoCanClaim(deadlineUnix, ledgerCloseUnix) {
  return ledgerCloseUnix < deadlineUnix ? "recipient" : "sender";
}

/**
 * Public receipt hash. Committed on-chain as the memo hash of the
 * claimable-balance transaction, so anyone holding the receipt fields can
 * prove this exact remittance is the one on the ledger — without any name,
 * phone number, or other personal data ever touching the chain. A random
 * nonce keeps the hash from being guessable from public fields alone.
 */
export function receiptHash({ sender, recipient, assetCode, issuer, amount, deadlineUnix, nonce }) {
  const canonical = ["titippulang/v1", sender, recipient, assetCode, issuer,
    normalizeAmount(amount), String(deadlineUnix), nonce].join("|");
  return createHash("sha256").update(canonical).digest("hex");
}

export function newNonce() { return randomBytes(16).toString("hex"); }

/** Stellar amounts: positive, at most 7 decimal places. Returns canonical string. */
export function normalizeAmount(amount) {
  const s = String(amount).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(s)) throw new Error(`invalid Stellar amount: ${amount}`);
  const n = Number(s);
  if (!(n > 0)) throw new Error("amount must be positive");
  return n.toFixed(7);
}

export function stroopsToXlm(stroops) { return (Number(stroops) / 1e7).toFixed(7); }

/* ---------------- network helpers ---------------- */

export async function ledgerCloseUnix() {
  const page = await server.ledgers().order("desc").limit(1).call();
  return Math.floor(new Date(page.records[0].closed_at).getTime() / 1000);
}

export async function fundWithFriendbot(publicKey) {
  const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) throw new Error(`Friendbot refused ${publicKey}: HTTP ${res.status}`);
  return res.json();
}

export async function accountBalances(publicKey) {
  try {
    const acct = await server.loadAccount(publicKey);
    return acct.balances.map((b) => ({
      asset: b.asset_type === "native" ? "XLM" : b.asset_code,
      issuer: b.asset_issuer ?? null,
      balance: b.balance,
      sponsor: b.sponsor ?? null,
    }));
  } catch (e) {
    if (e?.response?.status === 404) return null; // account does not exist yet
    throw e;
  }
}

async function build(sourceKeypair, ops, { memo = null, fee = BASE_FEE } = {}) {
  const account = await server.loadAccount(sourceKeypair.publicKey());
  const b = new TransactionBuilder(account, { fee, networkPassphrase: NETWORK });
  for (const op of ops) b.addOperation(op);
  if (memo) b.addMemo(memo);
  return b.setTimeout(240).build();
}

/**
 * Submit and never throw for a ledger rejection: a refused claim is a result
 * we want to show, with its hash and result codes, not an exception to hide.
 */
const okResult = (r) => ({ ok: true, hash: r.hash, ledger: r.ledger, feeCharged: r.fee_charged,
  resultXdr: r.result_xdr, createdAt: r.created_at, explorer: explorerTx(r.hash) });

/** Human-readable verdict keys out of a TransactionResult XDR, e.g.
 *  ["tx_fee_bump_inner_failed", "tx_failed", "claim_claimable_balance", "does_not_exist"] */
export function resultCodesFromXdr(resultXdr) {
  const tree = JSON.parse(JSON.stringify(xdr.TransactionResult.fromXDR(resultXdr, "base64"),
    (k, v) => (typeof v === "bigint" ? String(v) : v)));
  const skip = new Set(["fee_charged", "result", "ext", "transaction_hash", "op_inner", "v0"]);
  const codes = [];
  (function walk(node) {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node)) {
      if (!skip.has(k) && !codes.includes(k)) codes.push(k);
      if (typeof v === "string" && !skip.has(k) && /^[a-z_]+$/.test(v) && !codes.includes(v)) codes.push(v);
      walk(v);
    }
  })(tree.result);
  return codes;
}

/**
 * Async submission + poll by hash. The synchronous endpoint holds the socket
 * open until a ledger closes, which dies on slow connections — exactly the
 * connection a family in Banyuwangi is likely to have. This way a dropped
 * request is harmless: the hash is known before we send, and we simply ask
 * the ledger what happened to it.
 */
export async function submit(tx) {
  const hash = Buffer.from(tx.hash()).toString("hex"); // SDK returns Uint8Array, not Buffer
  const body = new URLSearchParams({ tx: tx.toXDR() });
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${HORIZON_URL}/transactions_async`,
        { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
      const data = await res.json().catch(() => ({}));
      if (res.status === 400 && data?.extras?.result_codes) {
        return { ok: false, hash, resultCodes: data.extras.result_codes,
          resultXdr: data.extras.result_xdr ?? null, explorer: explorerTx(hash) };
      }
      if (data.tx_status === "ERROR") throw new Error(`Horizon rejected envelope: ${JSON.stringify(data)}`);
      break; // PENDING or DUPLICATE — now just watch the ledger
    } catch (e) {
      if (attempt === 3) throw e;
      await sleep(3000 * attempt);
    }
  }
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    try {
      const r = await server.transactions().transaction(hash).call();
      return r.successful ? okResult(r)
        : { ok: false, hash, ledger: r.ledger, feeCharged: r.fee_charged,
            resultCodes: resultCodesFromXdr(r.result_xdr), resultXdr: r.result_xdr,
            createdAt: r.created_at, explorer: explorerTx(hash) };
    } catch (e) {
      if (e?.response?.status !== 404) { /* transient read error: keep polling */ }
      await sleep(2500);
    }
  }
  throw new Error(`transaction ${hash} not in a ledger after 150s`);
}

function must(result, what) {
  if (!result.ok) throw new Error(`${what} was rejected by the ledger: ${JSON.stringify(result.resultCodes)} (tx ${result.hash})`);
  return result;
}

/* ---------------- the flow ---------------- */

/**
 * Fresh testnet cast for one run. The recipient is deliberately NOT funded
 * and NOT created — her address exists only as a key on her phone.
 */
export async function setupCast({ onStep = () => {} } = {}) {
  const issuer = Keypair.random();    // throwaway dUSDC issuer (demo only)
  const sender = Keypair.random();    // Sari, working abroad
  const relayer = Keypair.random();   // TitipPulang: sponsors reserves, pays fees
  const recipient = Keypair.random(); // Ibu Lastri at home — 0 XLM, no account
  const asset = new Asset(ASSET_CODE, issuer.publicKey());

  for (const [name, kp] of [["issuer", issuer], ["sender", sender], ["relayer", relayer]]) {
    await fundWithFriendbot(kp.publicKey());
    onStep({ step: "friendbot", who: name, account: kp.publicKey() });
  }

  // Sender opens a dUSDC trustline, issuer pays her demo wages.
  const trustTx = await build(sender, [Operation.changeTrust({ asset })]);
  trustTx.sign(sender);
  must(await submit(trustTx), "sender trustline");

  const wagesTx = await build(issuer, [Operation.payment({
    destination: sender.publicKey(), asset, amount: "1000" })]);
  wagesTx.sign(issuer);
  const wages = must(await submit(wagesTx), "demo wages");
  onStep({ step: "wages", tx: wages });

  return { issuer, sender, relayer, recipient, asset };
}

/**
 * Step 1 — Sari sends. One claimable balance, two time-locked claimants,
 * receipt hash in the memo. The recipient account need not exist.
 */
export async function createRemittance(cast, { amount, windowSeconds = CLAIM_WINDOW_SECONDS }) {
  const { sender, recipient, asset } = cast;
  const start = await ledgerCloseUnix();
  const deadlineUnix = claimDeadline(start, windowSeconds);
  const nonce = newNonce();
  const receipt = { sender: sender.publicKey(), recipient: recipient.publicKey(),
    assetCode: ASSET_CODE, issuer: asset.getIssuer(), amount: normalizeAmount(amount),
    deadlineUnix, nonce };
  const hash = receiptHash(receipt);

  const tx = await build(sender, [Operation.createClaimableBalance({
    asset, amount: normalizeAmount(amount),
    claimants: remittanceClaimants({ recipient: recipient.publicKey(),
      sender: sender.publicKey(), deadlineUnix }),
  })], { memo: Memo.hash(Buffer.from(hash, "hex")) });
  tx.sign(sender);
  const result = must(await submit(tx), "create claimable balance");

  const balanceId = getClaimableBalanceIdFromResult(
    xdr.TransactionResult.fromXDR(result.resultXdr, "base64"), 0);
  return { ...receipt, receiptHash: hash, balanceId, windowSeconds, tx: result };
}

/**
 * Step 2 — sponsored onboarding. The relayer sponsors the recipient's
 * account reserve AND her trustline reserve, in one transaction, starting
 * balance 0 XLM. She signs only to accept the sponsorship.
 */
export async function onboardRecipient(cast) {
  const { relayer, recipient, asset } = cast;
  const tx = await build(relayer, [
    Operation.beginSponsoringFutureReserves({ sponsoredId: recipient.publicKey() }),
    Operation.createAccount({ destination: recipient.publicKey(), startingBalance: "0" }),
    Operation.changeTrust({ asset, source: recipient.publicKey() }),
    Operation.endSponsoringFutureReserves({ source: recipient.publicKey() }),
  ]);
  tx.sign(relayer, recipient);
  return must(await submit(tx), "sponsored onboarding");
}

/**
 * Step 3 — the one click. The recipient signs her own claim; the relayer
 * fee-bumps it and pays the network fee, so her 0 XLM balance is no obstacle.
 * Returns the ledger's verdict either way (a second click is refused).
 */
export async function claimWithFeeBump(cast, balanceId) {
  const { relayer, recipient } = cast;
  const inner = await build(recipient, [Operation.claimClaimableBalance({ balanceId })]);
  inner.sign(recipient);
  const bumped = TransactionBuilder.buildFeeBumpTransaction(
    relayer, String(Number(BASE_FEE) * 2), inner, NETWORK);
  bumped.sign(relayer);
  return submit(bumped);
}

/** After the deadline the sender — and only the sender — takes the money back. */
export async function reclaimBySender(cast, balanceId) {
  const tx = await build(cast.sender, [Operation.claimClaimableBalance({ balanceId })]);
  tx.sign(cast.sender);
  return submit(tx);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait until the ledger itself has closed past `unix` (predicates use ledger time). */
export async function waitForLedgerTime(unix, { onTick = () => {} } = {}) {
  for (;;) {
    const now = await ledgerCloseUnix();
    onTick({ ledgerUnix: now, targetUnix: unix, remaining: Math.max(0, unix - now) });
    if (now >= unix) return now;
    await sleep(Math.min(5000, Math.max(1000, (unix - now) * 1000)));
  }
}
