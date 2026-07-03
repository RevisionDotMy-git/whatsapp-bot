const fs = require('fs');
const path = require('path');

const decodeFile = path.join(__dirname, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Utils', 'decode-wa-message.js');
const sendFile = path.join(__dirname, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Socket', 'messages-send.js');

try {
  console.log('Patching decode-wa-message.js...');
  let decodeContent = fs.readFileSync(decodeFile, 'utf8');
  decodeContent = decodeContent.replace(
    /if \(!isMe\(from\)\) {\s*throw new boom_1\.Boom\('receipient present, but msg not from me', \{ data: stanza \}\);\s*}/g,
    `if (!isMe(from)) {\n                console.warn('receipient present, but msg not from me (ignored due to patch)', { from, recipient });\n            }`
  );
  decodeContent = decodeContent.replace(
    /if \(!isMeLid\(from\)\) {\s*throw new boom_1\.Boom\('receipient present, but msg not from me', \{ data: stanza \}\);\s*}/g,
    `if (!isMeLid(from)) {\n                console.warn('receipient present, but msg not from me (ignored due to patch)', { from, recipient });\n            }`
  );
  decodeContent = decodeContent.replace(
    /const fromMe = \(\(0, WABinary_1\.isLidUser\)\(from\) \? isMeLid : isMe\)\(stanza\.attrs\.participant \|\| stanza\.attrs\.from\);/g,
    `let fromMe = ((0, WABinary_1.isLidUser)(from) ? isMeLid : isMe)(stanza.attrs.participant || stanza.attrs.from);\n    if (from && recipient && from === recipient) fromMe = true;`
  );
  fs.writeFileSync(decodeFile, decodeContent, 'utf8');
  console.log('✅ decode-wa-message.js patched successfully!');

  console.log('Patching messages-send.js...');
  let sendContent = fs.readFileSync(sendFile, 'utf8');
  sendContent = sendContent.replace(
    /const jid = \(0, WABinary_1\.jidEncode\)\(isMe && isLid \? \(\(_c = \(\_b = authState\.creds\) === null \|\| \_b === void 0 \? void 0 : \_b\.me\) === null \|\| \_c === void 0 \? void 0 : \_c\.lid\.split\(':'\)\[0\]\) \|\| user : user, isLid \? 'lid' : 's\.whatsapp\.net', device\);/g,
    `const meLidStr = ((_c = (_b = authState.creds) === null || _b === void 0 ? void 0 : _b.me) === null || _c === void 0 ? void 0 : _c.lid) || '';\n                    const jid = (0, WABinary_1.jidEncode)(isMe && isLid ? (meLidStr ? meLidStr.split(':')[0] : user) : user, isLid ? 'lid' : 's.whatsapp.net', device);`
  );
  fs.writeFileSync(sendFile, sendContent, 'utf8');
  console.log('✅ messages-send.js patched successfully!');
  
  console.log('\n🎉 ALL PATCHES APPLIED SUCCESSFULLY!');
} catch (err) {
  console.error('❌ Failed to patch files:', err);
}
