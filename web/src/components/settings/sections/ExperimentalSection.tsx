// Settings → Experimental (WARDEN-2226). Every feature outside the terminal core
// is OFF by default and lives behind a switch here. A switch applies INSTANTLY
// (no Save): it PUTs just that one id to /api/config, and the shared ['app-config']
// query is patched in the same frame so the rest of the app reacts at once.
//
// Flipping a switch only shows or hides a feature and starts or stops its work.
// Its data is never touched, so switching it back on returns it as it was.
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { putJson } from '@/lib/api';
import { appConfigQueryKey, type AppConfig } from '@/lib/appConfigQuery';
import { appConfigQueryFn, useFeatures } from '@/lib/appConfigHooks';
import { FEATURES, FEATURE_GROUPS, type FeatureId } from '@/lib/experimentalFeatures';
import { SettingsSection } from '../SettingsSection';
import { YatfaConnectionPanel } from '../YatfaConnectionPanel';
import { featureSwitchBody, withFeatureSwitched } from '../experimentalSwitch';

// A feature that owns a Settings section says where its settings appear once on.
const OWN_SETTINGS: Partial<Record<FeatureId, string>> = {
  observer: 'Its preferences appear under Observer Preferences.',
  attention: 'Its thresholds appear under Attention thresholds; its alert channels under Notifications.',
  tokenBudget: 'Its settings appear under Token budget.',
  snippets: 'Its library appears under Instruction snippets.',
  patterns: 'Its rules appear under Watch patterns.',
  yatfaAgents: 'Its connection appears just below.',
};

export function ExperimentalSection({ hidden }: { hidden: boolean }) {
  const queryClient = useQueryClient();
  const features = useFeatures();
  const loaded = queryClient.getQueryData<AppConfig>(appConfigQueryKey()) !== undefined;

  const flip = async (id: FeatureId, on: boolean) => {
    const key = appConfigQueryKey();
    const before = queryClient.getQueryData<AppConfig>(key);
    queryClient.setQueryData<AppConfig | undefined>(key, (cfg) => withFeatureSwitched(cfg, id, on));
    const res = await putJson('/api/config', featureSwitchBody(id, on));
    if (!res.ok) {
      queryClient.setQueryData(key, before);
      toast.error(`Could not save the ${FEATURES.find((f) => f.id === id)?.label ?? id} switch${res.error ? `: ${res.error}` : ''}`);
      return;
    }
    // Re-read so the cache holds exactly what the server persisted.
    try {
      await queryClient.fetchQuery({ queryKey: key, queryFn: appConfigQueryFn, staleTime: 0 });
    } catch {
      /* the optimistic value stands; the next config refresh reconciles it */
    }
  };

  return (
    <SettingsSection title="Experimental" className={hidden ? 'hidden' : undefined}>
      <p className="text-xs text-muted-foreground">
        Warden opens as a terminal and nothing else. Everything below is off by default. Turning a
        feature on brings it back as it was, with its data intact; turning it off hides it and stops
        its background work, and deletes nothing. Switches apply instantly.
      </p>
      {!loaded && (
        <p className="text-xs text-muted-foreground" role="status" aria-busy>Loading…</p>
      )}
      {FEATURE_GROUPS.map((group) => (
        <div key={group.id} className="flex flex-col gap-3 rounded-md border border-border/60 p-3" data-feature-group={group.id}>
          <div className="flex flex-col gap-1">
            <span className="text-sm font-medium">{group.label}</span>
            <span className="text-xs text-muted-foreground">{group.description}</span>
          </div>
          {FEATURES.filter((f) => f.group === group.id).map((f) => (
            <div key={f.id} className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <Switch
                  id={`experimental-${f.id}`}
                  checked={features[f.id]}
                  disabled={!loaded}
                  onCheckedChange={(v) => { void flip(f.id, v); }}
                />
                <Label htmlFor={`experimental-${f.id}`} className="cursor-pointer">{f.label}</Label>
                {group.id === 'not-working' && <Badge variant="outline">not working yet</Badge>}
              </div>
              <p className="text-xs text-muted-foreground">
                {f.description}
                {features[f.id] && OWN_SETTINGS[f.id] ? ` ${OWN_SETTINGS[f.id]}` : ''}
              </p>
              {f.id === 'yatfaAgents' && features.yatfaAgents && <YatfaConnectionPanel />}
            </div>
          ))}
        </div>
      ))}
    </SettingsSection>
  );
}
