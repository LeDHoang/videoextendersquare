const { defineConfig } = require('eslint/config');
const expo = require('eslint-config-expo/flat');

module.exports = defineConfig([
  expo,
  { ignores: ['dist/*', 'ios/*', 'android/*', 'sim-output/*'] },
  {
    // Node scripts. Playwright's fixtures take a function called `use`, which is not React's.
    files: ['e2e/**/*.cjs', 'scripts/**/*.cjs'],
    languageOptions: { globals: { __dirname: 'readonly' } },
    rules: { 'react-hooks/rules-of-hooks': 'off', 'no-empty-pattern': 'off' },
  },
]);
