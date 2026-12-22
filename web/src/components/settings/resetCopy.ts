// The Reset section's explanatory copy (WARDEN-2226).
//
// The reset buttons restore EVERY preference, including those that belong to
// experimental features. A feature that is switched off must leave no trace in
// Settings outside the Experimental tab, so this copy names a feature's data
// only while that feature is ON; the closing clause covers everything else
// without naming it. Pure over a feature map, so `node --test` can pin it.
import type { FeatureMap } from '@/lib/experimentalFeatures';

export interface ResetCopy {
  /** The inline helper under "Reset UI preferences". */
  prefsInline: string;
  /** The confirm-dialog body for resetting UI preferences. */
  prefsDialog: string;
  /** The inline helper under "Reset backend configuration". */
  backendInline: string;
  /** The confirm-dialog body for resetting the backend configuration. */
  backendDialog: string;
}

export function resetCopy(f: FeatureMap): ResetCopy {
  const snippetsInline = f.snippets
    ? ' This also reverts your instruction snippets to the four starters (any snippet you wrote or edited is lost).'
    : '';
  const snippetsDialog = f.snippets
    ? ' Your instruction snippets revert to the four starters (any snippet you wrote or edited is lost, and any starter you deleted comes back).'
    : '';

  const prefsInline =
    `Resets client-side appearance, terminal, new-chat, and behavior preferences to their defaults.${snippetsInline} It also clears your per-host display labels — this cannot be undone. Your open tabs, panes, focus, and panel layout are preserved. Does not touch backend configuration.`;
  const prefsDialog =
    `Resets all client-side appearance, terminal, new-chat, and behavior preferences to their defaults.${snippetsDialog} Your per-host display labels are cleared. This action cannot be undone. Your open tabs, panes, focus, and panel layout are preserved. Backend configuration is not touched.`;

  const settings = ['webhook', 'telemetry'];
  if (f.observer) settings.push('observer');
  settings.push('hosts');
  if (f.attention) settings.push('attention thresholds');
  if (f.tokenBudget) settings.push('token budget');
  const secrets = ['webhook', 'telemetry'];
  if (f.observer) secrets.unshift('observer');
  const secretList = secrets.length === 2 ? `${secrets[0]} and ${secrets[1]}` : `${secrets.slice(0, -1).join(', ')}, and ${secrets[secrets.length - 1]}`;
  const patterns = f.patterns ? ' This also deletes your watch patterns (alert rules).' : '';
  const patternsDialog = f.patterns ? ' Your watch patterns (alert rules) and hosts list are deleted,' : ' Your hosts list is deleted,';

  const backendInline =
    `Restores every backend setting (${settings.join(', ')}, and more) to its defaults, including the write-only secrets (${secretList} auth tokens) that have no other clear button.${patterns} Resets the tmux session name, and switches every experimental feature back off. Applies instantly — no Save needed. Your saved sessions and their data are preserved.`;
  const backendDialog =
    `This instantly restores every backend setting to its defaults and clears the write-only auth tokens (${secretList}).${patternsDialog} the tmux session name reverts to its default — bare-tmux chats using a custom session name will stop resolving until you set it again — and every experimental feature is switched back off. All other backend preferences also revert. This action cannot be undone. Your saved sessions and their data are preserved.`;

  return { prefsInline, prefsDialog, backendInline, backendDialog };
}
