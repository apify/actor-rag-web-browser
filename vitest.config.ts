import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        testTimeout: 15000,
        globals: true,
        environment: 'node',
        globalSetup: ['tests/helpers/storage-root.ts'],
        setupFiles: ['tests/helpers/isolated-storage.ts'],
        include: ['tests/**/*.test.ts'],
        exclude: [
            '**/helpers/**',
            '**/node_modules/**',
            'tests/helpers/server.ts', // Explicitly ignore the server helper
        ],
    },
});
