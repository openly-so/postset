import tseslint from 'typescript-eslint';

export default [
  { ignores: ['dist/**', '.wrangler/**', 'packages/database/migrations/**'] },
  ...tseslint.configs.recommended,
];
