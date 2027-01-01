import { ChevronRight } from 'lucide-react';
import { useState, type CSSProperties, type ReactNode } from 'react';
import { networkBrands } from '../../packages/contracts/networks.ts';

export const networkName = (provider: string) => networkBrands[provider]?.name ?? provider;
export const networkColor = (provider: string) => networkBrands[provider]?.color ?? '#0f172a';

/** The network's own logo as an SVG, sized for a round mark of `size` pixels. */
export function BrandGlyph({ provider, size }: { provider: string; size: number }) {
  const brand = networkBrands[provider];
  if (!brand) return null;
  const fill = brand.mode === 'fill';
  const width = fill ? size : Math.max(6, Math.round(size * brand.scale));
  return <svg width={width} height={width} viewBox="0 0 24 24" fill={fill ? brand.color : '#fff'} aria-hidden="true" focusable="false">
    {provider === 'tiktok' && <><path d={brand.path} fill="#25f4ee" transform="translate(-.9 -.6)" /><path d={brand.path} fill="#fe2c55" transform="translate(.9 .6)" /></>}
    <path d={brand.path} /></svg>;
}

/** The network's logo in a round mark. */
export function NetworkDot({ provider, size = 26, ring, style, className = '' }: { provider: string; size?: number; ring?: boolean; style?: CSSProperties; className?: string }) {
  const brand = networkBrands[provider];
  return <span aria-hidden="true" className={`${ring ? 'net net-ring' : 'net'} ${className}`.trim()} style={{
    width: size, height: size, background: brand?.background ?? '#0f172a', fontSize: size <= 16 ? 6 : size <= 20 ? 7 : 9, ...style,
  }}>{brand ? <BrandGlyph provider={provider} size={size} /> : provider.slice(0, 2).toUpperCase()}</span>;
}

export function NetworkStack({ providers, size = 24 }: { providers: string[]; size?: number }) {
  return <span className="net-stack">{providers.map((provider, index) =>
    <span key={provider + index} style={{ marginLeft: index ? -6 : 0 }}><NetworkDot provider={provider} size={size} /></span>)}</span>;
}

export const initials = (name: string) => name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map(word => word[0]).join('').toUpperCase() || '?';

const tints = [
  ['#dbeafe', '#1e40af'], ['#fde2e4', '#9f1239'], ['#dcfce7', '#166534'], ['#fef3c7', '#92400e'],
  ['#ede9fe', '#5b21b6'], ['#ffe4d6', '#9a3412'], ['#e0f2fe', '#075985'],
];
function hash(text: string) { let value = 0; for (const char of text) value = (value * 31 + char.charCodeAt(0)) | 0; return Math.abs(value); }

/** A person avatar; soft tinted initials like the reference. */
export function Avatar({ name, size = 36, plain, image }: { name: string; size?: number; plain?: boolean; image?: string }) {
  const [bg, fg] = plain ? ['#e2e8f0', '#0f172a'] : tints[hash(name) % tints.length];
  if (image) return <img className="avatar-img" src={image} alt="" width={size} height={size} style={{ width: size, height: size }} />;
  return <span aria-hidden="true" className="avatar" style={{ width: size, height: size, background: bg, color: fg, fontSize: size >= 60 ? size * .32 : size >= 30 ? 12 : 10 }}>{initials(name)}</span>;
}

const gradients = [
  ['#ff8a5c', '#ff3d71'], ['#5b8def', '#3355ff'], ['#ffb547', '#ff7a1a'], ['#7bd88f', '#16a34a'], ['#b388ff', '#7c4dff'], ['#4fd1c5', '#0e9f8e'],
];
/** A workspace mark: gradient square or circle with initials. */
export function WorkspaceMark({ name, size = 34, round = true, style, image }: { name: string; size?: number; round?: boolean; style?: CSSProperties; image?: string | null }) {
  if (image) return <img aria-hidden="true" alt="" className="ws-mark" src={image} style={{ width: size, height: size, borderRadius: round ? 99 : size * .3, objectFit: 'cover', ...style }} />;
  const [from, to] = gradients[hash(name) % gradients.length];
  return <span aria-hidden="true" className="ws-mark" style={{
    width: size, height: size, borderRadius: round ? 99 : size * .3, background: `linear-gradient(135deg, ${from}, ${to})`,
    fontSize: size <= 18 ? 7 : size <= 24 ? 9 : size >= 56 ? 20 : 12, ...style,
  }}>{initials(name)}</span>;
}

