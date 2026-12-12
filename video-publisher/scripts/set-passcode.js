// Set or change the app passcode. Prints an APP_PASSCODE_HASH line for .env
// (or pass --store to save it in data/db.json). Never stores the plain passcode.
import readline from 'node:readline';
import { hashPasscode } from '../server/auth.js';
import { db, save } from '../server/store.js';

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((r) => rl.question(q, r));
const pass = process.env.NEW_PASSCODE || (await ask('New passcode (min 10 chars, a phrase is best): '));
if (pass.length < 10) {
  console.error('Too short — use at least 10 characters.');
  process.exit(1);
}
const hash = hashPasscode(pass);
if (process.argv.includes('--store')) {
  db.auth.passcodeHash = hash;
  db.sessions = {}; // sign out everywhere
  save(true);
  console.log('Saved to data/db.json and signed out all sessions.');
} else {
  console.log('\nAdd this line to .env (it overrides the stored passcode):\n');
  console.log('APP_PASSCODE_HASH=' + hash + '\n');
}
rl.close();
