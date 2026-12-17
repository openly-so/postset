import { useEffect, useState } from 'react';
import type { TiktokOptions } from '../../../packages/social/provider.ts';
import { request } from '../client.ts';

type Direct = Extract<TiktokOptions, { mode: 'direct' }>;
type Creator = { draft: boolean; direct: {
  nickname: string; maxDuration: number; privacy: Direct['privacy'][]; comment: boolean; duet: boolean; stitch: boolean;
} | null };
const labels: Record<Direct['privacy'], string> = {
  PUBLIC_TO_EVERYONE: 'Everyone', MUTUAL_FOLLOW_FRIENDS: 'Friends', FOLLOWER_OF_CREATOR: 'Followers', SELF_ONLY: 'Only me',
};

export function TiktokFields({ workspace, account, label, video, caption, onConfirm }: {
  workspace: string; account: string; label: string; video?: string; caption: string;
  onConfirm: (options?: TiktokOptions) => void;
}) {
  const [creator, setCreator] = useState<Creator>();
  const [failed, setFailed] = useState(false);
  const [mode, setMode] = useState<'' | 'direct' | 'draft'>('');
  const [privacy, setPrivacy] = useState<'' | Direct['privacy']>('');
  const [settings, setSettings] = useState({ comment: false, duet: false, stitch: false, ownBrand: false, paidPartnership: false, aiGenerated: false });
  const [preview, setPreview] = useState<{ video: string; duration: number }>();
  const [confirmation, setConfirmation] = useState<{ video: string; caption: string }>();
  useEffect(() => {
    let active = true;
    request<Creator>(`/api/v1/workspaces/${workspace}/accounts/${account}/creator`).then(value => {
      if (active) setCreator(value);
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [workspace, account]);
  if (failed) return <p role="alert" className="error">TikTok creator settings are unavailable. Remove and add this destination to try again.</p>;
  if (!creator) return <p role="status">Checking TikTok creator settings…</p>;
  const direct = creator.direct;
  const duration = preview?.video === video ? preview?.duration : undefined;
  const tooLong = mode === 'direct' && duration !== undefined && direct && duration > direct.maxDuration;
  const eligible = !!video && !!duration && Number.isFinite(duration) && (mode === 'draft' || (mode === 'direct' && !!privacy && !tooLong));
  const confirmed = !!confirmation && confirmation.video === video && confirmation.caption === caption;
  function clearConsent() { setConfirmation(undefined); onConfirm(); }
  return <div className="fields">
    <label className="field">Share to {direct?.nickname ?? label}
      <select value={mode} onChange={event => {
        setMode(event.target.value as typeof mode); setPrivacy(''); clearConsent();
      }}>
        <option value="">Choose how to share</option>
        {!!direct?.privacy.length && <option value="direct">Publish to TikTok</option>}
        {creator.draft && <option value="draft">Send a draft to TikTok</option>}
      </select>
    </label>
    {mode === 'draft' && <p>Open the TikTok inbox notification to edit and publish the draft. Add your caption in TikTok.</p>}
    {mode === 'direct' && direct && <>
      <label className="field">Visibility
        <select value={privacy} onChange={event => { setPrivacy(event.target.value as typeof privacy); clearConsent(); }}>
          <option value="">Choose visibility</option>
          {direct.privacy.map(value => <option key={value} value={value}
            disabled={settings.paidPartnership && !['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS'].includes(value)}>{labels[value]}</option>)}
        </select>
      </label>
      <fieldset className="fields"><legend>Interactions</legend>
        {(['comment', 'duet', 'stitch'] as const).map(setting => <label className="check-field" key={setting}>
          <input type="checkbox" checked={settings[setting]} disabled={!direct[setting]} onChange={event => {
            setSettings({ ...settings, [setting]: event.target.checked }); clearConsent();
          }} />{ { comment: 'Allow comments', duet: 'Allow Duet', stitch: 'Allow Stitch' }[setting] }
        </label>)}
      </fieldset>
      <fieldset className="fields"><legend>Content disclosures</legend>
        {(['ownBrand', 'paidPartnership', 'aiGenerated'] as const).map(setting => <label className="check-field" key={setting}>
          <input type="checkbox" checked={settings[setting]} disabled={setting === 'paidPartnership' && !!privacy &&
            !['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS'].includes(privacy)} onChange={event => {
            setSettings({ ...settings, [setting]: event.target.checked }); clearConsent();
          }} />{ { ownBrand: 'My brand', paidPartnership: 'Paid partnership', aiGenerated: 'AI-generated content' }[setting] }
        </label>)}
      </fieldset>
      <p>TikTok may take a few minutes to process your video.</p>
      {tooLong && <p role="alert" className="error">This creator can post videos up to {direct.maxDuration} seconds.</p>}
    </>}
    {video ? <video key={video} className="destination-video" controls preload="metadata" src={video} aria-label="TikTok video preview"
      onLoadedMetadata={event => setPreview({ video, duration: event.currentTarget.duration })} /> : <p>Attach one MP4 video.</p>}
    {!!mode && <label className="check-field"><input type="checkbox" checked={confirmed} disabled={!eligible} onChange={event => {
      if (!event.target.checked || !eligible || !video) { clearConsent(); return; }
      if (mode === 'draft') onConfirm({ mode, consent: true });
      else if (mode === 'direct' && privacy) onConfirm({ mode, consent: true, privacy, ...settings });
      setConfirmation({ video, caption });
    }} />
      <span>I agree to TikTok’s {mode === 'direct' && settings.paidPartnership && <><a href="https://www.tiktok.com/legal/page/global/bc-policy/en" target="_blank" rel="noreferrer">Branded Content Policy</a> and </>}
        <a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noreferrer">Music Usage Confirmation</a> and authorize this upload.</span>
    </label>}
  </div>;
}
