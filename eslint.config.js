import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  // Build output, local tools, and editor tooling that writes into the
  // working copy (.github/modernize: an extension's agent hooks, git-ignored).
  globalIgnores(['dist', '.test-tools', '.claude', '.github/modernize']),
  {
    files: ['**/*.{js,jsx,mjs}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
  },
  {
    files: ['server.js', 'db.js', 'routes/**/*.js', 'services/**/*.js', 'tests/**/*.js', 'scripts/**/*.{js,mjs}', 'e2e/**/*.js', 'playwright.config.js'],
    languageOptions: {
      globals: globals.node,
    },
  },
])
