import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cleanForeignScript, cleanRecipeText } from "../src/services/recipeText";
import { cleanModelJson } from "../src/services/geminiService";
import {
  buildMultipleRecipePrompt,
  buildRefinementPrompt,
  buildSingleRecipePrompt,
} from "../src/services/promptBuilder";

describe("cleanForeignScript", () => {
  // Quantities as gemini-3.5-flash-lite wrote them in saved recipes (Dec 2026).
  it('turns the Chinese "半" (half) into "½"', () => {
    assert.equal(cleanForeignScript("半 xícara"), "½ xícara");
    assert.equal(cleanForeignScript("半 unidade picada"), "½ unidade picada");
    assert.equal(cleanForeignScript("半 unidade (ralada)"), "½ unidade (ralada)");
  });

  it('turns the Arabic "نصف" (half) into "½" and drops the right-to-left mark', () => {
    assert.equal(cleanForeignScript(" نصف xícara"), "½ xícara");
    assert.equal(cleanForeignScript("‏نصف xícara"), "½ xícara");
  });

  it("keeps mixed numbers and spaces a half glued to a unit", () => {
    assert.equal(cleanForeignScript("1个半 xícara"), "1½ xícara");
    assert.equal(cleanForeignScript("一半xícara"), "½ xícara");
  });

  it("removes other foreign words and tidies what is left", () => {
    assert.equal(cleanForeignScript("Queijo ralado (Parmesão ou类似于)"), "Queijo ralado (Parmesão)");
    assert.equal(cleanForeignScript("Sal (少许)"), "Sal");
    assert.equal(cleanForeignScript("Misture bem、e sirva。"), "Misture bem, e sirva.");
    assert.equal(cleanForeignScript("Farinha （ peneirada ）"), "Farinha (peneirada)");
  });

  it("leaves pt-BR text exactly as it is", () => {
    const texts = [
      "½ xícara",
      "1/2 xícara (chá)",
      "meia cebola",
      "Asse a 180 °C por 25 min.  Sirva quente.",
      "Coração de frango, açúcar, pão, maçã, 1º passo",
      "  espaços  e\nquebras de linha  ",
      "Arroz 🍚",
    ];
    for (const text of texts) {
      assert.equal(cleanForeignScript(text), text);
    }
  });
});

describe("cleanRecipeText", () => {
  it("cleans every string in a recipe and lists the changes", () => {
    const recipe = {
      receitas: [
        {
          titulo: "Arroz de forno cremoso com peru",
          ingredientes: [
            { nome: "Milho", quantidade: "半 xícara" },
            { nome: "Cebola picada", quantidade: "半 unidade" },
            { nome: "Arroz cozido", quantidade: "2 xícaras" },
          ],
          modoDePreparo: ["Refogue a cebola.", "Junte o milho."],
          informacoesNutricionais: { calorias: "420 kcal" },
          porcoes: 4,
          vegano: false,
          extra: null,
        },
      ],
    };

    const { value, changes } = cleanRecipeText(recipe);

    assert.deepEqual(value.receitas[0].ingredientes, [
      { nome: "Milho", quantidade: "½ xícara" },
      { nome: "Cebola picada", quantidade: "½ unidade" },
      { nome: "Arroz cozido", quantidade: "2 xícaras" },
    ]);
    assert.deepEqual(changes, [
      { before: "半 xícara", after: "½ xícara" },
      { before: "半 unidade", after: "½ unidade" },
    ]);
    assert.equal(value.receitas[0].porcoes, 4);
    assert.equal(value.receitas[0].vegano, false);
    assert.equal(value.receitas[0].extra, null);
    assert.deepEqual(value.receitas[0].modoDePreparo, recipe.receitas[0].modoDePreparo);
    assert.equal(recipe.receitas[0].ingredientes[0].quantidade, "半 xícara", "input is not mutated");
  });

  it("returns a clean recipe unchanged", () => {
    const recipe = { titulo: "Omelete", ingredientes: [{ nome: "Ovo", quantidade: "2 unidades" }] };
    const { value, changes } = cleanRecipeText(recipe);
    assert.deepEqual(value, recipe);
    assert.equal(changes.length, 0);
  });
});

describe("cleanModelJson", () => {
  it("flags each cleaned field in the logs", () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => warnings.push(msg);
    try {
      const value = cleanModelJson("single", { ingredientes: [{ nome: "Ervilha", quantidade: "半 xícara" }] });
      assert.deepEqual(value, { ingredientes: [{ nome: "Ervilha", quantidade: "½ xícara" }] });
    } finally {
      console.warn = original;
    }
    assert.deepEqual(warnings, ['[gemini] single cleaned foreign script: "半 xícara" -> "½ xícara"']);
  });
});

describe("recipe prompts", () => {
  it("ask for pt-BR in the Latin alphabet and halves in words", () => {
    const preferences = {
      optionMeal: "almoco",
      ingredients: "arroz, peru",
      ingredientMode: "flexible" as const,
      cookingLevel: "iniciante" as const,
    };
    const prompts = [
      buildSingleRecipePrompt(preferences),
      buildMultipleRecipePrompt(preferences),
      buildRefinementPrompt({ receitas: [] }, "sem cebola"),
    ];
    for (const prompt of prompts) {
      assert.match(prompt, /só com o alfabeto latino/);
      assert.match(prompt, /"meia xícara"/);
    }
  });
});
