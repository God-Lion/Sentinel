import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';

/** Headers for a direct call to the API: the UI marker and, unless PIPELINE_API_AUTH=off, the shared token (PIPELINE_API_TOKEN or PIPELINE_API_TOKEN_FILE / <dbDir>/api-token). */
function apiHeaders() {
  const headers = { 'x-pipeline-client': 'ui' };
  if (/^(off|0|false|no|disabled?)$/i.test(process.env.PIPELINE_API_AUTH?.trim() ?? '')) return headers;
  let token = process.env.PIPELINE_API_TOKEN?.trim();
  if (!token) {
    const tokenFile = process.env.PIPELINE_API_TOKEN_FILE?.trim() || path.join(process.env.PIPELINE_DB_DIR?.trim() || 'db', 'api-token');
    try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { /* the API creates it on first start */ }
  }
  if (token) headers['x-pipeline-token'] = token;
  return headers;
}


// Capture des écrans de l'Agent Pipeline Studio (src/ui).
//
// Prérequis :
//   - le front tourne :  pnpm dev            (http://localhost:5173)
//   - (recommandé) le backend tourne :  pnpm start  (ou pnpm server) pour avoir des profils, un roster et des tâches
//   - Playwright est installé :  pnpm add -D playwright && pnpm exec playwright install chromium
//
// Usage :
//   node capture-screens.mjs                          # tout, 3 viewports
//   node capture-screens.mjs --only=board,profiles    # seulement les captures dont l'id contient l'un de ces mots
//   node capture-screens.mjs --viewport=desktop       # un seul viewport
//   BASE_URL=http://localhost:5174 node capture-screens.mjs
//
// Routes couvertes (src/ui/routes/path.ts + App.tsx) :
//   /agent-pipeline/board                 -> BoardScreen
//   /agent-pipeline/mission-control       -> MissionControlScreen
//   /agent-pipeline/team-roster           -> AiTeamRosterScreen
//   /agent-pipeline/profiles              -> ProfileStudioScreen
//   /agent-pipeline/schedules             -> SchedulesScreen         [NOUVEAU]
//   /agent-pipeline/improvements          -> ImprovementsScreen      [NOUVEAU]
//   /agent-pipeline/corporate-governance  -> CorporateGovernanceScreen

const BASE_URL = (process.env.BASE_URL || 'http://localhost:5173').replace(/\/$/, '');

// Delais (ms). Les animations sont deja coupees via reducedMotion, ces delais couvrent surtout les chunks lazy et les polls (8 s) du backend.
const PAGE_LOAD_DELAY_MS = 1200;       // Apres chargement : hydratation, premier poll /health, restauration du codebase
const ACTION_DELAY_MS = 500;           // Apres un clic (ouverture d'un drawer / dialog / onglet)
const DATA_LOADING_TIMEOUT_MS = 15000; // Attente max des spinners / skeletons
const ELEMENT_TIMEOUT_MS = 3000;       // Attente max d'un element optionnel (carte de tache, agent du roster...)

const args = process.argv.slice(2);
const argValue = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const ONLY = (argValue('only') || '').split(',').map((s) => s.trim()).filter(Boolean);
const ONLY_VIEWPORT = argValue('viewport');

// Resolutions testees
const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'mobile', width: 375, height: 667 },
].filter((v) => !ONLY_VIEWPORT || v.name === ONLY_VIEWPORT);

// -- Helpers d'interaction -----------------------------------------------------------------------------------------
// Chaque helper renvoie false (sans lever) si l'element n'existe pas : la capture est alors ignoree plutot que d'etre
// un doublon trompeur de l'ecran de base (ex. pas de tache sur le board, backend eteint = pas d'agents).

