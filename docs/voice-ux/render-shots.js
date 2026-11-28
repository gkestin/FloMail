const { chromium } = require('playwright');
const path = require('path');
(async () => {
  const file = 'file://' + path.resolve(process.argv[2]);
  const out = process.argv[3];
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 2600, height: 1000 }, deviceScaleFactor: 1 });
  const groups = [['idle','hearing','thinking','archived','intro','shortintro'],['answer','reading','interrupt','resumed','draft','sending'],['detached','failed','pref','inbox','full','muted']];
  for (let i = 0; i < groups.length; i++) {
    await p.goto(`${file}?sheet=phone&only=${groups[i].join(',')}`); await p.waitForTimeout(800);
    await p.locator('.sheetview').screenshot({ path: `${out}/sheet${i+1}.png` });
  }
  const d = await b.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  for (const s of ['focus','reading']) { await d.goto(`${file}?d=desktop&s=${s}`); await d.waitForTimeout(800); await d.screenshot({ path: `${out}/desk-${s}.png` }); }
  const ph = await b.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  for (const s of ['archived','interrupt','draft']) { await ph.goto(`${file}?s=${s}`); await ph.waitForTimeout(600); await ph.screenshot({ path: `${out}/ph-${s}.png` }); }
  await b.close();
})();
