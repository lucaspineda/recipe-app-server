import type Stripe from "stripe";

export type BillingInterval = "month" | "year";

// A plan from the Firestore `plans` collection. The browser's copy is never trusted.
export interface CatalogPlan {
  id: number;
  name: string;
  /** The monthly price (for a pack, the one-off price) */
  cost: number;
  /** The Stripe price charged for it: monthly for a subscription, one-off for a pack */
  priceId: string;
  /** Subscriptions: recipes per month. Packs: recipes in the pack. null means unlimited. */
  recipeCount: number | null;
  /** "pack" is paid once and adds recipes; anything else is a subscription (or the free plan). */
  kind?: "subscription" | "pack";
  /** The yearly Stripe price, if the plan can also be paid once a year */
  annualPriceId?: string;
  annualCost?: number;
  /** Older prices of this plan that existing subscribers still pay, so their renewals find the plan */
  legacyPriceIds?: string[];
  /** Retired: kept for existing subscribers, not sold any more */
  hidden?: boolean;
}

// users/{uid}.plan, as the web app reads it.
export interface UserPlanDoc {
  planId?: number | string;
  name?: string;
  cost?: number;
  recipeCount?: number | null;
  startedAt?: unknown;
  updatedAt?: unknown;
  expiresAt?: unknown;
  toBeCanceled?: boolean;
  /** Recipes left from bought packs. They are part of recipeCount, never expire and come with a photo. */
  packRecipes?: number;
  /** How the paid plan is billed. Missing on subscriptions from before the yearly price: monthly. */
  interval?: BillingInterval;
  /** The recipes a paid plan gives each month; a yearly plan is refilled to this every 30 days. */
  monthlyRecipes?: number | null;
}

// users/{uid}.billing. Only the server writes it (firestore.rules doesn't let the browser change it).
export interface BillingDoc {
  customerId?: string | null;
  subscriptionId?: string | null;
  /** The Stripe subscription status, e.g. active, past_due, canceled */
  status?: string | null;
  paymentFailedAt?: Date | null;
  nextPaymentAttemptAt?: Date | null;
  cancelAt?: Date | null;
  endedAt?: Date | null;
}

export interface UserDoc {
  email?: string | null;
  plan?: UserPlanDoc;
  billing?: BillingDoc;
}

// One paid pack, as users/{uid}/purchases/{paymentIntentId} records it.
export interface PackPurchase {
  paymentIntentId: string;
  planId: number;
  recipes: number;
  /** In centavos */
  amount: number;
  currency: string;
  at: Date;
}

export interface BillingStore {
  getPlanById(id: number): Promise<CatalogPlan | null>;
  getPlanByPriceId(priceId: string): Promise<CatalogPlan | null>;
  getUser(uid: string): Promise<UserDoc | null>;
  /** Replaces users/{uid}.plan */
  setPlan(uid: string, plan: Record<string, unknown>): Promise<void>;
  /** Merges fields into users/{uid}.plan */
  patchPlan(uid: string, fields: Record<string, unknown>): Promise<void>;
  /** Merges fields into users/{uid}.billing */
  patchBilling(uid: string, fields: BillingDoc): Promise<void>;
  /**
   * Adds a paid pack's recipes to users/{uid}.plan, once per payment: a second call for the same
   * payment (the webhook and the browser both report it) changes nothing.
   */
  grantPackOnce(uid: string, purchase: PackPurchase): Promise<"granted" | "already_granted" | "no_user">;
}

export interface BillingDeps {
  stripe: Stripe;
  store: BillingStore;
  now?: () => Date;
}
