import { t } from "./i18n.js";
export async function readProfile(files) {
  if (files.length !== 1) throw Error(t("请一次选择一个订阅文件"));
  const [file] = files;
  if (!/\.(ya?ml|json)$/i.test(file.name))
    throw Error(t("支持 .yaml、.yml 或 .json 文件"));
  if (file.size > 8388608) throw Error(t("文件超过 8 MiB"));
  const input = new TextDecoder("utf-8", { fatal: true })
    .decode(await file.arrayBuffer())
    .trim();
  if (!input || input.startsWith("https://"))
    throw Error(t("请选择包含 proxies 的配置文件"));
  return { name: file.name.replace(/\.[^.]+$/, "").slice(0, 48), input };
}
