import eslint from '@eslint/js';
import nx from '@nx/eslint-plugin';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores(['**/dist/', '**/dist-dev/', '**/.nx/']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [eslint.configs.recommended, tseslint.configs.recommended],
    plugins: { '@nx': nx },
    rules: {
      '@nx/enforce-module-boundaries': ['error', {
        depConstraints: [
          {
            sourceTag: 'platform:backend',
            onlyDependOnLibsWithTags: ['platform:backend', 'platform:shared'],
          },
          {
            sourceTag: 'platform:frontend',
            onlyDependOnLibsWithTags: ['platform:frontend', 'platform:shared'],
          },
          {
            sourceTag: 'platform:shared',
            onlyDependOnLibsWithTags: ['platform:shared'],
          },
          {
            allSourceTags: ['platform:backend', 'type:domain'],
            onlyDependOnLibsWithTags: ['type:domain'],
            bannedExternalImports: ['@nestjs/*', '@mikro-orm/*', '@openai/*', 'openai'],
          },
          {
            allSourceTags: ['platform:backend', 'type:application'],
            onlyDependOnLibsWithTags: ['type:domain', 'type:application'],
          },
          {
            allSourceTags: ['platform:backend', 'type:infrastructure'],
            onlyDependOnLibsWithTags: ['type:domain', 'type:application', 'type:infrastructure'],
          },
          {
            allSourceTags: ['platform:backend', 'type:feature'],
            onlyDependOnLibsWithTags: ['type:domain', 'type:application', 'type:infrastructure', 'type:feature'],
          },
        ],
      }],
    },
  },
  {
    files: ['apps/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': ['error', {
        selector: 'TSImportType',
        message: 'Use an explicit import type declaration so Nx can enforce module boundaries.',
      }],
    },
  },
  {
    files: ['apps/api/test/**/*.ts'],
    rules: {
      'no-restricted-syntax': ['error', {
        selector: String.raw`TSImportType:not([source.value=/^\.\.\x2fsrc\x2f(?:[\w-]+\x2f)*[\w.-]+\.js$/])`,
        message: 'Inline type queries in API tests may reference only local modules under ../src/.',
      }],
    },
  },
);
