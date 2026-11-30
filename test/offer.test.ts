import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type Stripe from "stripe";
import { FREE_PLAN, setup } from "./fakes";
import { HttpError } from "../src/billing/errors";
import { confirmSubscription, createSetupIntent } from "../src/billing/checkout";
import { completePackPayment, createPackPayment } from "../src/billing/pack";
import { handleStripeEvent } from "../src/billing/webhookEvents";
import { downgradeToFree } from "../src/billing/access";

const DAY = 86400;
const newUser = (plan: Record<string, unknown> = FREE_PLAN) => ({ u1: { email: "cook@example.com", plan: { ...plan } } });

function event(type: string, object: unknown): Stripe.Event {
  return { id: `evt_${type}`, type, data: { object } } as unknown as Stripe.Event;
}

async function rejectsWith(promise: Promise<unknown>, status: number): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${error}`);
    assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected an HttpError ${status}`);
}

async function subscribe(deps: any, body: Record<string, unknown>) {
  const { customerId } = await createSetupIntent("u1", deps);
  return confirmSubscription("u1", { customerId, paymentMethodId: "pm_1", ...body }, deps);
}

// Buys the pack the way the web app does: create, confirm in the browser, then complete.
async function buyPack(fake: any, deps: any, uid = "u1") {
  const created = await createPackPayment(uid, { planId: 4 }, deps);
  fake.confirmPackInBrowser(created.paymentIntentId);
  return { created, done: await completePackPayment(uid, { paymentIntentId: created.paymentIntentId }, deps) };
}

describe("Premium, monthly or yearly", () => {
  it("monthly charges the new R$9,90 price", async () => {
    const { store, fake, deps } = setup(newUser());
    const result = await subscribe(deps, { planId: 2 });
    const sub = fake.subscriptions.get(result.subscriptionId);
    assert.equal(sub.items.data[0].price.id, "price_premium");
    const plan = store.doc("u1").plan!;
    assert.equal(plan.cost, 9.9);
    assert.equal(plan.interval, "month");
    assert.equal(plan.recipeCount, 40);
    assert.equal(plan.monthlyRecipes, 40);
  });

  it("yearly charges R$79,90 once a year and still gives 40 recipes a month", async () => {
    const { store, fake, deps } = setup(newUser());
    const result = await subscribe(deps, { planId: 2, interval: "year" });

    const sub = fake.subscriptions.get(result.subscriptionId);
    assert.equal(sub.items.data[0].price.id, "price_premium_year");
    assert.equal(sub.metadata.interval, "year");
    const plan = store.doc("u1").plan!;
    assert.equal(plan.planId, 2);
    assert.equal(plan.name, "Premium");
    assert.equal(plan.cost, 79.9);
    assert.equal(plan.interval, "year");
    assert.equal(plan.recipeCount, 40);
    // The daily credits job refills to this every 30 days (see monthlyReset.test.ts).
    assert.equal(plan.monthlyRecipes, 40);
  });

  it("the yearly renewal webhook keeps interval and refills", async () => {
    const { store, fake, deps } = setup(newUser());
    const { subscriptionId } = await subscribe(deps, { planId: 2, interval: "year" });
    await store.patchPlan("u1", { recipeCount: 2 });
    const nextEnd = fake.nowSeconds + 395 * DAY;

    await handleStripeEvent(
      event("invoice.paid", {
        object: "invoice",
        subscription: subscriptionId,
        billing_reason: "subscription_cycle",
        lines: { data: [{ period: { end: nextEnd } }] },
      }),
      deps,
    );
    const plan = store.doc("u1").plan!;
    assert.equal(plan.interval, "year");
    assert.equal(plan.recipeCount, 40);
    assert.equal((plan.expiresAt as Date).getTime(), nextEnd * 1000);
  });

  it("a subscriber still on the old R$9,99 price renews as Premium", async () => {
    const { store, fake, deps } = setup({
      u1: {
        plan: { planId: 2, name: "Premium", cost: 9.99, recipeCount: 3, expiresAt: new Date(1_780_000_000 * 1000) },
        billing: { customerId: "cus_1", subscriptionId: "sub_old", status: "active" },
      },
    });
    // No planId in the metadata, so only the legacy price id can find the plan.
    fake.addSubscription({ id: "sub_old", customer: "cus_1", price: "price_premium_999", metadata: { uid: "u1" } });
    const nextEnd = 1_780_000_000 + 30 * DAY;

    const outcome = await handleStripeEvent(
      event("invoice.paid", { object: "invoice", subscription: "sub_old", lines: { data: [{ period: { end: nextEnd } }] } }),
      deps,
    );
    assert.equal(outcome, "granted plan 2 to u1");
    assert.equal(store.doc("u1").plan?.recipeCount, 40);
    assert.equal(store.doc("u1").plan?.interval, "month");
  });

  it("Premium Plus is retired and the pack isn't a subscription", async () => {
    const { deps } = setup(newUser());
    await rejectsWith(subscribe(deps, { planId: 3 }), 400);
    await rejectsWith(subscribe(deps, { planId: 4 }), 400);
    await rejectsWith(subscribe(deps, { planId: 1, interval: "year" }), 400);
  });
});

