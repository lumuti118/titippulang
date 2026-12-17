import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import {
  CLAIM_WINDOW_SECONDS, claimDeadline, normalizeAmount, receiptHash,
  remittanceClaimants, stroopsToXlm, whoCanClaim,
} from "../src/stellar.mjs";

const sender = Keypair.random().publicKey();
const recipient = Keypair.random().publicKey();
const issuer = Keypair.random().publicKey();

test("claim window is 7 days by default", () => {
  assert.equal(CLAIM_WINDOW_SECONDS, 604800);
  assert.equal(claimDeadline(1_700_000_000), 1_700_000_000 + 604800);
  assert.equal(claimDeadline(1_700_000_000, 55), 1_700_000_055);
});

test("bad deadlines are refused, not silently fixed", () => {
  assert.throws(() => claimDeadline(0));
  assert.throws(() => claimDeadline(1_700_000_000, 0));
  assert.throws(() => claimDeadline(1_700_000_000, -5));
  assert.throws(() => claimDeadline(1_700_000_000, 1.5));
});

test("exactly one person can claim at any ledger time — the boundary belongs to the sender", () => {
  const d = 1_700_604_800;
  assert.equal(whoCanClaim(d, d - 1), "recipient");
  assert.equal(whoCanClaim(d, d), "sender");      // predicateBeforeAbsoluteTime is strict <
  assert.equal(whoCanClaim(d, d + 1), "sender");
  for (let t = d - 100000; t <= d + 100000; t += 997) {
    assert.ok(["recipient", "sender"].includes(whoCanClaim(d, t)));
  }
});

test("claimants: recipient before the deadline, sender NOT-before it", () => {
  const [a, b] = remittanceClaimants({ recipient, sender, deadlineUnix: 1_700_604_800 });
  assert.equal(a.destination, recipient);
  assert.equal(b.destination, sender);
  const ja = JSON.stringify(a.predicate), jb = JSON.stringify(b.predicate);
  assert.match(ja, /before_absolute_time|beforeAbsoluteTime/);
  assert.match(jb, /not/);
  assert.match(ja, /1700604800/);
  assert.match(jb, /1700604800/); // same instant on both sides: no gap, no overlap
});

test("receipt hash commits to every field and hides behind its nonce", () => {
  const base = { sender, recipient, assetCode: "dUSDC", issuer, amount: "150",
    deadlineUnix: 1_700_604_800, nonce: "aa".repeat(16) };
  const h = receiptHash(base);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(receiptHash(base), h);                       // deterministic
  assert.equal(receiptHash({ ...base, amount: "150.0000000" }), h); // canonical amount
  for (const change of [{ amount: "151" }, { recipient: sender }, { sender: recipient },
      { deadlineUnix: base.deadlineUnix + 1 }, { nonce: "bb".repeat(16) },
      { assetCode: "USDC" }, { issuer: sender }]) {
    assert.notEqual(receiptHash({ ...base, ...change }), h, JSON.stringify(change));
  }
});

test("amounts follow Stellar rules: positive, max 7 decimals", () => {
  assert.equal(normalizeAmount("150"), "150.0000000");
  assert.equal(normalizeAmount("0.0000001"), "0.0000001");
  for (const bad of ["0", "-1", "1.00000001", "abc", "", "1e3", "1,5"]) {
    assert.throws(() => normalizeAmount(bad), bad);
  }
});

test("stroops convert without float drift in the display", () => {
  assert.equal(stroopsToXlm(100), "0.0000100");
  assert.equal(stroopsToXlm(10_000_000), "1.0000000");
  assert.equal(stroopsToXlm(0), "0.0000000");
});
