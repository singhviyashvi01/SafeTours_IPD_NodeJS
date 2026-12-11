/**
 * Runs the Android relay rules on a laptop and checks that Node and Java accept each other's signatures.
 * Usage: node src/services/relay/kotlinCheck.js <java> <classpath of the compiled RelayCore + check + kotlin-stdlib>
 */
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const protocol = require('./relayProtocol');

const [java, classpath] = process.argv.slice(2);
const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const text = '{"id":"alert-0001","at":1}';
const args = [pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), Buffer.from(text).toString('base64'), protocol.sign(pair.privateKey, text)];

const out = execFileSync(java, ['-cp', classpath, 'RelayCoreCheckKt', ...args], { encoding: 'utf8' });
const [, key, body, signature] = out.split('\n').find((l) => l.startsWith('JAVA ')).trim().split(' ');
const accepted = protocol.verify(protocol.devicePublicKey(key), Buffer.from(body, 'base64').toString('utf8'), signature);
console.log(out.split('\n').filter((l) => !l.startsWith('JAVA ')).join('\n').trim());
console.log(`Node accepts Java's signature: ${accepted}`);
if (!accepted) process.exit(1);
