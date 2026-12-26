// WARDEN-2226 — source guard: every surface that belongs to an experimental
// feature reads that feature's switch. There is no React test stack, so (like
// appConfigReadGuard.test.mjs) this reads the shipped source and fails when a
// gate is dropped — the way a hidden feature would silently come back.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), 'src');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

function expectAll(rel, patterns) {
  const src = read(rel);
  for (const [name, re] of patterns) {
    if (re === null) continue;
    assert.match(src, re, `${rel}: ${name}`);
  }
}

test('App: header controls, rails, banners and pollers are behind their feature switches', () => {
  expectAll('App.tsx', [
    ['reads the whole feature map', /const features = useFeatures\(\)/],
    ['Attention switch is passed into the rollup hook', /useAttentionRollup\(\s*openPanes, openChat, focusedPaneKey, features\.attention/],
    ['Token budget switch is passed into the budget poller', /useTokenBudget\(\{ enabled: features\.tokenBudget \}\)/],
    ['attention badge', /features\.attention && \(\s*<AttentionBadge/],
    ['catch-up', /features\.attention && \(\s*<WatchCatchup/],
    ['return banner needs both switches', /features\.attention && features\.observer && \(\s*<ReturnBanner/],
    ['health toggle', /features\.fleetHealth && <PanelToggleButtons panel="health"/],
    ['observer toggle', /features\.observer && <PanelToggleButtons panel="observer"/],
    ['observer rail', /features\.observer && \(\s*<ResizableRail side="observer"/],
    ['health panel', /features\.fleetHealth && \(\s*<HealthPanel/],
    ['attention tab only with the attention switch', /attention=\{features\.attention \?/],
  ]);
});

test('pollers take an explicit enabled switch (no polling-and-discarding)', () => {
  expectAll('lib/useAttentionRollup.ts', [
    ['hook parameter', /enabled: boolean = true/],
    ['all three pollers carry it', null],
    ['reports nothing when off', /if \(!enabled\) return \{ rollup: EMPTY_ATTENTION_ROLLUP/],
  ]);
  expectAll('lib/useTokenBudget.ts', [
    ['skips the poll effect when off', /if \(!featureEnabled\) return;/],
    ['reports nothing when off', /if \(!featureEnabled\) return \{ budget: EMPTY_BUDGET/],
  ]);
  expectAll('lib/visiblePoller.ts', [['enabled:false is not started', /opts\?\.enabled === false\) return \(\) => \{\}/]]);
});

test('the attention rollup passes `enabled` to ALL THREE of its pollers and lists it in their deps', () => {
  const src = read('lib/useAttentionRollup.ts');
  const calls = src.split('useVisiblePoller(').slice(1);
  assert.equal(calls.length, 3, 'three pollers');
  for (const c of calls) {
    assert.match(c.slice(0, 700), /\benabled\b[^\]]*\]|\benabled,\s*\]/, 'enabled is in the deps list');
    assert.match(c.slice(0, 900), /runWhileHidden:[^\n]*,\s*enabled\b|enabled,\s*\n/, 'enabled is passed as an option');
  }
});

test('pane: snippets, export and the file tools each read their own switch', () => {
  expectAll('components/PaneTile.tsx', [
    ['snippets switch', /useFeature\('snippets'\)/],
    ['export switch', /useFeature\('paneExport'\)/],
    ['file tools switch', /useFeature\('fileTools'\)/],
    ['snippets submenu', /snippetsOn && snippets\.length > 0/],
    ['header download button', /paneExportOn && \(\s*<Btn title="download as text file"/],
    ['menu download item', /paneExportOn && <ContextMenuItem .*>Download<\/ContextMenuItem>/],
    ['the three file menu items', /fileToolsOn && \(\s*<>\s*<ContextMenuItem .*Browse files in directory/],
    ['path links (and their file-exists probe) only with file tools', /fileToolsRef\.current \? findPathCandidates\(urlMasked\) : \[\]/],
    ['viewer mount', /fileToolsOn && chat && \(\s*<FileViewer/],
  ]);
  expectAll('components/PaneGrid.tsx', [
    ['file tools switch', /useFeature\('fileTools'\)/],
    ['viewer', /fileTools && actingChat && filePath/],
    ['workspace search', /fileTools && actingChat && \(\s*<WorkspaceSearchDialog/],
    ['browser', /fileTools && actingChat && \(\s*<FileBrowserDialog/],
    ['open-by-path prompt', /\{fileTools && <Dialog/],
    ['Alt+O needs the observer', /e\.code === 'KeyO' && featureOn\('observer'\)/],
  ]);
});

test('sidebar: collections, notes, the git client and yatfa agents each read their own switch', () => {
  expectAll('components/ChatSidebar.tsx', [
    ['the four switches', /const \{ collections: collectionsOn, notes: notesOn, gitClient: gitClientOn, yatfaAgents: yatfaAgentsOn \} = useFeatures\(\)/],
    ['yatfa agents section', /yatfaAgentsOn && <YatfaAgentsSection \/>/],
    ['open-collection id ignored when off', /const sidebarCollectionId = collectionsOn \? storedCollectionId : null/],
    ['notes fetch', /if \(!notesOn\) return;/],
    ['collections fetch', /if \(collectionsOn\) void fetchCollections\(\)/],
    ['git status query', /useGitStatus\(gitClientOn \? focused : null\)/],
    ['collections section', /collectionsOn && \(\s*<>[\s\S]*?<CollectionsSection/],
    ['source control', /gitClientOn && \(\s*<>[\s\S]*?<SourceControlPanel/],
    ['create dialog', /collectionsOn && \(\s*<CreateCollectionDialog/],
    ['viewers', /gitClientOn && \(\s*<>\s*<DiffViewer/],
    ['note handler only when on', /onSetNote: notesOn \?/],
  ]);
});

test('global search: the past-conversations leg needs Claude session resume', () => {
  expectAll('components/GlobalSearchDialog.tsx', [
    ['switch', /useFeature\('claudeResume'\)/],
    ['leg is the AND of the switch and the checkbox', /const includeSessions = claudeResumeOn && includeSessionsChecked/],
    ['checkbox', /claudeResumeOn && \(\s*<div className="flex items-center gap-2">\s*<Checkbox/],
  ]);
  expectAll('components/GlobalSearchHost.tsx', [['transcript viewer', /claudeResume && \(\s*<SessionTranscriptViewer/]]);
});

test('menus and settings: header menu items, section rail, search and notification channels are gated', () => {
  expectAll('components/AppHeaderMenu.tsx', [
    ['health item', /fleetHealth && <ContextMenuItem/],
    ['observer item', /observer && <ContextMenuItem/],
  ]);
  expectAll('components/SettingsPage.tsx', [
    ['visibility predicate', /sectionVisible = \(id: string\) => !sectionHiddenByFeatures\(id, features\)/],
    ['rail search is visibility-aware', /searchSections\(search, searchGate\)/],
    ['row highlight search is visibility-aware', /searchSectionsWithRows\(search, searchGate\)/],
    ['observer section', /features\.observer && <ObserverSection/],
    ['attention thresholds', /features\.attention && <AttentionThresholdsSection/],
    ['token budget', /features\.tokenBudget && <TokenBudgetSection/],
    ['patterns', /features\.patterns && <PatternsSection/],
    ['snippets', /features\.snippets && <SnippetsSection/],
    ['the Experimental section is always mounted', /<ExperimentalSection hidden=/],
  ]);
  expectAll('components/settings/sections/NotificationsSection.tsx', [
    ['observer events toggle', /observerOn && \(\s*<div className="flex flex-col gap-2">\s*<div className="flex items-center gap-2">\s*<Switch\s+id="notifyObserver"/],
    ['desktop + webhook channels (Attention or Token budget)', /alertsOn && \(\s*<>/],
    ['per-state attention toggles', /attentionOn && \(\s*<div className="flex flex-col gap-2">\s*<div className="flex flex-wrap gap-x-4 gap-y-2">/],
    ['budget push switch', /tokenBudgetOn && \(\s*<div className="flex items-center gap-2">\s*<Switch\s+id="webhookAlertBudget"/],
    ['finished push switch', /attentionOn && \(\s*<div className="flex items-center gap-2">\s*<Switch\s+id="webhookAlertDone"/],
  ]);
});

test('layout: hidden panels reserve no width', () => {
  expectAll('components/PanelLayoutSync.tsx', [['hidden panels passed to the clamp', /reclampPanelWidths\(window\.innerWidth, hidden\)/]]);
  expectAll('lib/uiStore.ts', [
    ['health counts as collapsed when hidden', /healthCollapsed: s\.healthCollapsed \|\| hidden\?\.health === true/],
    ['observer counts as collapsed when hidden', /observerCollapsed: s\.observerCollapsed \|\| hidden\?\.observer === true/],
  ]);
  expectAll('components/ResizableRail.tsx', [['drag clamps ignore a hidden observer', /s\.observerCollapsed \|\| observerHidden \? 0/]]);
});
