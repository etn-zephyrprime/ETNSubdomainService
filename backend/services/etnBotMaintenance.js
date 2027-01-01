// backend/services/etnBotMaintenance.js
//
// Shared by the ETN accumulator bot's one-off maintenance scripts (scripts/resetOldEtnBotLedger.js,
// scripts/buyEtnOnKucoin.js): holding the bot's lease while the books are edited, and the "bot is idle"
// check. Dependencies are injected so the rules are unit-tested (tests/etnBotMaintenance.test.js).
//
// The lease (state/etnAccumulatorBotState.js) expires LEASE_MS (150 s) after its last renewal. A script
// takes it with forceBotLease, waits for any check already running to finish, and then renews it about
// every 45 s with claimBotLease. If a renewal says someone else holds it — or renewals have failed for
// long enough that it may have expired — the lease is LOST: check() throws, and the script stops before its
// next action. release() in a finally hands it back.

export const LEASE_RENEW_MS = 45000;
export const LEASE_SETTLE_MS = 45000; // how long a check already running may take to finish
const LEASE_MS = 150000;
// Renewals failing (R2 errors) this long leaves too little margin before the lease could lapse.
const LEASE_UNSURE_MS = LEASE_MS - LEASE_RENEW_MS;

export class LeaseLostError extends Error {
  constructor(msg) {
    super(msg);
    this.name = "LeaseLostError";
  }
}

export function createLeaseKeeper({ owner, force, claim, release, now = () => Date.now(), setTimer = setInterval, clearTimer = clearInterval, log = console.log }) {
  let lastOk = 0;
  let lost = null;
  let timer = null;
  async function renew() {
    if (lost) return false;
    try {
      const r = await claim(owner);
      if (!r?.ok) {
        lost = `another instance (${r?.holder || "unknown"}) holds the bot's lease`;
        return false;
      }
      lastOk = now();
      return true;
    } catch (err) {
      if (now() - lastOk > LEASE_UNSURE_MS) lost = `the lease couldn't be renewed for ${Math.round((now() - lastOk) / 1000)} s (${err.message})`;
      return false;
    }
  }
  return {
    async take() {
      await force(owner);
      lastOk = now();
      timer = setTimer(() => {
        renew().catch(() => null);
      }, LEASE_RENEW_MS);
      timer?.unref?.();
    },
    renew,
    /** Throws LeaseLostError if the lease is gone; renews first when it's due. Call before every action. */
    async check() {
      if (!lost && now() - lastOk >= LEASE_RENEW_MS) await renew();
      if (!lost && now() - lastOk > LEASE_UNSURE_MS) lost = "the lease hasn't been renewed in time";
      if (lost) throw new LeaseLostError(`Stopped: ${lost}. Nothing more was done; re-run to continue.`);
    },
    isLost: () => lost,
    async release() {
      if (timer) clearTimer(timer);
      timer = null;
      try {
        await release(owner);
      } catch (err) {
        log(`⚠️  Couldn't release the lease (${err.message}); it lapses by itself within 150 s.`);
      }
    },
  };
}

/** Why the books can't be edited right now (a trade or leg in flight), or null. */
export function busyReason(state) {
  if (!state) return "no live books in R2";
  if (state.pending) return `a ${state.pending.kind} transaction is in flight (${state.pending.txHash})`;
  if (state.hedgeLeg) return "a hedge's exchange leg is unfinished (hedgeLeg)";
  if (state.arbLeg) return "a CEX arbitrage leg is unfinished (arbLeg)";
  if (state.gapLeg) return "a gap trade's second leg is unfinished (gapLeg)";
  if (state.gapRebalancePending) return "a gap book rebalance is in flight (gapRebalancePending)";
  if (state.horkosLeg) return `a Horkos fill (offer #${state.horkosLeg.offerId}) is between its two steps (horkosLeg)`;
  return null;
}
