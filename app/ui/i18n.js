import { messages } from "./messages.js";

export const languages = {
  zh: "简体中文",
  en: "English",
  ja: "日本語",
  ko: "한국어",
};
const translationIndex = { en: 0, ja: 1, ko: 2 };
const detectLanguage = () =>
  (navigator.languages || [navigator.language])
    .map((tag) => tag?.toLowerCase().split("-")[0])
    .find((language) => Object.hasOwn(languages, language)) || "en";

let language = "zh";
export const locale = () => (language === "zh" ? "zh-CN" : language);

export function setLanguage(preference) {
  language = Object.hasOwn(languages, preference)
    ? preference
    : detectLanguage();
  document.documentElement.lang = locale();
  for (const element of document.querySelectorAll("[data-i18n]"))
    element.textContent = t(element.dataset.i18n);
  const quote = document.getElementById("joke-quote");
  if (quote) {
    const [before, ...rest] = t(quote.dataset.quote).split("suspended");
    const after = rest.join("suspended");
    const word = document.createElement("em");
    word.textContent = "suspended";
    quote.replaceChildren(before, word, after);
  }
  for (const element of document.querySelectorAll("[data-i18n-label]"))
    element.setAttribute("aria-label", t(element.dataset.i18nLabel));
}

export function t(text, values) {
  const translated = messages[text]?.[translationIndex[language]] ?? text;
  return values
    ? translated.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match)
    : translated;
}
