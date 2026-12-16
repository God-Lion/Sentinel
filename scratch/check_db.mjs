import Database from 'better-sqlite3';
const db = new Database('db/board.db', { readonly: true });
console.log('Tables:', db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all());
try {
  const row = db.prepare("SELECT * FROM board_tasks WHERE id = ?").get('TASK-MUUG24PHD06E');
  console.log('Task in board_tasks:', row);
} catch (e) {
  console.log('Error querying board_tasks:', e.message);
}
db.close();
