import { mkdtempSync } from 'node:fs';
import path from 'node:path';

import { inject } from 'vitest';

// Test files run in parallel, and Crawlee purges its storage folder whenever a storage opens, by moving
// folders around. In a shared folder, one file's purge moves the folders another file's purge is moving.
process.env.CRAWLEE_STORAGE_DIR = mkdtempSync(path.join(inject('storageRoot'), 'file-'));
