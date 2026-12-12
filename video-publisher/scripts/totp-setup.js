// Generates a TOTP secret for optional 2-factor login (Authenticator apps, iCloud Keychain passwords).
import crypto from 'node:crypto';
const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const bytes = crypto.randomBytes(20);
let bits = '';
for (const b of bytes) bits += b.toString(2).padStart(8, '0');
let secret = '';
for (let i = 0; i < bits.length; i += 5) secret += A[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
console.log('\nAdd to .env:\n\nTOTP_SECRET=' + secret);
console.log('\nAdd to your authenticator app (manual entry), or open this URI on your iPhone:');
console.log(`otpauth://totp/VideoPublisher:owner?secret=${secret}&issuer=VideoPublisher&digits=6&period=30\n`);
