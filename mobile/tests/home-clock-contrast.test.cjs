const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const home=readFileSync(join(__dirname,'../src/screens/HomeScreen.tsx'),'utf8');

function luminance(hex){
 const rgb=hex.length===4 ? [...hex.slice(1)].map(x=>x+x) : hex.slice(1).match(/../g);
 return rgb.map(x=>parseInt(x,16)/255).map(x=>x<=0.04045?x/12.92:((x+0.055)/1.055)**2.4)
  .reduce((acc,x,i)=>acc+x*[0.2126,0.7152,0.0722][i],0);
}
function contrast(a,b){
 const [dark,light]=[luminance(a),luminance(b)].sort((x,y)=>x-y);
 return (light+0.05)/(dark+0.05);
}
function color(style,field){
 const match=home.match(new RegExp(`^  ${style}: \\{[^\\n]*?\\b${field}: '(#[0-9A-Fa-f]{3,6})'`,'m'));
 assert.ok(match,`${style}.${field}`);
 return match[1];
}
test('enabled Finish shift label meets normal text contrast',()=>{
 assert.ok(contrast(color('clockOutText','color'),color('clockOutButton','backgroundColor'))>=4.5);
 assert.match(home,/style=\{\[investorStyles\.clockOutButton,/);
});
test('both selected card metadata labels meet normal text contrast without changing the default',()=>{
 assert.equal(color('selectorMeta','color'),'#71889C');
 assert.ok(contrast(color('selectorMetaActive','color'),color('selectorCardActive','backgroundColor'))>=4.5);
 assert.equal([...home.matchAll(/style=\{\[investorStyles\.selectorMeta, selected && investorStyles\.selectorMetaActive\]\}/g)].length,2);
});
