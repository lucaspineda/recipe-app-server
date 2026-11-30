// The billing store's Firestore code for the new offer, on the emulator: npm run test:emulator
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { Timestamp, getFirestore } from "firebase-admin/firestore";
import { firestoreStore } from "../src/billing/firestoreStore";
import { firestoreCreditsStore } from "../src/credits/firestoreCreditsStore";
import { resetFreeCredits } from "../src/credits/monthlyReset";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run with npm run test:emulator (needs the Firestore emulator)");

// firestoreStore uses the default app, like the server.
const app = initializeApp({ projectId: "demo-credits-reset" });
const db = getFirestore(app);

const LAST_RESET = Timestamp.fromDate(new Date("2026-11-20T00:00:00Z"));
const purchase = (paymentIntentId: string) => ({
  paymentIntentId,
  planId: 4,
  recipes: 10,
  amount: 690,
  currency: "brl",
  at: new Date("2026-11-28T12:00:00Z"),
});

async function clear() {
  await db.recursiveDelete(db.collection("users"));
  await db.recursiveDelete(db.collection("plans"));
}

describe("firestoreStore on the emulator", () => {
  before(async () => {
    await clear();
    const batch = db.batch();
    batch.set(db.doc("plans/premium"), {
      id: 2,
      name: "Premium",
      cost: 9.9,
      priceId: "price_month",
      annualPriceId: "price_year",
      annualCost: 79.9,
      legacyPriceIds: ["price_old_999"],
      recipeCount: 40,
      recommended: true,
    });
    batch.set(db.doc("plans/pack"), { id: 4, kind: "pack", name: "Pacote 10 receitas", cost: 6.9, priceId: "price_pack", recipeCount: 10 });
    batch.set(db.doc("plans/plus"), { id: 3, name: "Premium Plus", cost: 49.99, priceId: "price_plus", hidden: true });
    batch.set(db.doc("users/buyer"), {
      plan: { planId: 1, name: "Básico", cost: 0, recipeCount: 1, startedAt: LAST_RESET, updatedAt: LAST_RESET },
    });
    await batch.commit();
  });
  after(async () => {
    await clear();
    await deleteApp(app);
  });

  it("finds Premium by its monthly, yearly and older prices", async () => {
    for (const priceId of ["price_month", "price_year", "price_old_999"]) {
      assert.equal((await firestoreStore.getPlanByPriceId(priceId))?.id, 2, priceId);
    }
    assert.equal(await firestoreStore.getPlanByPriceId("price_unknown"), null);
    const premium = await firestoreStore.getPlanById(2);
    assert.equal(premium?.annualPriceId, "price_year");
    assert.equal(premium?.annualCost, 79.9);
    assert.equal((await firestoreStore.getPlanById(4))?.kind, "pack");
    assert.equal((await firestoreStore.getPlanById(3))?.hidden, true);
  });

  it("adds a pack once, even when the webhook and the browser report it at the same time", async () => {
    const outcomes = await Promise.all([
      firestoreStore.grantPackOnce("buyer", purchase("pi_same")),
      firestoreStore.grantPackOnce("buyer", purchase("pi_same")),
      firestoreStore.grantPackOnce("buyer", purchase("pi_same")),
    ]);
    assert.deepEqual(outcomes.sort(), ["already_granted", "already_granted", "granted"]);

    const plan = (await db.doc("users/buyer").get()).get("plan");
    assert.equal(plan.recipeCount, 11);
    assert.equal(plan.packRecipes, 10);
    assert.ok(plan.updatedAt.isEqual(LAST_RESET), "the free reset date doesn't move");
    const record = await db.doc("users/buyer/purchases/pi_same").get();
    assert.equal(record.get("recipes"), 10);
    assert.equal(record.get("amount"), 690);

    assert.equal(await firestoreStore.grantPackOnce("nobody", purchase("pi_other")), "no_user");
  });

  it("the monthly reset keeps the pack and adds the 3 free recipes", async () => {
    // 6 pack recipes left (4 used); the browser lowered both counts.
    await db.doc("users/buyer").update({ "plan.recipeCount": 6, "plan.packRecipes": 6 });
    const summary = await resetFreeCredits(firestoreCreditsStore(db), { now: new Date("2026-12-21T09:00:00Z"), dryRun: false });
    assert.equal(summary.written, 1);
    const plan = (await db.doc("users/buyer").get()).get("plan");
    assert.equal(plan.recipeCount, 9);
    assert.equal(plan.packRecipes, 6);
  });
});
