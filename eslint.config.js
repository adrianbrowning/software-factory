import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const underscore = '^_';

export default tseslint.config(
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', {
        // Reject an unused parameter even when a later one is used; an underscore prefix opts out.
        args: 'all',
        argsIgnorePattern: underscore,
        varsIgnorePattern: underscore,
        caughtErrorsIgnorePattern: underscore,
        destructuredArrayIgnorePattern: underscore,
      }],
    },
  },
);
