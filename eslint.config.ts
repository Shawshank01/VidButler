import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

const sharedRules = {
    "no-unused-vars": "warn",
    "no-console": "off",
    "no-undef": "warn"
} as const;

export default defineConfig([
    { ignores: ["dist/**", "build-tools/**", "out/**", "coverage/**"] },
    js.configs.recommended,
    {
        files: ["test/**/*.js"],
        languageOptions: {
            ecmaVersion: "latest",
            sourceType: "module",
            globals: {
                ...globals.browser,
                ...globals.node,
            }
        },
        rules: sharedRules
    },
    {
        files: ["**/*.{ts,mts,cts}"],
        extends: [tseslint.configs.recommended],
        rules: {
            "no-undef": "off",
            "no-console": "off",
            "@typescript-eslint/no-unused-vars": "warn"
        }
    },
    {
        files: ["**/*.cts"],
        rules: { "@typescript-eslint/no-require-imports": "off" }
    }
]);
