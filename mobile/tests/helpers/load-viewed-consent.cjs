const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
function load(file) {
  const source = fs.readFileSync(path.join(__dirname,'../../src/utils',file),'utf8');
  const output = ts.transpileModule(source,{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  }).outputText;
  const exports = {};
  vm.runInNewContext(output,{exports,AbortController,setTimeout,clearTimeout});
  return exports;
}
module.exports = {
  sender: load('chatViewedSender.ts'),
  recipient: load('chatViewedRecipient.ts'),
  controller: load('chatViewedConsent.ts'),
  request: load('chatViewedConsentRequest.ts'),
  views: load('chatViews.ts'),
};
