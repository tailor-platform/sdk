import { defineConfig as defineEslintConfig } from "eslint/config";
import { defineConfig as defineOxlintConfig } from "oxlint";
import plugin, { recommended, type TailorSdkPlugin, type TailorSdkRuleName } from "./index.js";

export const recommendedConfig = defineEslintConfig(plugin.configs.recommended);
export const recommendedOxlintConfig = defineOxlintConfig({ extends: [recommended] });
export const typedPlugin: TailorSdkPlugin = plugin;
export const ruleName: TailorSdkRuleName = "no-unconditional-permit";

// @ts-expect-error Rule names must be derived from the exported rules.
export const unknownRuleName: TailorSdkRuleName = "unknown-rule";