describe("Pacote 10 receitas", () => {
  it("charges the one-off Stripe price by card", async () => {
    const { fake, deps } = setup(newUser());
    const { paymentIntentId, clientSecret } = await createPackPayment("u1", { planId: 4 }, deps);
    const pi = fake.paymentIntents.get(paymentIntentId);
    assert.equal(clientSecret, "pi_pack_secret");
    assert.equal(pi.amount, 690);
    assert.equal(pi.currency, "brl");
    assert.deepEqual(pi.payment_method_types, ["card"]);
    assert.deepEqual(pi.metadata, { uid: "u1", kind: "pack", planId: "4", priceId: "price_pack10", recipes: "10" });
    assert.equal(fake.customers.get(pi.customer).metadata.uid, "u1");
  });

  it("adds 10 recipes once, whether the browser or the webhook reports it first", async () => {
    const { store, fake, deps } = setup(newUser({ ...FREE_PLAN, recipeCount: 0, updatedAt: new Date("2026-11-20T00:00:00Z") }));
    const { created, done } = await buyPack(fake, deps);
    assert.equal(done.status, "succeeded");
    assert.equal(store.doc("u1").plan?.recipeCount, 10);
    assert.equal(store.doc("u1").plan?.packRecipes, 10);

    // A retried "complete" and the webhook for the same payment change nothing.
    await completePackPayment("u1", { paymentIntentId: created.paymentIntentId }, deps);
    const outcome = await handleStripeEvent(event("payment_intent.succeeded", fake.paymentIntents.get(created.paymentIntentId)), deps);
    assert.equal(outcome, `pack ${created.paymentIntentId}: already_granted`);
    assert.equal(store.doc("u1").plan?.recipeCount, 10);
    assert.equal(store.purchases.size, 1);
    // The free reset keeps its date.
    assert.deepEqual(store.doc("u1").plan?.updatedAt, new Date("2026-11-20T00:00:00Z"));
  });

  it("the webhook alone is enough if the browser closes after paying", async () => {
    const { store, fake, deps } = setup(newUser({ ...FREE_PLAN, recipeCount: 2 }));
    const { paymentIntentId } = await createPackPayment("u1", { planId: 4 }, deps);
    fake.confirmPackInBrowser(paymentIntentId);

    const outcome = await handleStripeEvent(event("payment_intent.succeeded", fake.paymentIntents.get(paymentIntentId)), deps);
    assert.equal(outcome, "granted pack 10 recipes to u1");
    // On top of the 2 free recipes left.
    assert.equal(store.doc("u1").plan?.recipeCount, 12);
    assert.equal(store.doc("u1").plan?.packRecipes, 10);
  });

  it("a second pack adds to what is left of the first", async () => {
    const { store, fake, deps } = setup(newUser({ ...FREE_PLAN, recipeCount: 0 }));
    await buyPack(fake, deps);
    await store.patchPlan("u1", { recipeCount: 4, packRecipes: 4 });
    await buyPack(fake, deps);
    assert.equal(store.doc("u1").plan?.recipeCount, 14);
    assert.equal(store.doc("u1").plan?.packRecipes, 14);
  });

  it("a declined card adds nothing and says why", async () => {
    const { store, fake, deps } = setup(newUser({ ...FREE_PLAN, recipeCount: 0 }));
    fake.nextPackPayment = "declined:insufficient_funds";
    const { paymentIntentId } = await createPackPayment("u1", { planId: 4 }, deps);
    fake.confirmPackInBrowser(paymentIntentId);

    const error = await rejectsWith(completePackPayment("u1", { paymentIntentId }, deps), 402);
    assert.match(String(error.body.message), /saldo insuficiente/);
    assert.equal(store.doc("u1").plan?.recipeCount, 0);
    assert.equal(store.purchases.size, 0);
  });

  it("3-D Secure still pending: nothing yet", async () => {
    const { store, fake, deps } = setup(newUser({ ...FREE_PLAN, recipeCount: 0 }));
    fake.nextPackPayment = "requires_action";
    const { paymentIntentId } = await createPackPayment("u1", { planId: 4 }, deps);
    fake.confirmPackInBrowser(paymentIntentId);
    const result = await completePackPayment("u1", { paymentIntentId }, deps);
    assert.equal(result.status, "requires_action");
    assert.equal(store.doc("u1").plan?.recipeCount, 0);
  });

  it("someone else's payment can't be claimed", async () => {
    const { store, fake, deps } = setup({ ...newUser(), u2: { plan: { ...FREE_PLAN } } });
    const { paymentIntentId } = await createPackPayment("u1", { planId: 4 }, deps);
    fake.confirmPackInBrowser(paymentIntentId);
    await rejectsWith(completePackPayment("u2", { paymentIntentId }, deps), 404);
    assert.equal(store.doc("u2").plan?.recipeCount, 3);
  });

  it("only the pack is sold this way", async () => {
    const { deps } = setup(newUser());
    await rejectsWith(createPackPayment("u1", { planId: 2 }, deps), 400);
    await rejectsWith(createPackPayment("u1", { planId: 99 }, deps), 400);
    await rejectsWith(createPackPayment("u1", {}, deps), 400);
  });

  it("an unlimited plan doesn't need a pack", async () => {
    const { deps } = setup(newUser({ planId: 3, name: "Premium Plus", cost: 49.99, recipeCount: null }));
    const error = await rejectsWith(createPackPayment("u1", { planId: 4 }, deps), 409);
    assert.equal(error.body.code, "unlimited_plan");
  });

  it("ignores card payments that aren't packs", async () => {
    const { store, deps } = setup(newUser());
    const outcome = await handleStripeEvent(
      event("payment_intent.succeeded", { id: "pi_invoice", status: "succeeded", metadata: {}, amount: 990, currency: "brl" }),
      deps,
    );
    assert.equal(outcome, "ignored: not a pack payment");
    assert.equal(store.doc("u1").plan?.recipeCount, 3);
  });

  it("pack recipes survive subscribing, renewing and going back to Básico", async () => {
    const { store, fake, deps } = setup(newUser({ ...FREE_PLAN, recipeCount: 0 }));
    await buyPack(fake, deps);
    await store.patchPlan("u1", { recipeCount: 7, packRecipes: 7 }); // 3 pack recipes used

    const { subscriptionId } = await subscribe(deps, { planId: 2 });
    assert.equal(store.doc("u1").plan?.recipeCount, 47);
    assert.equal(store.doc("u1").plan?.packRecipes, 7);

    // Premium spends its own 40 first, so with 5 left all 5 are pack recipes.
    await store.patchPlan("u1", { recipeCount: 5 });
    await handleStripeEvent(
      event("invoice.paid", {
        object: "invoice",
        subscription: subscriptionId,
        billing_reason: "subscription_cycle",
        lines: { data: [{ period: { end: fake.nowSeconds + 60 * DAY } }] },
      }),
      deps,
    );
    assert.equal(store.doc("u1").plan?.recipeCount, 45);
    assert.equal(store.doc("u1").plan?.packRecipes, 5);

    await downgradeToFree(store, "u1", new Date("2027-01-01T00:00:00Z"));
    assert.equal(store.doc("u1").plan?.planId, 1);
    assert.equal(store.doc("u1").plan?.recipeCount, 8);
    assert.equal(store.doc("u1").plan?.packRecipes, 5);
  });
});
