import type Stripe from "stripe";
import { BillingDeps, CatalogPlan } from "./types";
import { HttpError, declineMessage } from "./errors";
import { isPaidPlan } from "./access";
import { ensureCustomer } from "./checkout";

// "Pacote 10 receitas": paid once by card, never expires. The browser confirms the card payment with
// stripe.confirmCardPayment (3-D Secure included) and then calls completePackPayment. The
// payment_intent.succeeded webhook grants the same pack too, in case the browser closes first.
// Each payment adds its recipes once: users/{uid}/purchases/{paymentIntentId} records it.

const PACK_KIND = "pack";

const clock = (deps: BillingDeps) => (deps.now ? deps.now() : new Date());

const invalidPack = () => new HttpError(400, { code: "invalid_plan", message: "Pacote inválido." });

async function packPlanFrom(body: any, deps: BillingDeps): Promise<CatalogPlan> {
  const planId = Number(body?.planId);
  const plan = Number.isFinite(planId) && planId > 0 ? await deps.store.getPlanById(planId) : null;
  if (!plan || plan.kind !== PACK_KIND || plan.hidden || !plan.priceId || !(Number(plan.recipeCount) > 0)) {
    throw invalidPack();
  }
  return plan;
}

// POST /subscription/pack-payment { planId }: a PaymentIntent for the pack's one-off Stripe price.
export async function createPackPayment(uid: string, body: any, deps: BillingDeps) {
  const plan = await packPlanFrom(body, deps);
  const user = await deps.store.getUser(uid);
  if (!user) throw new HttpError(404, { code: "no_user", message: "Entre de novo e tente outra vez." });
  if (isPaidPlan(user.plan?.planId) && user.plan?.recipeCount === null) {
    throw new HttpError(409, { code: "unlimited_plan", message: "Seu plano já tem receitas ilimitadas." });
  }

  // The amount comes from Stripe's price, so the catalog and the charge can't disagree.
  const price = await deps.stripe.prices.retrieve(plan.priceId);
  if (!price.active || price.type !== "one_time" || !price.unit_amount) {
    console.error(`Pack ${plan.id}: price ${plan.priceId} isn't an active one-off price`);
    throw invalidPack();
  }

  const customerId = await ensureCustomer(uid, user, deps);
  const paymentIntent = await deps.stripe.paymentIntents.create({
    amount: price.unit_amount,
    currency: price.currency,
    customer: customerId,
    payment_method_types: ["card"],
    description: plan.name,
    ...(user.email ? { receipt_email: user.email } : {}),
    metadata: {
      uid,
      kind: PACK_KIND,
      planId: String(plan.id),
      priceId: plan.priceId,
      recipes: String(plan.recipeCount),
    },
  });
  return { clientSecret: paymentIntent.client_secret, paymentIntentId: paymentIntent.id };
}

// Adds the pack's recipes if this payment went through and hasn't been counted yet.
export async function grantPackFromPaymentIntent(
  paymentIntent: Stripe.PaymentIntent,
  deps: BillingDeps,
): Promise<"granted" | "already_granted" | "no_user" | "not_paid" | "not_a_pack"> {
  if (paymentIntent.metadata?.kind !== PACK_KIND) return "not_a_pack";
  if (paymentIntent.status !== "succeeded") return "not_paid";
  const uid = paymentIntent.metadata.uid;
  if (!uid) return "not_a_pack";

  // The catalog's count when the payment was created is in the metadata; the catalog is the fallback.
  const planId = Number(paymentIntent.metadata.planId);
  const fromMetadata = Number(paymentIntent.metadata.recipes);
  const recipes =
    Number.isInteger(fromMetadata) && fromMetadata > 0
      ? fromMetadata
      : Number((await deps.store.getPlanById(planId))?.recipeCount) || 0;
  if (!(recipes > 0)) {
    console.error(`Pack payment ${paymentIntent.id}: no recipe count`);
    return "not_a_pack";
  }

  return deps.store.grantPackOnce(uid, {
    paymentIntentId: paymentIntent.id,
    planId: Number.isFinite(planId) ? planId : 0,
    recipes,
    amount: paymentIntent.amount_received || paymentIntent.amount,
    currency: paymentIntent.currency,
    at: clock(deps),
  });
}

// POST /subscription/complete-pack { paymentIntentId }: called after stripe.confirmCardPayment.
export async function completePackPayment(uid: string, body: any, deps: BillingDeps) {
  const paymentIntentId = typeof body?.paymentIntentId === "string" ? body.paymentIntentId : null;
  if (!paymentIntentId) throw new HttpError(400, { code: "invalid_request", message: "Pagamento não informado." });

  let paymentIntent: Stripe.PaymentIntent;
  try {
    paymentIntent = await deps.stripe.paymentIntents.retrieve(paymentIntentId);
  } catch (error: any) {
    if (error?.code === "resource_missing") {
      throw new HttpError(404, { code: "not_found", message: "Pagamento não encontrado." });
    }
    throw error;
  }
  if (paymentIntent.metadata?.uid !== uid || paymentIntent.metadata?.kind !== PACK_KIND) {
    throw new HttpError(404, { code: "not_found", message: "Pagamento não encontrado." });
  }

  if (paymentIntent.status === "succeeded") {
    const outcome = await grantPackFromPaymentIntent(paymentIntent, deps);
    if (outcome === "no_user") throw new HttpError(404, { code: "no_user", message: "Entre de novo e tente outra vez." });
    return { status: "succeeded", paymentIntentId };
  }
  if (paymentIntent.status === "processing") return { status: "processing", paymentIntentId };
  if (paymentIntent.status === "requires_action" && paymentIntent.client_secret) {
    return { status: "requires_action", paymentIntentId, clientSecret: paymentIntent.client_secret };
  }

  const error = paymentIntent.last_payment_error;
  const code = error?.decline_code ?? error?.code ?? null;
  throw new HttpError(402, { code: code ?? "card_declined", status: "declined", message: declineMessage(code) });
}
