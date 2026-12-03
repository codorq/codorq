import Database from 'better-sqlite3';
import { join } from 'path';
import { homedir } from 'os';

/**
 * Migration script for Priority Scale Refactor (P5->P0 inversion)
 * 
 * Old: 1 (lowest) .. 5 (highest)
 * New: 4 (lowest) .. 0 (highest)
 */

const dbPath = join(homedir(), '.codorq', 'memory.db');
console.log(`Connecting to database at: ${dbPath}`);

const db = new Database(dbPath);

try {
  db.transaction(() => {
    // Flip priorities: 5->0, 4->1, 3->2, 2->3, 1->4
    const result = db.prepare(`
      UPDATE tasks 
      SET priority = 5 - priority 
      WHERE priority BETWEEN 1 AND 5
    `).run();
    
    console.log(`Successfully migrated ${result.changes} tasks.`);
  })();
} catch (err) {
  console.error('Migration failed:', err);
  process.exit(1);
} finally {
  db.close();
}
