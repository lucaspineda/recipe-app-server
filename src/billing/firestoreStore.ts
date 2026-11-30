import { Timestamp, getFirestore } from "firebase-admin/firestore";
import { BillingDoc, BillingStore, CatalogPlan, UserDoc, UserPlanDoc } from "./types";
import { creditsAfterPack } from "./credits";

function toCatalogPlan(data: FirebaseFirestore.DocumentData): CatalogPlan | null {
  const id = Number(data.id);
  if (!Number.isFinite(id)) return null;
  const recipeCount = data.recipeCount;
  return {
    id,
    name: String(data.name ?? ""),
    cost: Number(data.cost ?? 0),
    priceId: String(data.priceId ?? ""),
    recipeCount: recipeCount === undefined || recipeCount === null || recipeCount === "" ? null : Number(recipeCount),
    kind: data.kind === "pack" ? "pack" : "subscription",
    ...(data.annualPriceId ? { annualPriceId: String(data.annualPriceId) } : {}),
    ...(data.annualCost ? { annualCost: Number(data.annualCost) } : {}),
    ...(Array.isArray(data.legacyPriceIds) ? { legacyPriceIds: data.legacyPriceIds.map(String) } : {}),
    ...(data.hidden === true ? { hidden: true } : {}),
  };
}

// Firestore rejects undefined values; billing fields are written as null instead.
function prefixed(prefix: string, fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) out[`${prefix}.${key}`] = value === undefined ? null : value;
  return out;
}

async function findPlan(
  field: "id" | "priceId" | "annualPriceId" | "legacyPriceIds",
  value: unknown,
): Promise<CatalogPlan | null> {
  const op = field === "legacyPriceIds" ? "array-contains" : "==";
  const snap = await getFirestore().collection("plans").where(field, op, value).limit(1).get();
  return snap.empty ? null : toCatalogPlan(snap.docs[0].data());
}

export const firestoreStore: BillingStore = {
  async getPlanById(id) {
    // Plan ids are stored as numbers; also accept a string id in case a document was edited by hand.
    return (await findPlan("id", id)) ?? (await findPlan("id", String(id)));
  },

  // The current monthly price, the yearly price, or an older price existing subscribers still pay.
  async getPlanByPriceId(priceId) {
    if (!priceId) return null;
    return (
      (await findPlan("priceId", priceId)) ??
      (await findPlan("annualPriceId", priceId)) ??
      (await findPlan("legacyPriceIds", priceId))
    );
  },

  async getUser(uid) {
    const snap = await getFirestore().doc(`users/${uid}`).get();
    return snap.exists ? (snap.data() as UserDoc) : null;
  },

  async setPlan(uid, plan) {
    await getFirestore().doc(`users/${uid}`).update({ plan });
  },

  async patchPlan(uid, fields) {
    await getFirestore().doc(`users/${uid}`).update(prefixed("plan", fields));
  },

  async patchBilling(uid, fields: BillingDoc) {
    await getFirestore().doc(`users/${uid}`).update(prefixed("billing", fields as Record<string, unknown>));
  },

  // One transaction: the purchase record and the new credits are written together, or not at all.
  // plan.updatedAt isn't touched, so the free monthly reset keeps its date.
  async grantPackOnce(uid, purchase) {
    const db = getFirestore();
    const userRef = db.doc(`users/${uid}`);
    const purchaseRef = userRef.collection("purchases").doc(purchase.paymentIntentId);
    return db.runTransaction(async (tx) => {
      const [userSnap, purchaseSnap] = await Promise.all([tx.get(userRef), tx.get(purchaseRef)]);
      if (purchaseSnap.exists) return "already_granted" as const;
      if (!userSnap.exists) return "no_user" as const;
      const credits = creditsAfterPack(userSnap.get("plan") as UserPlanDoc | undefined, purchase.recipes);
      tx.update(userRef, { "plan.recipeCount": credits.recipeCount, "plan.packRecipes": credits.packRecipes });
      tx.set(purchaseRef, {
        kind: "pack",
        paymentIntentId: purchase.paymentIntentId,
        planId: purchase.planId,
        recipes: purchase.recipes,
        amount: purchase.amount,
        currency: purchase.currency,
        createdAt: Timestamp.fromDate(purchase.at),
      });
      return "granted" as const;
    });
  },
};