function AccountPicture({ src }: { src: string }) {
  const [loaded, setLoaded] = useState(false);
  return <img src={src} alt="" aria-hidden="true" style={{ visibility: loaded ? 'visible' : 'hidden' }}
    onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} />;
}
/** A connected account: its initials, covered by its profile picture once that has loaded. `fallback` replaces the default initials. */
export function AccountMark({ workspaceId, accountId, name, size, fallback }: {
  workspaceId?: string; accountId?: string; name: string; size: number; fallback?: ReactNode;
}) {
  const src = workspaceId && accountId && `/api/v1/workspaces/${workspaceId}/accounts/${accountId}/avatar`;
  return <span className="account-mark" style={{ width: size, height: size }}>
    {fallback ?? <WorkspaceMark name={name} size={size} />}{src && <AccountPicture key={src} src={src} />}</span>;
}

export type Tone = 'green' | 'orange' | 'red' | 'blue' | 'slate' | 'dark' | 'violet';
export function Pill({ tone = 'slate', children, icon }: { tone?: Tone; children: ReactNode; icon?: ReactNode }) {
  return <span className={`pill pill-${tone}`}>{icon}{children}</span>;
}

export function Card({ title, subtitle, action, children, className = '', id }: {
  title?: ReactNode; subtitle?: ReactNode; action?: ReactNode; children?: ReactNode; className?: string; id?: string;
}) {
  return <section className={`card ${className}`} aria-labelledby={id}>
    {(title || action) && <div className="card-head"><div>{title && <h2 id={id}>{title}</h2>}{subtitle && <span className="card-sub">{subtitle}</span>}</div>{action}</div>}
    {children}
  </section>;
}

export function LinkAction({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return <button type="button" className="link-action" onClick={onClick}>{children}<ChevronRight size={14} strokeWidth={2.4} /></button>;
}

export function EmptyState({ icon, title, text }: { icon: ReactNode; title: string; text: string }) {
  return <div className="empty"><span className="empty-icon">{icon}</span><strong>{title}</strong><p>{text}</p></div>;
}

export function PageHeader({ eyebrow, title, subtitle, children }: { eyebrow?: string; title: ReactNode; subtitle?: ReactNode; children?: ReactNode }) {
  return <header className="page-header">
    <div className="page-title">{eyebrow && <span className="eyebrow">{eyebrow}</span>}<h1>{title}</h1>{subtitle && <span className="page-sub">{subtitle}</span>}</div>
    <div className="page-spacer" />{children}
  </header>;
}

export function Segmented<T extends string>({ value, options, onChange, label }: {
  value: T; options: { value: T; label: ReactNode }[]; onChange: (value: T) => void; label: string;
}) {
  return <div className="segmented" role="group" aria-label={label}>
    {options.map(option => <button type="button" key={option.value} aria-pressed={value === option.value}
      onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>;
}

export function Sparkline({ values, color, height = 28 }: { values: number[]; color: string; height?: number }) {
  if (values.length < 2) return <span className="spark-empty" />;
  const max = Math.max(...values), min = Math.min(...values), span = max - min || 1;
  const points = values.map((value, index) => `${(index / (values.length - 1)) * 100},${height - 3 - ((value - min) / span) * (height - 6)}`).join(' ');
  return <svg className="spark" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" height={height} aria-hidden="true">
    <polyline points={points} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
  </svg>;
}

export function relativeTime(value: string | Date, now = Date.now()) {
  const minutes = Math.round((now - new Date(value).getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h`;
  return hours < 48 ? 'Yesterday' : `${Math.round(hours / 24)} d`;
}

/** Crops an uploaded picture to a centered square and encodes it small enough to store inline. */
export async function squareImage(file: File, side = 192) {
  const bitmap = await createImageBitmap(file);
  const crop = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = side;
  canvas.getContext('2d')!.drawImage(bitmap, (bitmap.width - crop) / 2, (bitmap.height - crop) / 2, crop, crop, 0, 0, side, side);
  return canvas.toDataURL('image/jpeg', 0.86);
}