/** Clique sur le premier element visible du locator. */
async function clickIfPresent(locator) {
  const target = locator.first();
  try {
    await target.waitFor({ state: 'visible', timeout: ELEMENT_TIMEOUT_MS });
    await target.click({ timeout: ELEMENT_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

/** Ouvre un onglet MUI par son nom accessible. */
const openTab = (page, name, exact = false) => clickIfPresent(page.getByRole('tab', { name, exact }));

/** Enchaine des etapes ; s'arrete et renvoie false des qu'une etape echoue. */
const steps = (...fns) => async (page) => {
  for (const fn of fns) {
    if (!(await fn(page))) return false;
  }
  return true;
};

// -- Definition des captures --------------------------------------------------------------------------------------
// route  : chemin dans l'app (cf. src/ui/routes/path.ts)
// setup  : amene l'ecran dans l'etat voulu (optionnel). Renvoie false pour ignorer la capture.
// overlay: true pour les drawers / dialogs (capture du viewport, pas de fullPage : ils sont en position fixe)
const SCREENSHOT_CONFIG = [
  // -- Board (BoardScreen) ---------------------------------------------------------------------------------------
  // Boutons cles : "New task" (Button), "Open details for <title>" (IconButton, aria-label BoardScreen.tsx:112),
  //               "Logs: N" (Chip, App.tsx:494)
  {
    folder: 'board',
    pages: [
      { name: 'board', route: '/agent-pipeline/board' },
      {
        name: 'board-new-task-dialog',
        route: '/agent-pipeline/board',
        overlay: true,
        setup: (page) => clickIfPresent(page.getByRole('button', { name: 'New task' })),
      },
      {
        name: 'board-task-details',
        route: '/agent-pipeline/board',
        overlay: true,
        // Necessite au moins une tache sur le board (backend + taches existantes)
        // aria-label=`Open details for ${task.title}` dans BoardScreen.tsx:112
        setup: (page) => clickIfPresent(page.getByRole('button', { name: /^Open details for/ })),
      },
      {
        name: 'board-live-log',
        route: '/agent-pipeline/board',
        overlay: true,
        // Le chip "Logs: N" est masque sous le breakpoint md (voir App.tsx)
        // Chip label={`Logs: ${logs.length}`} dans App.tsx:494
        setup: (page) => clickIfPresent(page.getByRole('button', { name: /^Logs:/ })),
      },
    ],
  },

  // -- Mission Control (MissionControlScreen) -------------------------------------------------------------------
  // Onglets du Composer (composerMode, MissionControlScreen.tsx:540-541) :
  //   0 -> "Studio Mission Prompt"    (Tab label='Studio Mission Prompt')
  //   1 -> "Preset Initiatives Catalog" (Tab label='Preset Initiatives Catalog')
  // Onglets Workspace Tools (toolsTab, aria-label='Workspace tools', MissionControlScreen.tsx:982) :
  //   0 -> "Agent Memory"    (MnemoryHubCard)
  //   1 -> "Agent Artifacts" (ArtifactsHubCard) -- texte dans un <span> a l'interieur d'un <Badge>
  //   2 -> "Code Graph"      (GraphifyExplorerCard)
  //   3 -> "Live Logs"       (SanitizedLogViewer) -- texte dans un <span> a l'interieur d'un <Badge>
  {
    folder: 'mission-control',
    pages: [
      { name: 'studio-mission-prompt', route: '/agent-pipeline/mission-control' },
      {
        name: 'studio-preset-initiatives',
        route: '/agent-pipeline/mission-control',
        setup: (page) => openTab(page, 'Preset Initiatives Catalog'),
      },
      {
        name: 'studio-tool-agent-memory',
        route: '/agent-pipeline/mission-control',
        setup: (page) => openTab(page, /Agent Memory/),
      },
      {
        name: 'studio-tool-agent-artifacts',
        route: '/agent-pipeline/mission-control',
        setup: (page) => openTab(page, /Agent Artifacts/),
      },
      {
        name: 'studio-tool-code-graph',
        route: '/agent-pipeline/mission-control',
        setup: (page) => openTab(page, /Code Graph/),
      },
      {
        name: 'studio-tool-live-logs',
        route: '/agent-pipeline/mission-control',
        setup: (page) => openTab(page, /Live Logs/),
      },
    ],
  },

  // -- AI Team Roster (AiTeamRosterScreen) ----------------------------------------------------------------------
  // InspectorDrawer : aria-label=`See what ${agent.name} is doing` (AiTeamRosterScreen.tsx:175)
  {
    folder: 'team-roster',
    pages: [
      { name: 'team-roster', route: '/agent-pipeline/team-roster' },
      {
        name: 'team-roster-agent-inspector',
        route: '/agent-pipeline/team-roster',
        overlay: true,
        // Necessite le catalogue d'agents du backend
        setup: (page) => clickIfPresent(page.locator('[aria-label^="See what"]')),
      },
    ],
  },

  // -- Profile Studio (ProfileStudioScreen) ---------------------------------------------------------------------
  // Boutons cles :
  //   "New profile"  (Button variant='contained', ProfileStudioScreen.tsx:80) -- disabled si profiles.length === 0
  //   "Check" / "Check with my changes" (Button, ProfileStudioScreen.tsx:135-137) -- regex /^Check/
  // Onglets internes (aria-label='Parts of the profile', ProfileStudioScreen.tsx:173-177) :
  //   0 -> "Settings" | 1 -> "Agents" | 2 -> "Workflows"
  // La liste des profils a aria-label='Profiles' (List, ProfileStudioScreen.tsx:94)
  {
    folder: 'profiles',
    pages: [
      { name: 'profiles', route: '/agent-pipeline/profiles' },
      {
        name: 'profiles-settings',
        route: '/agent-pipeline/profiles',
        // Necessite le backend (liste de profils) ; ouvre le premier profil -> onglet "Settings" (index 0, defaut)
        setup: (page) => clickIfPresent(page.getByRole('list', { name: 'Profiles' }).getByRole('button')),
      },
      {
        name: 'profiles-agents',
        route: '/agent-pipeline/profiles',
        setup: steps(
          (page) => clickIfPresent(page.getByRole('list', { name: 'Profiles' }).getByRole('button')),
          (page) => openTab(page, 'Agents', true),
        ),
      },
      {
        name: 'profiles-workflows',
        route: '/agent-pipeline/profiles',
        setup: steps(
          (page) => clickIfPresent(page.getByRole('list', { name: 'Profiles' }).getByRole('button')),
          (page) => openTab(page, 'Workflows', true),
        ),
      },
      {
        name: 'profiles-check',
        route: '/agent-pipeline/profiles',
        setup: steps(
          (page) => clickIfPresent(page.getByRole('list', { name: 'Profiles' }).getByRole('button')),
          // "Check" ou "Check with my changes" selon unsaved > 0 (ProfileStudioScreen.tsx:136)
          (page) => clickIfPresent(page.getByRole('button', { name: /^Check/ })),
        ),
      },
      {
        name: 'profiles-new-profile-dialog',
        route: '/agent-pipeline/profiles',
        overlay: true,
        setup: (page) => clickIfPresent(page.getByRole('button', { name: 'New profile' })),
      },
    ],
  },

  // -- Schedules (SchedulesScreen) [NOUVEAU] --------------------------------------------------------------------
  // Bouton "New schedule" (Button variant='contained', SchedulesScreen.tsx:311)
  //   -> disabled si status === 'off' (PIPELINE_SCHEDULE_DB=off sur le serveur)
  // ScheduleDialog (overlay) s'ouvre au clic
  {
    folder: 'schedules',
    pages: [
      { name: 'schedules', route: '/agent-pipeline/schedules' },
      {
        name: 'schedules-new-dialog',
        route: '/agent-pipeline/schedules',
        overlay: true,
        // Necessite que le scheduling soit active sur le serveur (PIPELINE_SCHEDULE_DB !== 'off')
        setup: (page) => clickIfPresent(page.getByRole('button', { name: 'New schedule' })),
      },
    ],
  },

  // -- Improvements (ImprovementsScreen) [NOUVEAU] --------------------------------------------------------------
  // ToggleButtonGroup aria-label='Show proposals' (ImprovementsScreen.tsx:411) - filtre pending/accepted/rejected/all
  // Bouton "Ask the improver" (ImprovementsScreen.tsx:244) - necessite backend + profil utilisateur
  {
    folder: 'improvements',
    pages: [
      { name: 'improvements', route: '/agent-pipeline/improvements' },
      {
        name: 'improvements-filter-pending',
        route: '/agent-pipeline/improvements',
        // Selectionne le filtre "pending" dans le ToggleButtonGroup (aria-label='Show proposals')
        setup: (page) =>
          clickIfPresent(
            page.getByRole('group', { name: 'Show proposals' }).getByRole('button', { name: /pending/i }),
          ),
      },
      {
        name: 'improvements-ask-improver-dialog',
        route: '/agent-pipeline/improvements',
        overlay: true,
        // Necessite le backend + au moins un profil utilisateur (ImprovementsScreen.tsx:243-244)
        setup: (page) => clickIfPresent(page.getByRole('button', { name: 'Ask the improver' })),
      },
    ],
  },

  // -- Corporate Governance (CorporateGovernanceScreen) ---------------------------------------------------------
  // Note : AgentPipelinePath.identityPam === AgentPipelinePath.corporateGovernance (meme route, path.ts:14)
  // L'alias /agent-pipeline/identity-pam est redirige vers corporate-governance (App.tsx:539)
  {
    folder: 'corporate-governance',
    pages: [{ name: 'corporate-governance', route: '/agent-pipeline/corporate-governance' }],
  },
];

// -- Preparation de la page ---------------------------------------------------------------------------------------

/** Attend que l'ecran soit stable : reseau calme, spinners/skeletons disparus, polices et images chargees. */
async function waitForScreenReady(page) {
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});

  await page
    .waitForFunction(() => {
      const busy = document.querySelectorAll(
        '.MuiCircularProgress-root, .MuiSkeleton-root, .MuiLinearProgress-root, [aria-busy="true"]',
      );
      return busy.length === 0;
    }, null, { timeout: DATA_LOADING_TIMEOUT_MS })
    .catch(() => console.log('   Indicateurs de chargement encore presents, capture quand meme'));

  await page
    .evaluate(async () => {
      if (document.fonts?.ready) await document.fonts.ready;
      await Promise.all(
        Array.from(document.querySelectorAll('img')).map((img) =>
          img.complete
            ? undefined
            : new Promise((resolve) => {
                img.addEventListener('load', resolve, { once: true });
                img.addEventListener('error', resolve, { once: true });
              }),
        ),
      );
    })
    .catch(() => {});

  await page.waitForTimeout(PAGE_LOAD_DELAY_MS);
}

/** Verifie que le front repond et signale si le backend est absent (ecrans alors vides). */
async function preflight() {
  try {
    await fetch(BASE_URL, { signal: AbortSignal.timeout(5000) });
  } catch {
    console.error(`Le front ne repond pas sur ${BASE_URL}. Lance "pnpm dev" d'abord.`);
    process.exit(1);
  }
  try {
    const res = await fetch(`${BASE_URL}/api/health`, { headers: apiHeaders(), signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(String(res.status));
    console.log('Backend detecte : les ecrans seront peuples (profils, roster, taches, schedules, improvements).');
  } catch {
    console.warn('Backend injoignable ("pnpm start" / "pnpm server") : le chip affichera "Backend Offline" et les captures dependantes du backend seront ignorees.');
  }
}

async function runCapture() {
  await preflight();

  const browser = await chromium.launch();
  // reducedMotion : l'app coupe animations/transitions (CssBaseline), les captures sont donc deterministes
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  const page = await context.newPage();
  // Ex. confirmation "modifications non enregistrees" du Profile Studio : on accepte pour ne jamais bloquer
  page.on('dialog', (dialog) => dialog.accept().catch(() => {}));

  // Toutes les captures vont dans un seul dossier, a plat (les noms de fichiers sont uniques : <nom>-<viewport>.png)
  const baseDir = path.join(process.cwd(), 'screenshots');
  fs.mkdirSync(baseDir, { recursive: true });
  const stats = { saved: 0, skipped: 0, failed: 0 };

  console.log('Debut de la capture des ecrans...');

  for (const group of SCREENSHOT_CONFIG) {
    const pages = group.pages.filter((p) => ONLY.length === 0 || ONLY.some((o) => p.name.includes(o) || group.folder.includes(o)));
    if (pages.length === 0) continue;

    for (const target of pages) {
      console.log(`\n${target.name}  (${target.route})`);

      for (const viewport of VIEWPORTS) {
        try {
          // Viewport pose AVANT la navigation : le layout responsive (Tabs, chips masques...) se monte directement au bon format
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
          await page.goto(`${BASE_URL}${target.route}`, { waitUntil: 'domcontentloaded' });
          await waitForScreenReady(page);

          if (target.setup) {
            const ok = await target.setup(page);
            if (!ok) {
              console.log(`   ${viewport.name} ignore : element requis introuvable (backend eteint, ou pas de donnees ?)`);
              stats.skipped++;
              continue;
            }
            await page.waitForTimeout(ACTION_DELAY_MS);
            await waitForScreenReady(page);
          }

          const fileName = `${target.name}-${viewport.name}.png`;
          await page.screenshot({
            path: path.join(baseDir, fileName),
            fullPage: !target.overlay, // Les drawers / dialogs sont fixes : on capture le viewport
          });
          stats.saved++;
          console.log(`   screenshots/${fileName}`);

          await page.mouse.move(0, 0);
        } catch (error) {
          stats.failed++;
          console.error(`   ${viewport.name} : ${error.message}`);
        }
      }
    }
  }

  await browser.close();
  console.log(`\nTermine : ${stats.saved} capture(s), ${stats.skipped} ignoree(s), ${stats.failed} en erreur.`);
  if (stats.failed) process.exitCode = 1;
}

runCapture();
