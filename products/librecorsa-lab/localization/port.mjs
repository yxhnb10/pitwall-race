import path from "node:path";

export const simplifiedChinesePath = path.join(import.meta.dirname, "zh-Hans.json");

// The pinned project stays untouched. Patch only the language entry points
// while compiling the standalone edition.
export function localizationHooks(once) {
  return {
    "i18n/catalogs.ts": source => {
      source = once(source, 'export const SOURCE_LOCALE = "en";',
        'export const SOURCE_LOCALE = "en";\nexport const DEFAULT_LOCALE = "zh-Hans";');
      source = once(source, 'export const CATALOGS: Record<string, Catalog> = {',
        'export const CATALOGS: Record<string, Catalog> = {\n  [DEFAULT_LOCALE]: { name: "简体中文", load: () => import("@pitwall/zh-hans") },');
      source = once(source, '  return [{ code: SOURCE_LOCALE, name: SOURCE_NAME }, ...others];',
        '  return [...others.filter(item => item.code === DEFAULT_LOCALE), { code: SOURCE_LOCALE, name: SOURCE_NAME }, ...others.filter(item => item.code !== DEFAULT_LOCALE)];');
      return once(source, '  if (choice !== "auto" && hasCatalog(choice)) return choice;',
        '  if (choice === "auto") return DEFAULT_LOCALE;\n  if (hasCatalog(choice)) return choice;');
    },
    "i18n/runtime.ts": source => {
      source = once(source, 'import en from "./messages/en";',
        'import en from "./messages/en";\nimport zhHans from "@pitwall/zh-hans";');
      source = once(source, 'import { CATALOGS, formatLocale, PSEUDO_LOCALE, resolveLocale, SOURCE_LOCALE }',
        'import { CATALOGS, DEFAULT_LOCALE, formatLocale, PSEUDO_LOCALE, resolveLocale, SOURCE_LOCALE }');
      source = once(source, 'let state: I18nState = ENGLISH;\nlet translate = makeTranslator(ENGLISH);',
        'const DEFAULT: I18nState = { locale: DEFAULT_LOCALE, dir: "ltr", messages: merge(en, zhHans) as Messages };\nlet state: I18nState = DEFAULT;\nlet translate = makeTranslator(DEFAULT);');
      source = once(source, '  const lang = new URLSearchParams(location.search).get("lang");',
        '  const lang = new URLSearchParams(location.search).get("lang");\n  if (lang && /^zh(?:-cn|-sg|-hans)?$/i.test(lang)) return DEFAULT_LOCALE;');
      source = once(source, '  if (target === SOURCE_LOCALE) {\n    set(ENGLISH);',
        '  if (target === SOURCE_LOCALE || target === DEFAULT_LOCALE) {\n    set(target === DEFAULT_LOCALE ? DEFAULT : ENGLISH);');
      return once(source, 'return useSyncExternalStore(subscribe, () => state, () => ENGLISH);',
        'return useSyncExternalStore(subscribe, () => state, () => DEFAULT);');
    },
    "components/settings/defs.ts": source => once(source,
      '{ id: "auto", label: rt("language.options.auto"), detail: rt("language.details.auto") },',
      '{ id: "auto", label: rt("language.options.auto"), detail: "简体中文" },'),
    "components/menu/steps/KeyboardStep.tsx": source => {
      source = once(source, 'import { useTranslations } from "use-intl/react";',
        'import { useTranslations } from "use-intl/react";\nimport { currentLocale } from "@/i18n/runtime";');
      return once(source, 'export const keyWord = (code: string | undefined) => (code && ARROW_WORDS[code]) || keyLabel(code);',
        'const ZH_ARROWS: Record<string, string> = { ArrowUp: "上键", ArrowDown: "下键", ArrowLeft: "左键", ArrowRight: "右键" };\n' +
        'export const keyWord = (code: string | undefined) => (code && (currentLocale() === "zh-Hans" ? ZH_ARROWS : ARROW_WORDS)[code]) || keyLabel(code);');
    },
    "components/hud/PauseMenu.tsx": source => {
      source = once(source, 'import { useTranslations } from "use-intl/react";',
        'import { useTranslations } from "use-intl/react";\nimport { currentLocale } from "@/i18n/runtime";');
      source = once(source, '  const carSource = carModelSource(car);',
        '  const carSource = carModelSource(car);\n  const credit = car.credit.label ?? "Model by";\n  const chinese = currentLocale() === "zh-Hans";\n  const roles: Record<string, string> = { "Model by": "模型制作", "Physics by": "物理模型", "Sound by": "音效制作" };');
      source = once(source, 'lead: "Circuit by", source: trackSource',
        'lead: chinese ? "赛道制作" : "Circuit by", source: trackSource');
      return once(source, 'lead: `${(car.credit.label ?? "Model by").replace(/ by$/, "")} by`, source: carSource',
        'lead: chinese ? (roles[credit] ?? credit) : credit, source: carSource');
    },
  };
}
