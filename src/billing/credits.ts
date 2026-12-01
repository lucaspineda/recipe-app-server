import type { UserPlanDoc } from "./types";

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

// Recipes left from bought packs. plan.packRecipes is part of plan.recipeCount, so it can never be
// more than recipeCount: a free account spends its pack first (the web app lowers both), a paid plan
// spends its monthly recipes first, so a count that dropped below packRecipes means pack recipes went too.
export function packBalance(plan: UserPlanDoc | undefined): number {
  const pack = Math.max(0, Math.floor(count(plan?.packRecipes) ?? 0));
  const recipes = count(plan?.recipeCount);
  if (recipes === null) return pack; // unlimited plans keep recipeCount null
  return Math.min(pack, Math.max(0, recipes));
}

// The credits for a new period of a plan that gives `allowance` recipes, keeping the pack on top.
// null keeps an unlimited plan unlimited.
export function creditsForNewPeriod(
  allowance: number | null,
  plan: UserPlanDoc | undefined,
): { recipeCount: number | null; packRecipes: number } {
  const pack = packBalance(plan);
  return { recipeCount: allowance === null ? null : allowance + pack, packRecipes: pack };
}

// After a pack is paid: its recipes go on top of what the account has.
export function creditsAfterPack(plan: UserPlanDoc | undefined, recipes: number): { recipeCount: number | null; packRecipes: number } {
  const pack = packBalance(plan) + recipes;
  const current = count(plan?.recipeCount);
  if (plan && plan.recipeCount === null) return { recipeCount: null, packRecipes: pack };
  return { recipeCount: Math.max(0, current ?? 0) + recipes, packRecipes: pack };
}
