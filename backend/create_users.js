// create_users.js
const sqlite3 = require('sqlite3').verbose();
const db = new sqlite3.Database('./db.sqlite');

// Keep append-only audit trigger protections active for this application-owned
// connection too. This is connection-local and does not protect arbitrary clients.
db.run('PRAGMA recursive_triggers = ON');

db.run(
  'CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, email TEXT UNIQUE, password TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)',
  (err) => {
    if (err) {
      console.error('Create users table error:', err);
    } else {
      console.log('Users table created successfully');
    }
    db.close();
  }
);
