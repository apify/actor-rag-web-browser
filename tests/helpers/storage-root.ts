import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { TestProject } from 'vitest/node.js';

declare module 'vitest' {
    export interface ProvidedContext {
        storageRoot: string;
    }
}

/** The storage root is removed only after every test file is done, so no crawler still writing to its folder sees it vanish. */
export function setup(project: TestProject) {
    const storageRoot = mkdtempSync(path.join(tmpdir(), 'rag-web-browser-tests-'));
    project.provide('storageRoot', storageRoot);
    return () => rmSync(storageRoot, { recursive: true, force: true });
}
