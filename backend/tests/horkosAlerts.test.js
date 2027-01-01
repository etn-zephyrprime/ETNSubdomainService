import { test } from "node:test";
import assert from "node:assert/strict";
import { runHorkosAlerts, formatAmount, openOffersMessage, timeLeft, STATUS } from "../services/horkosAlerts.js";
import { createHorkosSender } from "../utils/horkosAlertsScheduler.js";
import { visibleLength, footerVisibleLength } from "../utils/coreClashTelegram.js";

const ETN = { symbol: "ETN", decimals: 18, allowed: true };
const USDC = { symbol: "USDC", decimals: 6, allowed: true };
const NOON = Date.UTC(2027, 0, 2, 12);
const EARLY = Date.UTC(2027, 0, 2, 3);
const offer = (id, over = {}) => ({ id, maker: "0xseller", taker: null, expiresAt: 0, status: STATUS.Open, sellAmount: 100n * 10n ** 18n, buyAmount: 1_000_000n, sell: ETN, buy: USDC, ...over });
const ev = (kind, offerId, block, index = 0) => ({ kind, offerId, block, index, txHash: `0x${kind}${offerId}` });

function world({ offers = [], events = [], head = 100, state = { block: 90, digestDay: "2027-01-02" }, failing = () => false } = {}) {
  const w = { sent: [], saved: state, offers, events, head, failing, ranges: [] };
  w.run = (nowMs = NOON) =>
    runHorkosAlerts({
      chain: {
        head: async () => w.head,
        events: async (from, to) => { w.ranges.push([from, to]); return w.events.filter((e) => e.block >= from && e.block <= to); },
        offer: async (id) => w.offers.find((o) => o.id === id),
        allOffers: async () => w.offers,
      },
      send: async (html) => { if (w.failing(html)) throw new Error("telegram down"); w.sent.push(html); },
      nameOf: async (a) => `${a.slice(2)}.etn`,
      loadState: async () => structuredClone(w.saved),
      saveState: async (s) => { w.saved = structuredClone(s); },
      nowMs,
      digestHourUtc: 10,
    });
  return w;
}

test("amounts are exact and grouped", () => {
  assert.equal(formatAmount(1234567n * 10n ** 18n, ETN), "1,234,567 ETN");
  assert.equal(formatAmount(1_500_001n, USDC), "1.500001 USDC");
});

test("time left", () => {
  assert.equal(timeLeft(0, 1000), "no expiry");
  assert.equal(timeLeft(1000 + 6 * 86400 + 7200, 1000), "6d 2h left");
  assert.equal(timeLeft(1000 + 30, 1000), "1m left");
});

test("first run starts from now instead of replaying old offers", async () => {
  const w = world({ offers: [offer(1)], events: [ev("created", 1, 50)], state: {} });
  await w.run(EARLY);
  assert.deepEqual(w.sent, []);
  assert.equal(w.saved.block, 100);
});

test("announces a new offer and a completed trade once each, in order", async () => {
  const w = world({ offers: [offer(3), offer(2, { status: STATUS.Completed, taker: "0xbuyer" })], events: [ev("created", 3, 95), ev("completed", 2, 96)] });
  await w.run();
  await w.run();
  assert.equal(w.sent.length, 2);
  assert.match(w.sent[0], /New offer #3[\s\S]*100 ETN[\s\S]*1 USDC[\s\S]*1 ETN = 0\.01 USDC[\s\S]*seller\.etn[\s\S]*#\/offer\/3[\s\S]*tx\/0xcreated3/);
  assert.match(w.sent[1], /Trade #2 completed[\s\S]*seller\.etn[\s\S]*buyer\.etn[\s\S]*tx\/0xcompleted2/);
});

test("reserved, finished, expired and delisted offers aren't announced as new", async () => {
  const offers = [
    offer(1, { taker: "0xbuyer" }),
    offer(2, { status: STATUS.Cancelled }),
    offer(3, { expiresAt: NOON / 1000 - 1 }),
    offer(4, { buy: { ...USDC, allowed: false } }),
  ];
  const w = world({ offers, events: offers.map((o) => ev("created", o.id, 95, o.id)), state: { block: 90 } });
  await w.run();
  assert.deepEqual(w.sent, []); // the daily list has nothing to offer either, so it stays quiet
  assert.equal(w.saved.digestDay, "2027-01-02");
});

test("a failed send is retried without repeating the one before it", async () => {
  const w = world({ offers: [offer(1), offer(2)], events: [ev("created", 1, 95, 0), ev("created", 2, 95, 1)] });
  w.failing = (html) => html.includes("#2");
  await assert.rejects(w.run(), /telegram down/);
  w.failing = () => false;
  await w.run();
  assert.deepEqual(w.sent.map((m) => m.match(/#(\d)/)[1]), ["1", "2"]);
});

test("an alert that can never be sent is dropped after 30 tries", async () => {
  const w = world({ offers: [offer(1), offer(2)], events: [ev("created", 1, 95, 0), ev("created", 2, 95, 1)], failing: (html) => html.includes("#1<") });
  for (let i = 0; i < 29; i++) await assert.rejects(w.run());
  await w.run();
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0], /#2/);
});

test("catching up after downtime covers every block in steps the RPC accepts", async () => {
  const w = world({ head: 1300, state: { block: 100, digestDay: "2027-01-02" } });
  await w.run();
  assert.deepEqual(w.ranges, [[101, 600], [601, 1100], [1101, 1300]]);
});

test("daily list: once a day, after the hour, newest first", async () => {
  const w = world({ offers: [offer(1), offer(2, { taker: "0xbuyer" }), offer(3, { expiresAt: NOON / 1000 + 7200 })], state: { block: 100, digestDay: "2027-01-01" } });
  await w.run(EARLY);
  assert.equal(w.sent.length, 0);
  await w.run();
  await w.run(NOON + 3600_000);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0], /2 open offers[\s\S]*#3[\s\S]*2h left[\s\S]*#1[\s\S]*no expiry/);
  assert.doesNotMatch(w.sent[0], /#2</);
  await w.run(NOON + 86400_000);
  assert.equal(w.sent.length, 2);
});

test("a long daily list is cut to fit under the logo and says how many are left out", () => {
  const html = openOffersMessage(Array.from({ length: 80 }, (_, i) => offer(80 - i)), NOON / 1000);
  assert.ok(visibleLength(html) + footerVisibleLength() <= 1024);
  const shown = html.match(/^• /gm).length;
  assert.ok(shown > 3);
  assert.match(html, new RegExp(`and ${80 - shown} more`));
});

test("the logo is uploaded once then reused, and a failed photo falls back to text", async () => {
  const photos = [], texts = [];
  let broken = false;
  const destination = { chatId: "-100", threadId: 7 };
  const send = createHorkosSender({
    destination,
    sendPhoto: async (photo, html, opts) => { if (broken) throw new Error("bad photo"); photos.push([photo, opts]); return { photo: [{ file_id: "small" }, { file_id: "big" }] }; },
    sendMessage: async (html, opts) => texts.push([html, opts]),
  });
  await send("a");
  await send("b");
  broken = true;
  await send("c");
  assert.ok(Buffer.isBuffer(photos[0][0]));
  assert.equal(photos[1][0], "big");
  assert.equal(photos[0][1].threadId, 7);
  assert.equal(photos[0][1].chatId, "-100");
  assert.deepEqual(texts, [["c", destination]]);
});
