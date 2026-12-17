// gemini-3.5-flash-lite sometimes slips a word from another language into pt-BR recipes, most often the Chinese
// "半" ("half") in a quantity ("半 xícara"). Saved recipes showed it in 6 of the first 308 Flash-Lite recipes
// (Dec 2026), plus the Arabic "نصف" ("half") and the Chinese "类似于" ("similar to"). The app shows these strings
// as they are, so they are cleaned here, before they reach the user.

// Letters of scripts a pt-BR recipe never uses, plus CJK punctuation and full-width forms.
const FOREIGN_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Cyrillic}\p{Script=Thai}\p{Script=Devanagari}　-〿＀-￯]/u;
const FOREIGN_SCRIPT_ALL = new RegExp(FOREIGN_SCRIPT.source, 'gu');

// "Half" in the languages seen (or likely) in the model's output: Chinese/Japanese, Arabic, Korean.
const HALF_WORDS = /一半|半|نصف|반/g;

// Right-to-left marks that come along with Arabic text.
const BIDI_MARKS = /[‎‏؜‪-‮⁦-⁩]/g;

export function hasForeignScript(text: string): boolean {
  return FOREIGN_SCRIPT.test(text);
}

/** Returns the text unchanged unless it holds foreign-script characters. */
export function cleanForeignScript(text: string): string {
  if (!hasForeignScript(text)) {
    return text;
  }

  return (
    text
      .replace(BIDI_MARKS, '')
      // Full-width ASCII ("（", "，", "１") to plain ASCII, and the ideographic space to a space.
      .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/　/g, ' ')
      .replace(/、/g, ', ')
      .replace(/。/g, '. ')
      .replace(HALF_WORDS, '½')
      .replace(FOREIGN_SCRIPT_ALL, '')
      .replace(/½(?=\p{L})/gu, '½ ')
      // Tidy what the removal left behind: "(Parmesão ou)" -> "(Parmesão)", "()" -> "", double spaces.
      .replace(/\s+(?:ou|e)\s*(?=\)|$)/gi, '')
      .replace(/\(\s*\)/g, '')
      .replace(/\(\s+/g, '(')
      .replace(/\s+([),.;:])/g, '$1')
      .replace(/[ \t]{2,}/g, ' ')
      .trim()
  );
}

export interface TextChange {
  before: string;
  after: string;
}

/** Cleans every string value in the model's JSON (keys are left alone) and lists what changed. */
export function cleanRecipeText<T>(value: T, changes: TextChange[] = []): { value: T; changes: TextChange[] } {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const after = cleanForeignScript(v);
      if (after !== v) {
        changes.push({ before: v, after });
      }
      return after;
    }
    if (Array.isArray(v)) {
      return v.map(walk);
    }
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, child]) => [k, walk(child)]));
    }
    return v;
  };

  return { value: walk(value) as T, changes };
}
