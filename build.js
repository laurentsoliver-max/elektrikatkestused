// Ehitab GitHub Pages'i jaoks staatilise lehe kausta _site (leht + andmed failidena).
process.env.NO_LISTEN = '1';
const fs = require('fs');
const path = require('path');
const { collect, countyShapes } = require('./server.js');

(async () => {
  // Elektrilevi vastab vahel ajutiselt HTTP 403-ga: proovime kuni 3 korda
  let data = await collect();
  for (let i = 1; i < 3 && (data.errors.elektrilevi || !data.snapshot); i++) {
    console.log(`Proovin uuesti (${i + 1}/3) 30 s pärast...`);
    await new Promise((r) => setTimeout(r, 30000));
    data = await collect();
  }
  // Vea korral katkestame: veebi jääb eelmine korras versioon
  if (data.errors.elektrilevi || !data.snapshot) throw new Error('Elektrilevi andmeid ei saadud: ' + data.errors.elektrilevi);
  const out = path.join(__dirname, '_site');
  fs.mkdirSync(path.join(out, 'api'), { recursive: true });
  fs.writeFileSync(path.join(out, 'api', 'data'), JSON.stringify(data));
  fs.writeFileSync(path.join(out, 'api', 'counties'), JSON.stringify(countyShapes()));
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  if (!html.includes('<body>')) throw new Error('index.html: <body> puudub');
  fs.writeFileSync(path.join(out, 'index.html'), html.replace('<body>', '<body class="static">'));
  console.log('Leht ehitatud:', data.snapshot.outages.length, 'katkestust');
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
