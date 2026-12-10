import { readFileSync, statSync } from 'node:fs';
import { globSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Phase 0 baseline guards: each limit sits a few percent above the heaviest
// payload measured when the budget was introduced (home route JS 879 KB, the
// Race Cars city board 5,012 KB), so CI catches regressions without failing on
// today's app. Lower them as the plan's later phases shrink the payloads.
//
// Route JS was raised from 925,000 when the second round of Settlements &
// Cities and Dice Cities achievements took the home route to 911 KB: the
// achievement catalogue (which the home and profile routes load, checks and
// all) now needs Dice Cities' card table and the S&C board geometry. Moving
// the match checks out of the client bundle would win this back.
//
// Raised again from 950,000 when Realm Arena's mastery screens took its board
// route to 925 KB, within 3 KB of the limit. They put a section on the profile
// too, which reads roster.ts rather than ui.ts so it doesn't carry the rules
// engine with it.
//
// Raised again from 960,000 when the muster's unit and item stats card (and
// its stats tables) took Realm Arena's board route to 941 KB.
//
// Raised again from 975,000 when co-op against the computer (the enemy's turn
// in the End turn, the team's ending, the hidden enemy) took Realm Arena's
// board route to 960 KB: the board reads the battle with the same rules
// module the server does, so the co-op rules ride along. Left room for the
// co-op screens still to come (docs/games/realm-arena.md §29.10, PR 5).
//
// Raised again from 1,000,000 when Hold Out, difficulty and battle size and
// the Sacked Fort took Realm Arena's board route to 977 KB, just over it.
//
// Raised again from 1,025,000 when the playback timings (flights by distance,
// paced and eased walks, the knock, the lunge and the shake on impact) took
// Realm Arena's board route to 1,006 KB. Raised well clear this time, so the
// animation work still to come (docs/isometric-animations.md §6) has room.
//
// Moment.js came out in favour of Intl helpers (utils/ui/time.ts): the home
// route fell from 929 KB to 628 KB, the profile from 921 KB to 619 KB and the
// result page from 903 KB to 601 KB. Realm Arena's board (997 KB) still sets
// the limit above, so a library creeping back into a screen would have passed.
// Every route that isn't a game board therefore has a limit of its own, a few
// percent above the heaviest of them (the Snakes & Ladders setup screen, 825 KB)
// and well under what those screens weighed with Moment.
const limits = { routeJavaScript: 1_150_000, screenJavaScript: 900_000, largestImage: 5_250_000 };
// A game's board screen, /games/<game>/[gameid]. The result page next to them
// is an ordinary screen.
const isBoardRoute = route => /^\/games\/(?!result\/)[^/]+\/\[gameid\]$/i.test(route);
const manifests = globSync('.next/server/app/**/page_client-reference-manifest.js');
if (!manifests.length) throw new Error('No App Router client manifests found; run `npm run build` first.');
let failed = false;
for (const manifestFile of manifests) {
  // The manifest is a script that assigns itself to
  // globalThis.__RSC_MANIFEST, and its shape is Next's to change: 16.5 began
  // writing it as a compressed program rather than one object literal. Run it
  // in a sandbox the way Next loads it, instead of picking its text apart.
  const sandbox = {};
  sandbox.globalThis = sandbox;
  runInNewContext(readFileSync(manifestFile, 'utf8'), sandbox);
  const [manifest] = Object.values(sandbox.__RSC_MANIFEST ?? {});
  if (!manifest?.clientModules) throw new Error(`Malformed client reference manifest: ${manifestFile}`);
  const chunks = new Set(Object.values(manifest.clientModules)
    .flatMap(module => module.chunks).map(chunk => chunk.replace(/^\/_next\//, '')));
  const bytes = [...chunks].reduce((sum, file) => sum + statSync(`.next/${file}`).size, 0);
  const route = manifestFile.replace(/^.*app\//, '/').replace(/\/?page_client-reference-manifest\.js$/, '') || '/';
  console.log(`Route JS ${route}: ${(bytes / 1024).toFixed(1)} KB`);
  const limit = isBoardRoute(route) ? limits.routeJavaScript : limits.screenJavaScript;
  if (bytes > limit) {
    failed = true;
    console.error(`Over budget: ${route} ships ${(bytes / 1024).toFixed(1)} KB of JavaScript (limit ${(limit / 1024).toFixed(1)} KB)`);
  }
}
let largestImage = { file: '', bytes: 0 };
for (const file of globSync('public/**/*.{png,jpg,jpeg,webp,avif,gif}')) {
  const bytes = statSync(file).size;
  if (bytes > largestImage.bytes) largestImage = { file, bytes };
}
console.log(`Largest image: ${largestImage.file} ${(largestImage.bytes / 1024).toFixed(1)} KB / ${(limits.largestImage / 1024).toFixed(1)} KB`);
if (largestImage.bytes > limits.largestImage) {
  failed = true;
  console.error(`Over budget: ${largestImage.file} is larger than the image limit`);
}
if (failed) process.exitCode = 1;
