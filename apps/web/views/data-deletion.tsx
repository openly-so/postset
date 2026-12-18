import { Logo } from './auth.tsx';

/** Public instructions for deleting Postset data. Works on any Postset server, so it names no operator or address. */
export function DataDeletion() {
  return <main className="consent-page legal-page">
    <a href="/" aria-label="Postset home"><Logo /></a>
    <article className="panel">
      <h1>Delete your Postset data</h1>
      <p>You can delete your Postset account and the personal data it holds yourself, at any time.</p>

      <h2>Delete your account</h2>
      <ol>
        <li>Sign in to Postset.</li>
        <li>Open <b>Settings → Profile</b>.</li>
        <li>At the end of the page, choose <b>Delete account</b>, type your email to confirm, and select <b>Delete account</b>.</li>
      </ol>
      <p>Deletion happens right away and can’t be undone. If you signed in more than a few minutes ago, Postset asks you to sign in again first.</p>

      <h2>What is deleted</h2>
      <ul>
        <li>Your name, email, profile photo, sign-in methods (password, passkeys, Google and two-factor), sessions, preferences and notifications.</li>
        <li>If you’re the only member of your organization: the organization and all its workspaces, posts, media, inbox history, analytics and
          connected social accounts. Any paid subscription is canceled. Stored files are removed within minutes.</li>
        <li>If your organization has other members: you leave it, and the team keeps its workspaces, posts and connected accounts.
          Content you created stays with the team and is shown as from a deleted user.</li>
      </ul>
      <p>If you’re the only Admin of an organization with other members, make another member an Admin first.</p>

      <h2>Remove Postset’s access to a social network</h2>
      <p>Disconnecting a network in Postset (<b>Settings → Accounts</b>) removes the access tokens Postset stored for it.</p>
      <p>You can also revoke Postset from the network’s own settings, such as the apps and websites or connected apps section of
        Facebook, Instagram, Threads, TikTok, Pinterest, LinkedIn, YouTube, X or Bluesky. Postset loses access as soon as you do.</p>

      <h2>Can’t sign in?</h2>
      <p>Contact the operator of this Postset server and ask them to delete your account.</p>
      <p><a href="/login">Sign in to Postset</a></p>
    </article>
  </main>;
}
